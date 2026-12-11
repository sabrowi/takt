import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { spawn } from 'child_process';
import * as readline from 'readline';
import { PrismaService } from '../prisma.service';
import { QuotaService, policyOf } from './quota.service';
import { scrubbedEnv } from '../common/exec';
import { config } from '../config';
import type { QuotaObservation } from '../runner/adapters/types';

/**
 * Official telemetry collectors only (PRD §9 data collection):
 *  - Codex: `codex app-server` JSON-RPC `account/rateLimits/read` (primary 5h + weekly windows).
 *  - Claude Code: passive — `rate_limit_event` from each stream-json run (handled by the runner).
 * No credential scraping; failures back off and mark the pool stale rather than inventing numbers.
 */
@Injectable()
export class QuotaCollectors implements OnModuleDestroy {
  private log = new Logger('QuotaCollectors');
  private timer: NodeJS.Timeout | null = null;
  private failures = new Map<string, number>();
  private nextAt = new Map<string, number>();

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
      }
      await this.quota.refreshStatus(p.id);
    }
  }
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
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'hermes-workspace', version: '0.1.0' } } });
  });
}
