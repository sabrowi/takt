import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { spawn } from 'child_process';
import * as readline from 'readline';
import type { ProviderAccount, QuotaBucket, QuotaPool } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { PoolPolicy, QuotaService, policyOf } from './quota.service';
import { run, scrubbedEnv } from '../common/exec';
import { config } from '../config';
import { claudeRateLimitObservations } from '../runner/adapters/claude.adapter';
import type { QuotaObservation } from '../runner/adapters/types';

const CLAUDE_AUTH_EVERY_MS = 5 * 60_000;
const MIN_PROBE_INTERVAL_MIN = 15;

/**
 * Official telemetry collectors only (PRD §9 data collection):
 *  - Codex: `codex app-server` JSON-RPC `account/rateLimits/read` (primary 5h + weekly windows).
 *  - Claude Code: `rate_limit_event` from each stream-json run (handled by the runner), login state and plan from
 *    `claude auth status`, and, only when the pool policy allows it, a minimal `claude -p` probe that costs a little
 *    quota but brings back a fresh `rate_limit_event` while no run is reporting.
 *  - Antigravity: `agy usage` (free, no model call): weekly and 5-hour remaining per model group; one read is shared
 *    by the Gemini pool and the Claude/GPT pool.
 * No credential scraping; failures back off and mark the pool stale rather than inventing numbers.
 */
@Injectable()
export class QuotaCollectors implements OnModuleDestroy {
  private log = new Logger('QuotaCollectors');
  private timer: NodeJS.Timeout | null = null;
  private failures = new Map<string, number>();
  private nextAt = new Map<string, number>();
  private lastProbeAt = new Map<string, number>();
  private probing = false;

  constructor(private prisma: PrismaService, private quota: QuotaService) {}

  start() {
    const tick = async () => {
      try {
        await this.collectAll();
      } catch (e) {
        this.log.warn(`collect failed: ${(e as Error).message}`);
      }
    };
    void tick();
    this.timer = setInterval(tick, Math.max(15_000, config.quotaRefreshMs));
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async collectAll() {
    const pools = await this.prisma.quotaPool.findMany({ where: { enabled: true }, include: { account: true } });
    let agyCache: Promise<AgyUsage> | null = null;
    const agyRead = () => (agyCache ??= readAgyUsage());
    for (const p of pools) {
      const policy = policyOf(p);
      if (policy.collector === 'codex_app_server') {
        if ((this.nextAt.get(p.id) ?? 0) > Date.now()) continue;
        try {
          const obs = await readCodexRateLimits();
          await this.quota.observe(p.id, obs.observations);
          if (obs.planType && obs.planType !== p.account.planType) await this.prisma.providerAccount.update({ where: { id: p.accountId }, data: { planType: obs.planType } });
          if (p.account.status !== 'ok') await this.quota.markAccount(p.accountId, 'ok');
          this.failures.set(p.id, 0);
        } catch (e) {
          const n = (this.failures.get(p.id) ?? 0) + 1;
          this.failures.set(p.id, n);
          // exponential backoff with jitter, capped at 15 minutes
          const delay = Math.min(15 * 60_000, 30_000 * 2 ** n) * (0.8 + Math.random() * 0.4);
          this.nextAt.set(p.id, Date.now() + delay);
          const msg = (e as Error).message;
          this.log.warn(`codex rate limits (${p.id}) failed: ${msg}`);
          if (/auth|login|401/i.test(msg)) await this.quota.markAccount(p.accountId, 'auth_required');
        }
      } else if (policy.collector === 'claude_stream') {
        await this.collectClaude(p, policy);
      } else if (policy.collector === 'agy_usage') {
        await this.collectAgy(p, policy, agyRead);
      }
      await this.quota.refreshStatus(p.id);
    }
  }

  private backoff(key: string) {
    const n = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, n);
    this.nextAt.set(key, Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** n) * (0.8 + Math.random() * 0.4));
  }

  private async collectAgy(p: QuotaPool & { account: ProviderAccount }, policy: PoolPolicy, read: () => Promise<AgyUsage>) {
    const key = 'agy';
    if ((this.nextAt.get(`${key}:${p.id}`) ?? 0) > Date.now()) return;
    try {
      const usage = await read();
      const obs = agyObservations(usage, policy.agyGroup ?? 'gemini');
      if (obs.length) await this.quota.observe(p.id, obs);
      if (p.account.status !== 'ok') await this.quota.markAccount(p.accountId, 'ok');
      this.failures.set(`${key}:${p.id}`, 0);
    } catch (e) {
      this.backoff(`${key}:${p.id}`);
      const msg = (e as Error).message;
      this.log.warn(`agy usage (${p.id}) failed: ${msg}`);
      if (/login|auth|unauthenticated|401/i.test(msg)) await this.quota.markAccount(p.accountId, 'auth_required');
    }
  }

  private async collectClaude(p: QuotaPool & { account: ProviderAccount }, policy: PoolPolicy) {
    let accountStatus = p.account.status;
    const authKey = `${p.id}:auth`;
    if ((this.nextAt.get(authKey) ?? 0) <= Date.now()) {
      try {
        const auth = await readClaudeAuthStatus();
        accountStatus = auth.loggedIn ? 'ok' : 'auth_required';
        if (auth.loggedIn && auth.plan && auth.plan !== p.account.planType) await this.prisma.providerAccount.update({ where: { id: p.accountId }, data: { planType: auth.plan } });
        if (accountStatus !== p.account.status) await this.quota.markAccount(p.accountId, accountStatus as 'ok' | 'auth_required');
        this.failures.set(authKey, 0);
        this.nextAt.set(authKey, Date.now() + CLAUDE_AUTH_EVERY_MS);
      } catch (e) {
        this.backoff(authKey);
        this.log.warn(`claude auth status (${p.id}) failed: ${(e as Error).message}`);
      }
    }

    if (!policy.probeAllowed || accountStatus !== 'ok' || this.probing) return;
    const probeKey = `${p.id}:probe`;
    if ((this.nextAt.get(probeKey) ?? 0) > Date.now()) return;
    const [buckets, activeLeases] = await Promise.all([
      this.prisma.quotaBucket.findMany({ where: { poolId: p.id } }),
      this.prisma.lease.count({ where: { quotaPoolId: p.id, status: 'active' } }),
    ]);
    const due = probeDue(buckets, policy, Date.now(), this.lastProbeAt.get(p.id) ?? null, activeLeases);
    if (!due.due) return;
    this.probing = true;
    this.lastProbeAt.set(p.id, Date.now());
    try {
      const res = await probeClaudeRateLimits();
      this.log.log(`claude quota probe (${p.id}, ${due.reason}): ${res.observations.map((o) => `${o.key}=${o.usedPct ?? '?'}%`).join(' ') || 'tanpa rate_limit_event'}`);
      if (res.observations.length) await this.quota.observe(p.id, res.observations, { agentId: 'claude-code', via: 'probe' });
      this.failures.set(probeKey, 0);
    } catch (e) {
      this.backoff(probeKey);
      this.log.warn(`claude quota probe (${p.id}) failed: ${(e as Error).message}`);
    } finally {
      this.probing = false;
    }
  }
}

/**
 * Whether a Claude quota probe is worth its (small) cost now. Never while a run on the pool is active (that run
 * reports its own rate_limit_event), never while a window is exhausted until its reset, and at most once per interval.
 */
export function probeDue(
  buckets: Array<Pick<QuotaBucket, 'usedPct' | 'resetAt' | 'observedAt' | 'rawClassification'>>,
  policy: Pick<PoolPolicy, 'probeIntervalMin'>,
  now: number,
  lastProbeAt: number | null,
  activeLeases: number,
): { due: boolean; reason: string } {
  const intervalMs = Math.max(MIN_PROBE_INTERVAL_MIN, policy.probeIntervalMin) * 60_000;
  if (activeLeases > 0) return { due: false, reason: 'run aktif melaporkan quota sendiri' };
  if (lastProbeAt != null && now - lastProbeAt < intervalMs) return { due: false, reason: 'jeda probe belum lewat' };
  const blocked = buckets.find((b) => ((b.usedPct != null && b.usedPct >= 100) || b.rawClassification === 'rejected') && b.resetAt && b.resetAt.getTime() > now);
  if (blocked) return { due: false, reason: 'window habis sampai reset' };
  if (!buckets.length) return { due: true, reason: 'belum ada observasi' };
  if (buckets.some((b) => b.usedPct != null && b.resetAt && b.resetAt.getTime() <= now)) return { due: true, reason: 'window sudah reset' };
  const newest = Math.max(...buckets.map((b) => b.observedAt.getTime()));
  if (now - newest >= intervalMs) return { due: true, reason: 'observasi lebih tua dari jeda probe' };
  return { due: false, reason: 'observasi masih baru' };
}

/** Login state and plan from the official `claude auth status` (JSON by default). */
export async function readClaudeAuthStatus(bin = process.env.HW_CLAUDE_BIN ?? 'claude'): Promise<{ loggedIn: boolean; plan: string | null }> {
  const r = await run(bin, ['auth', 'status', '--json'], { timeoutMs: 20_000, env: scrubbedEnv({ DISABLE_AUTOUPDATER: '1' }), cwd: config.dirs.sessions });
  const out = r.stdout.trim();
  if (!out) throw new Error(r.timedOut ? 'timeout' : (r.stderr.trim() || `exit ${r.code}`).slice(0, 200));
  return parseClaudeAuthStatus(out);
}

export function parseClaudeAuthStatus(out: string): { loggedIn: boolean; plan: string | null } {
  const j = JSON.parse(out.slice(out.indexOf('{')));
  const plan = typeof j.subscriptionType === 'string' && j.subscriptionType ? j.subscriptionType : typeof j.planTier === 'string' && j.planTier ? j.planTier : null;
  return { loggedIn: j.loggedIn === true, plan };
}

/**
 * Smallest possible headless run (no tools, no MCP, no saved session) on a cheap model, read only for the
 * `rate_limit_event` Claude Code emits with every request. Costs a little quota; only called when policy allows.
 */
export async function probeClaudeRateLimits(bin = process.env.HW_CLAUDE_BIN ?? 'claude', model = process.env.HW_CLAUDE_PROBE_MODEL ?? 'haiku'): Promise<{ observations: QuotaObservation[] }> {
  const args = ['-p', 'Reply with OK', '--model', model, '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project', '--strict-mcp-config', '--tools', '', '--no-session-persistence'];
  const r = await run(bin, args, { timeoutMs: 90_000, env: scrubbedEnv({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }), cwd: config.dirs.sessions, detached: true });
  const res = parseClaudeProbeOutput(r.stdout);
  if (!res.observations.length && (r.code !== 0 || res.error)) {
    throw new Error((res.error || (r.timedOut ? 'timeout' : r.stderr.trim()) || `exit ${r.code}`).slice(0, 200));
  }
  return { observations: res.observations };
}

/** Last observation per window from stream-json output; `error` when the run itself failed. */
export function parseClaudeProbeOutput(stdout: string): { observations: QuotaObservation[]; error: string | null } {
  const byKey = new Map<string, QuotaObservation>();
  let error: string | null = null;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === 'rate_limit_event') for (const ob of claudeRateLimitObservations(o.rate_limit_info)) byKey.set(ob.key, ob);
    else if (o.type === 'result' && o.is_error) error = String(o.result ?? o.subtype ?? 'error');
  }
  return { observations: [...byKey.values()], error };
}

export async function readCodexRateLimits(bin = process.env.HW_CODEX_BIN ?? 'codex'): Promise<{ observations: QuotaObservation[]; planType: string | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['app-server'], { env: scrubbedEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
    const rl = readline.createInterface({ input: child.stdout });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('timeout'));
    }, 20_000);
    const send = (o: unknown) => child.stdin.write(JSON.stringify(o) + '\n');
    rl.on('line', (line) => {
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        return;
      }
      if (o.id === 1) {
        send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} });
      } else if (o.id === 2) {
        clearTimeout(timer);
        child.kill();
        if (o.error) return reject(new Error(o.error.message ?? 'rpc error'));
        const rlm = o.result?.rateLimits ?? {};
        const obs: QuotaObservation[] = [];
        for (const [key, label] of [['primary', '5-hour window'], ['secondary', 'Weekly window']] as const) {
          const w = rlm[key];
          if (!w) continue;
          obs.push({ key: `codex.${key}`, label, usedPct: typeof w.usedPercent === 'number' ? w.usedPercent : null, resetAt: w.resetsAt ? new Date(w.resetsAt * 1000) : null, windowMins: w.windowDurationMins ?? null, source: 'direct', confidence: 'high', status: rlm.rateLimitReachedType ? 'rejected' : 'allowed' });
        }
        if (rlm.spendControlReached) obs.push({ key: 'codex.spend_control', label: 'Spend control', usedPct: 100, resetAt: null, source: 'direct', confidence: 'high', status: 'rejected' });
        resolve({ observations: obs, planType: rlm.planType ?? null });
      }
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'takt', version: '0.1.0' } } });
  });
}

export interface AgyUsageRow {
  group: string;
  window: string;
  remainingPct: number | null;
  resetAt: Date | null;
}
export type AgyUsage = AgyUsageRow[];

/** `agy usage`: tab-separated `group, window label, NN%, ISO reset (may be empty)`. Free: no model call. */
export async function readAgyUsage(bin = process.env.HW_AGY_BIN ?? 'agy'): Promise<AgyUsage> {
  const r = await run(bin, ['usage'], { timeoutMs: 45_000, env: scrubbedEnv(), cwd: config.dirs.sessions });
  const rows = parseAgyUsage(r.stdout);
  if (r.code !== 0 || !rows.length) throw new Error((r.stderr || r.stdout).replace(/\s+/g, ' ').trim().slice(0, 300) || `agy usage exit ${r.code}`);
  return rows;
}

export function parseAgyUsage(out: string): AgyUsage {
  const rows: AgyUsage = [];
  for (const line of out.split('\n')) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3 || !/remaining/i.test(cols[1])) continue;
    const pct = cols[2].match(/^(\d+(?:\.\d+)?)%$/);
    const reset = cols[3] ? new Date(cols[3]) : null;
    rows.push({ group: cols[0], window: cols[1], remainingPct: pct ? Number(pct[1]) : null, resetAt: reset && !isNaN(reset.getTime()) ? reset : null });
  }
  return rows;
}

/** Rows of one model group → bucket observations (used = 100 − remaining). */
export function agyObservations(rows: AgyUsage, group: string): QuotaObservation[] {
  const want = group === 'claude_gpt' ? /claude|gpt/i : /gemini/i;
  const out: QuotaObservation[] = [];
  for (const r of rows) {
    if (!want.test(r.group)) continue;
    const weekly = /week/i.test(r.window);
    const five = /five|5.?hour/i.test(r.window);
    out.push({
      key: weekly ? 'weekly' : five ? 'five_hour' : r.window.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
      label: weekly ? 'Weekly window' : five ? '5-hour window' : r.window,
      usedPct: r.remainingPct == null ? null : Math.round((100 - r.remainingPct) * 10) / 10,
      // an empty reset means the window has not started (nothing used yet)
      resetAt: r.resetAt,
      windowMins: weekly ? 7 * 24 * 60 : five ? 5 * 60 : null,
      source: 'direct',
      confidence: 'high',
      raw: `${r.group}\t${r.window}\t${r.remainingPct ?? '?'}%`,
    });
  }
  return out;
}
