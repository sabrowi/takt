import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agyPlatform, cliRecipes, compareVersions, describeStep, latestUrl, majorOf, parseLatest, parseVersion, VERSION_RE } from '../agents/cli-tools';
import { CliToolsService, execStep } from '../agents/cli-tools.service';
import { AgentsService } from '../agents/agents.service';

test('cli versions: parsed from each CLI --version line and ordered as semver', () => {
  assert.equal(parseVersion('2.1.346 (Claude Code)'), '2.1.346');
  assert.equal(parseVersion('codex-cli 0.177.0'), '0.177.0');
  assert.equal(parseVersion('grok 1.0.106 (f5c6f2a85b5a) [stable]'), '1.0.106');
  assert.equal(parseVersion('opencode v2.5.1'), '2.5.1');
  assert.equal(parseVersion('command not found'), null);
  assert.equal(majorOf('2.5.1'), 2);
  assert.equal(majorOf(null), null);
  assert.ok(compareVersions('0.177.4', '0.177.0') > 0);
  assert.ok(compareVersions('1.0.10', '1.0.9') > 0);
  assert.ok(compareVersions('2.0.0-beta.1', '2.0.0') < 0);
  assert.equal(compareVersions('2.5.1', '2.5.1'), 0);
});

test('cli latest: npm dist-tags, agy manifest and grok --check output', () => {
  const [claude, , agy, grok] = cliRecipes({});
  assert.equal(latestUrl(claude.latest), 'https://registry.npmjs.org/-/package/@anthropic-ai%2Fclaude-code/dist-tags');
  assert.equal(parseLatest(claude.latest, { stable: '2.1.332', latest: '2.1.346' }), '2.1.346');
  assert.equal(agyPlatform('linux', 'x64'), 'linux_amd64');
  assert.match(latestUrl(agy.latest)!, /\/manifests\/(linux|darwin)_(amd64|arm64)\.json$/);
  assert.equal(parseLatest(agy.latest, { version: '1.5.30', url: 'https://x', sha512: 'y' }), '1.5.30');
  assert.equal(parseLatest(grok.latest, { currentVersion: '1.0.106', latestVersion: '1.0.112', updateAvailable: true }), '1.0.112');
  assert.equal(parseLatest(claude.latest, { latest: '$(rm -rf /)' }), null, 'only version-shaped values are trusted');
});

test('cli recipes: fixed commands, official https installers, pins only where the CLI supports them', () => {
  const rs = cliRecipes({ HW_OPENCODE_BIN: '/opt/oc' });
  assert.deepEqual(rs.map((r) => r.runtime), ['claude_code', 'codex', 'antigravity', 'grok', 'opencode']);
  for (const r of rs) for (const s of r.install()) if ('script' in s) assert.match(s.script, /^https:\/\//);
  const by = Object.fromEntries(rs.map((r) => [r.runtime, r]));
  assert.equal(describeStep(by.opencode.update('2.4.0')[0]), '/opt/oc upgrade 2.4.0');
  assert.equal(describeStep(by.grok.update()[0]), 'grok update');
  assert.equal(describeStep(by.claude_code.update('2.1.332')[0]), 'claude install 2.1.332 --force');
  assert.equal(describeStep(by.codex.update('0.177.0')[0]), 'CODEX_NON_INTERACTIVE=1 CODEX_RELEASE=0.177.0 curl -fsSL https://chatgpt.com/codex/install.sh | sh');
  assert.equal(by.antigravity.pinnable, false);
  for (const bad of ['1.2', '1.2.3; rm -rf ~', '--force', '1.2.3 4', '$(id)']) assert.ok(!VERSION_RE.test(bad), bad);
});

function fake(opts: { before: string | null; after?: string | null; latest?: string | null; activeRuns?: number; exitCode?: number }) {
  const agents = [
    { id: 'opencode', name: 'OpenCode', runtime: 'opencode', enabled: true, config: {} as any },
    { id: 'codex', name: 'Codex', runtime: 'codex', enabled: true, config: {} as any },
  ];
  const audit: any[] = [];
  const events: any[] = [];
  const discovered: string[] = [];
  const ran: string[] = [];
  const configs: any[] = [];
  const prisma: any = {
    agent: {
      findMany: async ({ where }: any = {}) => agents.filter((a) => !where?.runtime || a.runtime === where.runtime),
      update: async ({ where, data }: any) => {
        const a = agents.find((x) => x.id === where.id)!;
        a.config = data.config;
        configs.push(structuredClone(data.config));
        return a;
      },
    },
    taskRun: { count: async () => opts.activeRuns ?? 0 },
  };
  const agentsSvc = { discover: async (a: any) => discovered.push(a.id) } as unknown as AgentsService;
  const svc = new CliToolsService(prisma, { log: async (e: any) => audit.push(e) } as any, { emit: async (e: any) => events.push(e) } as any, agentsSvc);
  let executed = false;
  svc.readVersion = async () => (executed ? (opts.after === undefined ? opts.before : opts.after) : opts.before);
  svc.fetchLatest = async () => opts.latest ?? null;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  svc.exec = async (step, onOutput) => {
    ran.push(describeStep(step));
    onOutput('\x1b[32mupgrading\x1b[0m\n');
    await gate;
    executed = true;
    return { code: opts.exitCode ?? 0, timedOut: false };
  };
  const settle = async () => {
    release();
    for (let i = 0; i < 50 && svc.operation('opencode')?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
  };
  return { svc, agents, audit, events, discovered, ran, configs, settle };
}

test('cli update: runs the fixed step, blocks leases meanwhile, rediscovers and audits', async () => {
  const f = fake({ before: '2.5.1', after: '2.6.0', latest: '2.6.0' });
  const op = await f.svc.start('opencode', 'update', {}, 'u1');
  assert.equal(op.status, 'running');
  assert.equal(op.fromVersion, '2.5.1');
  assert.equal(op.target, '2.6.0');
  assert.equal(f.agents[0].config.maintenance.action, 'update', 'opencode takes no new runs during the update');
  assert.equal(f.agents[1].config.maintenance, undefined, 'other runtimes are untouched');
  await assert.rejects(f.svc.start('codex', 'update', {}, 'u1'), (e: any) => e.getStatus() === 409, 'one operation at a time');
  await f.settle();
  const done = f.svc.operation('opencode')!;
  assert.equal(done.status, 'succeeded');
  assert.equal(done.toVersion, '2.6.0');
  assert.equal(done.log, '$ opencode upgrade\nupgrading\n', 'ANSI colours are stripped from the log');
  assert.deepEqual(f.ran, ['opencode upgrade']);
  assert.equal(f.agents[0].config.maintenance, undefined, 'maintenance cleared');
  assert.deepEqual(f.discovered, ['opencode']);
  assert.deepEqual(f.audit.map((a) => a.action), ['agent.cli.update_started', 'agent.cli.update']);
  assert.deepEqual(f.events[0].payload, { kind: 'cli', runtime: 'opencode', action: 'update', ok: true, from: '2.5.1', to: '2.6.0' });
});

test('cli update: a new major needs confirmation; up to date, active runs and bad versions are refused', async () => {
  const major = fake({ before: '2.5.1', after: '3.0.0', latest: '3.0.0' });
  await assert.rejects(major.svc.start('opencode', 'update', {}, 'u1'), (e: any) => e.getStatus() === 409 && e.getResponse().code === 'confirm_major' && /major 3.*2\.x/.test(e.message));
  assert.equal(major.ran.length, 0);
  assert.equal(major.agents[0].config.maintenance, undefined);
  const op = await major.svc.start('opencode', 'update', { confirmMajor: true }, 'u1');
  assert.equal(op.target, '3.0.0');
  await major.settle();

  const unknown = fake({ before: '2.5.1', latest: null });
  await assert.rejects(unknown.svc.start('opencode', 'update', {}, 'u1'), (e: any) => e.getResponse().code === 'confirm_major');

  const current = fake({ before: '2.5.1', latest: '2.5.1' });
  await assert.rejects(current.svc.start('opencode', 'update', {}, 'u1'), /sudah versi terbaru/);

  const busy = fake({ before: '2.5.1', latest: '2.6.0', activeRuns: 2 });
  await assert.rejects(busy.svc.start('opencode', 'update', {}, 'u1'), /menjalankan 2 run/);
  assert.equal(busy.agents[0].config.maintenance, undefined, 'maintenance released when refused');
  assert.equal(busy.ran.length, 0);
  // the lock is released after a refusal
  await assert.rejects(busy.svc.start('opencode', 'update', {}, 'u1'), /menjalankan 2 run/);

  const f = fake({ before: '2.5.1', latest: '2.6.0' });
  await assert.rejects(f.svc.start('opencode', 'update', { version: '2.4.0; rm -rf ~' }, 'u1'), (e: any) => e.getStatus() === 400);
  await assert.rejects(f.svc.start('antigravity', 'update', { version: '1.5.0' }, 'u1'), /tidak mendukung memilih versi/);
  await assert.rejects(f.svc.start('nope', 'update', {}, 'u1'), (e: any) => e.getStatus() === 404);
  await assert.rejects(f.svc.start('opencode', 'install', {}, 'u1'), /sudah terpasang/);
});

test('cli update: a pinned version rolls back; a failed step is recorded and releases everything', async () => {
  const pin = fake({ before: '2.5.1', after: '2.4.0', latest: '2.5.1' });
  const op = await pin.svc.start('opencode', 'update', { version: 'v2.4.0' }, 'u1');
  assert.equal(op.version, '2.4.0');
  await pin.settle();
  assert.deepEqual(pin.ran, ['opencode upgrade 2.4.0']);
  assert.equal(pin.svc.operation('opencode')!.toVersion, '2.4.0');

  const bad = fake({ before: '2.5.1', latest: '2.6.0', exitCode: 1 });
  await bad.svc.start('opencode', 'update', {}, 'u1');
  await bad.settle();
  const failed = bad.svc.operation('opencode')!;
  assert.equal(failed.status, 'failed');
  assert.match(failed.error!, /exit 1/);
  assert.equal(bad.agents[0].config.maintenance, undefined);
  assert.equal(bad.audit[1].action, 'agent.cli.update_failed');
  assert.equal(bad.events[0].payload.ok, false);
  // the lock is free again: a new operation starts
  assert.equal((await bad.svc.start('opencode', 'update', {}, 'u1')).status, 'running');
  await bad.settle();
});

test('cli maintenance: an agent under update is skipped by the scheduler until it expires', () => {
  const svc = new AgentsService({} as any, {} as any, {} as any, {} as any);
  svc.adapterFor = (() => ({})) as any;
  const agent: any = { id: 'opencode', name: 'OpenCode', runtime: 'opencode', enabled: true, capabilities: {}, health: 'ok', config: { maintenance: { action: 'update', until: new Date(Date.now() + 60_000).toISOString() } } };
  assert.match(svc.unsupportedReason(agent)!, /sedang di-update/);
  agent.config.maintenance.until = new Date(Date.now() - 1000).toISOString();
  assert.equal(svc.unsupportedReason(agent), null, 'an expired marker (crashed API) does not block forever');
});

test('cli exec: no terminal and no stdin (a prompt gets EOF, never hangs), timeout kills, installers must be https', async () => {
  let out = '';
  const r = await execStep({ cmd: 'bash', args: ['-c', 'echo out; echo err >&2; (read -r x </dev/tty) 2>/dev/null || echo no-tty; read -r y || echo eof; exit 3'] }, (c) => (out += c), 10_000);
  assert.equal(r.code, 3);
  assert.deepEqual(out.split('\n').filter(Boolean).sort(), ['eof', 'err', 'no-tty', 'out']);
  const t = await execStep({ cmd: 'sleep', args: ['5'] }, () => undefined, 200);
  assert.equal(t.timedOut, true);
  await assert.rejects(execStep({ script: 'http://example.com/install.sh', shell: 'bash', args: [] }, () => undefined, 1000), /harus https/);
});
