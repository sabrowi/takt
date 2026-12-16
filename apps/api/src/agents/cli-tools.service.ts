import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { EventsService } from '../events/events.service';
import { AgentsService } from './agents.service';
import { killTree, run, scrubbedEnv } from '../common/exec';
import { redact } from '../common/redact';
import { CliAction, CliRecipe, CliStep, cliRecipes, compareVersions, describeStep, latestUrl, majorOf, parseLatest, parseVersion, VERSION_RE } from './cli-tools';

export interface CliOperation {
  id: string;
  runtime: string;
  name: string;
  action: CliAction;
  /** Version asked for (pinned), or null for the latest. */
  version: string | null;
  /** What the latest check expected to land, when known. */
  target: string | null;
  fromVersion: string | null;
  toVersion: string | null;
  status: 'running' | 'succeeded' | 'failed';
  steps: string[];
  log: string;
  error: string | null;
  note: string | null;
  startedAt: string;
  finishedAt: string | null;
  userId: string;
}

export interface CliStatus {
  runtime: string;
  name: string;
  bin: string;
  installed: boolean;
  version: string | null;
  latest: string | null;
  latestError: string | null;
  latestCheckedAt: string | null;
  updateAvailable: boolean;
  validatedMajor: number;
  /** The installed version is on the major the adapter was validated with. */
  installedValidated: boolean | null;
  /** Updating to the latest would leave the validated major. */
  latestLeavesValidated: boolean;
  pinnable: boolean;
  agents: Array<{ id: string; name: string; enabled: boolean }>;
  activeRuns: number;
  operation: CliOperation | null;
}

type StepResult = { code: number | null; timedOut: boolean };

const LATEST_TTL_MS = 6 * 60 * 60_000;
const STEP_TIMEOUT_MS = 10 * 60_000;
const LOG_MAX = 40_000;
const SCRIPT_MAX = 2 * 1024 * 1024;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\r(?!\n)/g;

function cliEnv(extra: Record<string, string> = {}) {
  const home = os.homedir();
  const local = path.join(home, '.local', 'bin');
  const p = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  return scrubbedEnv({ ...extra, HOME: home, PATH: p.split(':').includes(local) ? p : `${local}:${p}`, NO_COLOR: '1', TERM: 'dumb' });
}

/**
 * Runs one step without a terminal (own session, stdin /dev/null): a prompt reads EOF and declines instead of
 * hanging. Scripts are fetched over https to a private temp file first so the log names exactly what ran.
 */
export async function execStep(step: CliStep, onOutput: (chunk: string) => void, timeoutMs: number): Promise<StepResult> {
  let cmd: string;
  let args: string[];
  let tmp: string | null = null;
  if ('script' in step) {
    if (!step.script.startsWith('https://')) throw new Error(`installer harus https: ${step.script}`);
    const res = await fetch(step.script, { signal: AbortSignal.timeout(60_000), redirect: 'follow' });
    if (!res.ok) throw new Error(`unduh installer gagal: HTTP ${res.status} ${step.script}`);
    const body = await res.text();
    if (body.length > SCRIPT_MAX || !body.startsWith('#!')) throw new Error(`installer tidak dikenali (${body.length} byte) dari ${step.script}`);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-cli-'));
    const file = path.join(tmp, 'install.sh');
    fs.writeFileSync(file, body, { mode: 0o700 });
    cmd = step.shell;
    args = [file, ...step.args];
  } else {
    cmd = step.cmd;
    args = step.args;
  }
  try {
    return await new Promise<StepResult>((resolve) => {
      const child = spawn(cmd, args, { cwd: os.homedir(), env: cliEnv(step.env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child, 'SIGKILL');
      }, timeoutMs);
      child.stdout.on('data', (d) => onOutput(d.toString()));
      child.stderr.on('data', (d) => onOutput(d.toString()));
      child.on('error', (e) => onOutput(`${e.message}\n`));
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, timedOut });
      });
    });
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Install and update of agent CLIs from the Agents page (admin). One operation at a time on this host; agents
 * of the runtime take no new runs meanwhile (config.maintenance, with an expiry so a crash cannot block them for
 * good), and the update is refused while one of their runs is active. A target outside the major the adapter was
 * validated with needs explicit confirmation: OpenCode 1 → 2 broke the adapter's flags.
 */
@Injectable()
export class CliToolsService {
  private log = new Logger('CliTools');
  private recipes = cliRecipes();
  private latestCache = new Map<string, { at: number; version: string | null; error: string | null }>();
  private last = new Map<string, CliOperation>();
  private running: CliOperation | null = null;

  /** Seams for tests. */
  exec: (step: CliStep, onOutput: (chunk: string) => void, timeoutMs: number) => Promise<StepResult> = execStep;
  readVersion = async (r: CliRecipe): Promise<string | null> => {
    const res = await run(r.bin, ['--version'], { timeoutMs: 20_000, env: cliEnv() });
    return res.code === 0 ? parseVersion(res.stdout) : null;
  };
  fetchLatest = async (r: CliRecipe, installed: boolean): Promise<string | null> => {
    if (r.latest.kind === 'grok') {
      if (!installed) throw new Error('dicek setelah terpasang');
      const res = await run(r.bin, ['update', '--check', '--json'], { timeoutMs: 60_000, env: cliEnv() });
      const line = res.stdout.split('\n').find((l) => l.trim().startsWith('{'));
      if (!line) throw new Error(redact(res.stderr || res.stdout).replace(/\s+/g, ' ').slice(0, 160) || `exit ${res.code}`);
      return parseLatest(r.latest, JSON.parse(line));
    }
    const res = await fetch(latestUrl(r.latest)!, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseLatest(r.latest, await res.json());
  };

  constructor(private prisma: PrismaService, private audit: AuditService, private events: EventsService, private agents: AgentsService) {}

  recipe(runtime: string): CliRecipe {
    const r = this.recipes.find((x) => x.runtime === runtime);
    if (!r) throw new NotFoundException(`Runtime ${runtime} tidak punya installer.`);
    return r;
  }

  private async latest(r: CliRecipe, installed: boolean, refresh: boolean) {
    const hit = this.latestCache.get(r.runtime);
    if (hit && !refresh && Date.now() - hit.at < LATEST_TTL_MS) return hit;
    let entry: { at: number; version: string | null; error: string | null };
    try {
      entry = { at: Date.now(), version: await this.fetchLatest(r, installed), error: null };
    } catch (e) {
      entry = { at: Date.now(), version: null, error: String((e as Error).message).slice(0, 200) };
    }
    this.latestCache.set(r.runtime, entry);
    return entry;
  }

  private async activeRuns(runtime: string) {
    const ids = (await this.prisma.agent.findMany({ where: { runtime }, select: { id: true } })).map((a) => a.id);
    return ids.length ? this.prisma.taskRun.count({ where: { status: { in: ['leased', 'running'] }, agentId: { in: ids } } }) : 0;
  }

  async status(refresh = false): Promise<CliStatus[]> {
    const agents = await this.prisma.agent.findMany({ select: { id: true, name: true, enabled: true, runtime: true }, orderBy: { name: 'asc' } });
    return Promise.all(
      this.recipes.map(async (r) => {
        const version = await this.readVersion(r);
        const l = await this.latest(r, !!version, refresh);
        return {
          runtime: r.runtime,
          name: r.name,
          bin: r.bin,
          installed: !!version,
          version,
          latest: l.version,
          latestError: l.error,
          latestCheckedAt: new Date(l.at).toISOString(),
          updateAvailable: !!(version && l.version && compareVersions(l.version, version) > 0),
          validatedMajor: r.validatedMajor,
          installedValidated: version ? majorOf(version) === r.validatedMajor : null,
          latestLeavesValidated: !!l.version && majorOf(l.version) !== r.validatedMajor,
          pinnable: r.pinnable,
          agents: agents.filter((a) => a.runtime === r.runtime).map(({ id, name, enabled }) => ({ id, name, enabled })),
          activeRuns: await this.activeRuns(r.runtime),
          operation: this.last.get(r.runtime) ?? null,
        };
      }),
    );
  }

  operation(runtime: string) {
    this.recipe(runtime);
    return this.last.get(runtime) ?? null;
  }

  /** Validates and starts the operation; it runs in the background and is followed through operation(). */
  async start(runtime: string, action: CliAction, body: { version?: unknown; confirmMajor?: unknown }, userId: string): Promise<CliOperation> {
    const r = this.recipe(runtime);
    let version: string | undefined;
    if (body.version !== undefined && body.version !== null && body.version !== '') {
      version = typeof body.version === 'string' ? body.version.trim().replace(/^v/, '') : '';
      if (!VERSION_RE.test(version)) throw new BadRequestException('Versi harus berformat x.y.z (contoh 2.5.1).');
    }
    if (version && action === 'install') throw new BadRequestException('Install selalu memasang versi terbaru; pilih versi lewat Update setelah terpasang.');
    if (version && !r.pinnable) throw new BadRequestException(`${r.name} tidak mendukung memilih versi; hanya update ke versi terbaru.`);
    if (this.running) throw new ConflictException(`Sedang ${this.running.action} ${this.running.name}; tunggu sampai selesai.`);

    const op: CliOperation = {
      id: randomUUID(),
      runtime,
      name: r.name,
      action,
      version: version ?? null,
      target: null,
      fromVersion: null,
      toVersion: null,
      status: 'running',
      steps: [],
      log: '',
      error: null,
      note: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      userId,
    };
    this.running = op; // reserved before the first await: a second request gets 409
    let maintained = false;
    try {
      const current = await this.readVersion(r);
      if (action === 'update' && !current) throw new BadRequestException(`${r.name} belum terpasang; pakai Install.`);
      if (action === 'install' && current) throw new ConflictException(`${r.name} sudah terpasang (${current}); pakai Update.`);
      const target = version ?? (await this.latest(r, !!current, true)).version;
      if (action === 'update' && !version && target && current && compareVersions(target, current) <= 0) {
        throw new ConflictException(`${r.name} sudah versi terbaru (${current}).`);
      }
      const major = majorOf(target);
      if (body.confirmMajor !== true && major !== r.validatedMajor) {
        throw new ConflictException({
          code: 'confirm_major',
          target,
          message:
            major === null
              ? `Versi tujuan ${r.name} tidak bisa dicek, jadi belum pasti masih ${r.validatedMajor}.x seperti yang sudah divalidasi dengan adapter. Lanjutkan hanya kalau siap memvalidasi ulang.`
              : `${r.name} ${target} berpindah ke major ${major}, sedangkan adapter divalidasi untuk ${r.validatedMajor}.x. Perubahan major bisa merusak adapter (seperti OpenCode 1 → 2). Lanjutkan hanya kalau siap memvalidasi ulang.`,
        });
      }
      await this.setMaintenance(runtime, action);
      maintained = true;
      const active = await this.activeRuns(runtime);
      if (active > 0) throw new ConflictException(`${r.name} sedang menjalankan ${active} run; update setelah run selesai atau dihentikan.`);

      const steps = action === 'install' ? r.install() : r.update(version);
      Object.assign(op, { target, fromVersion: current, steps: steps.map(describeStep) });
      this.last.set(runtime, op);
      await this.audit.log({ actorType: 'user', actorId: userId, action: `agent.cli.${action}_started`, targetType: 'runtime', targetId: runtime, details: { from: current, target, version: version ?? null, steps: op.steps } });
      void this.execute(r, op, steps);
      return op;
    } catch (e) {
      this.running = null;
      if (maintained) await this.clearMaintenance(runtime);
      throw e;
    }
  }

  private append(op: CliOperation, text: string) {
    op.log = (op.log + redact(text.replace(ANSI, ''))).slice(-LOG_MAX);
  }

  private async execute(r: CliRecipe, op: CliOperation, steps: CliStep[]) {
    const started = Date.now();
    try {
      for (const step of steps) {
        this.append(op, `$ ${describeStep(step)}\n`);
        const res = await this.exec(step, (c) => this.append(op, c), STEP_TIMEOUT_MS);
        if (res.timedOut) throw new Error(`timeout setelah ${STEP_TIMEOUT_MS / 60_000} menit`);
        if (res.code !== 0) throw new Error(`perintah gagal (exit ${res.code})`);
      }
      op.toVersion = await this.readVersion(r);
      if (!op.toVersion) throw new Error(`${r.bin} --version tidak jalan setelah ${op.action}`);
      op.status = 'succeeded';
      if (op.action === 'update' && op.toVersion === op.fromVersion) op.note = 'Versi tidak berubah: updater tidak memasang versi baru.';
      else if (op.target && op.toVersion !== op.target) op.note = `Terpasang ${op.toVersion}, bukan ${op.target} yang diharapkan.`;
    } catch (e) {
      op.status = 'failed';
      op.error = redact(String((e as Error).message)).slice(0, 500);
      op.toVersion = await this.readVersion(r).catch(() => null);
      this.append(op, `\n${op.error}\n`);
    } finally {
      op.finishedAt = new Date().toISOString();
      this.running = null;
      this.latestCache.delete(r.runtime);
      await this.finish(r, op, Date.now() - started).catch((e) => this.log.warn(`${r.runtime} ${op.action}: ${(e as Error).message}`));
    }
  }

  private async finish(r: CliRecipe, op: CliOperation, durationMs: number) {
    await this.clearMaintenance(r.runtime);
    // fresh version, health and capabilities for every agent on this runtime
    for (const a of await this.prisma.agent.findMany({ where: { runtime: r.runtime } })) await this.agents.discover(a);
    const ok = op.status === 'succeeded';
    await this.audit.log({ actorType: 'user', actorId: op.userId, action: `agent.cli.${op.action}${ok ? '' : '_failed'}`, targetType: 'runtime', targetId: r.runtime, details: { from: op.fromVersion, to: op.toVersion, target: op.target, error: op.error, note: op.note, durationMs } });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'cli', runtime: r.runtime, action: op.action, ok, from: op.fromVersion, to: op.toVersion } });
    this.log.log(`${r.runtime} ${op.action} ${ok ? 'ok' : 'gagal'}: ${op.fromVersion ?? '-'} → ${op.toVersion ?? '-'}`);
  }

  private async setMaintenance(runtime: string, action: CliAction) {
    const until = new Date(Date.now() + STEP_TIMEOUT_MS * 2).toISOString();
    for (const a of await this.prisma.agent.findMany({ where: { runtime } })) {
      const config = { ...((a.config as Record<string, unknown>) ?? {}), maintenance: { action, until } };
      await this.prisma.agent.update({ where: { id: a.id }, data: { config: config as Prisma.InputJsonValue } });
    }
  }

  private async clearMaintenance(runtime: string) {
    for (const a of await this.prisma.agent.findMany({ where: { runtime } })) {
      const { maintenance: _m, ...rest } = (a.config as Record<string, unknown>) ?? {};
      if (_m !== undefined) await this.prisma.agent.update({ where: { id: a.id }, data: { config: rest as Prisma.InputJsonValue } });
    }
  }
}
