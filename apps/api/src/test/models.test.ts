import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentsService, modelBelongsTo } from '../agents/agents.service';
import { CLAUDE_CATALOG, MODEL_ID_RE, parseAgyModels, parseCodexModels, parseGrokModels, parseOpencodeModels } from '../runner/adapters/model-lists';

test('model lists: codex catalog keeps listed models in priority order', () => {
  const out = 'note: refreshing\n' + JSON.stringify({
    models: [
      { slug: 'gpt-b', display_name: 'GPT B', visibility: 'list', priority: 2 },
      { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide', priority: 0 },
      { slug: 'gpt-a', display_name: '', visibility: 'list', priority: 1 },
      { slug: 'gpt-a', display_name: 'dup', visibility: 'list', priority: 3 },
    ],
  });
  assert.deepEqual(parseCodexModels(out), [
    { modelId: 'gpt-a', label: 'gpt-a' },
    { modelId: 'gpt-b', label: 'GPT B' },
  ]);
  assert.throws(() => parseCodexModels('{"x":1}'));
});

test('model lists: agy, grok and opencode text output', () => {
  assert.deepEqual(parseAgyModels('Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n'), [
    { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { modelId: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  ]);
  assert.deepEqual(
    parseGrokModels('You are not authenticated.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.7-build-fast\n').map((m) => m.modelId),
    ['grok-4.7', 'grok-4.7-build-fast'],
  );
  assert.deepEqual(parseOpencodeModels('opencode/big-pickle\nnot a model\nopencode/deepseek-v4.1-flash-free\n').map((m) => m.modelId), ['opencode/big-pickle', 'opencode/deepseek-v4.1-flash-free']);
  for (const m of CLAUDE_CATALOG) assert.ok(MODEL_ID_RE.test(m.modelId));
});

test('model ids: no flags, spaces or empty ids reach a CLI', () => {
  for (const ok of ['gpt-6.2-sol', 'opencode/deepseek-v4.1-flash-free', 'claude-opus-5-5[1m]', 'a']) assert.ok(MODEL_ID_RE.test(ok), ok);
  for (const bad of ['', '-m', '--help', 'gpt 6', 'x'.repeat(201), 'a;rm']) assert.ok(!MODEL_ID_RE.test(bad), bad);
});

test('antigravity agents split models by family (separate quota pools)', () => {
  const gemini = { id: 'antigravity', runtime: 'antigravity' };
  const claude = { id: 'antigravity-claude', runtime: 'antigravity' };
  assert.ok(modelBelongsTo(gemini, 'gemini-4-neon-high'));
  assert.ok(!modelBelongsTo(gemini, 'claude-opus-5-5-high'));
  assert.ok(modelBelongsTo(claude, 'claude-opus-5-5-high'));
  assert.ok(!modelBelongsTo(claude, 'gemini-pro-orchestrator'));
  assert.ok(modelBelongsTo({ id: 'codex', runtime: 'codex' }, 'claude-anything'));
});

function fakeDb(opts: { probe: { ok: boolean; note: string }; roleConfigs?: any[]; pinned?: any[]; liveRuns?: number }) {
  const agents = [{ id: 'codex', name: 'Codex', runtime: 'codex', enabled: true }, { id: 'hermes', name: 'Hermes', runtime: 'hermes', enabled: true }];
  const models: any[] = [{ id: 'm1', agentId: 'codex', modelId: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', verified: true }];
  const audit: any[] = [];
  const events: any[] = [];
  const probes: string[] = [];
  const key = (w: any) => w.agentId_modelId;
  const prisma: any = {
    agent: {
      findUnique: async ({ where }: any) => agents.find((a) => a.id === where.id) ?? null,
      findUniqueOrThrow: async ({ where }: any) => agents.find((a) => a.id === where.id)!,
    },
    model: {
      findUnique: async ({ where }: any) => models.find((m) => m.agentId === key(where).agentId && m.modelId === key(where).modelId) ?? null,
      upsert: async ({ create }: any) => (models.push({ id: `m${models.length + 1}`, ...create }), models[models.length - 1]),
      update: async ({ where, data }: any) => Object.assign(models.find((m) => m.agentId === key(where).agentId && m.modelId === key(where).modelId), data),
      delete: async ({ where }: any) => models.splice(models.findIndex((m) => m.id === where.id), 1)[0],
    },
    roleConfig: { findMany: async () => opts.roleConfigs ?? [] },
    task: { findMany: async () => opts.pinned ?? [] },
    taskRun: { count: async () => opts.liveRuns ?? 0 },
  };
  const svc = new AgentsService(prisma, { log: async (e: any) => audit.push(e) } as any, { emit: async (e: any) => events.push(e) } as any);
  svc.adapterFor = (() => ({
    verifyModel: async (modelId: string) => (probes.push(modelId), opts.probe),
  })) as any;
  return { svc, models, audit, events, probes };
}

test('add model: saved only after verification succeeds', async () => {
  const ok = fakeDb({ probe: { ok: true, note: 'turn.completed' } });
  const m = await ok.svc.addModel('codex', { modelId: ' gpt-6.1-terra ' }, 'u1');
  assert.equal(m.modelId, 'gpt-6.1-terra');
  assert.equal(m.verified, true);
  assert.equal(m.verifyNote, 'turn.completed');
  assert.equal(ok.audit[0].action, 'model.add');
  assert.equal(ok.events[0].type, 'registry.changed');

  const bad = fakeDb({ probe: { ok: false, note: "The 'gpt-6.2-sol-terra' model is not supported" } });
  await assert.rejects(bad.svc.addModel('codex', { modelId: 'gpt-6.2-sol-terra' }, 'u1'), (e: any) => {
    assert.equal(e.getStatus(), 422);
    assert.match(e.message, /gagal diverifikasi, jadi tidak disimpan.*not supported/);
    return true;
  });
  assert.equal(bad.models.length, 1, 'failed model is not stored');
  assert.equal(bad.audit[0].action, 'model.add_rejected');
  assert.equal(bad.events.length, 0);
});

test('add model: rejects bad ids, duplicates and unknown agents before any probe; hermes uses the same flow', async () => {
  const f = fakeDb({ probe: { ok: true, note: 'OK' } });
  await assert.rejects(f.svc.addModel('codex', { modelId: '--help' }, 'u1'), (e: any) => e.getStatus() === 400);
  await assert.rejects(f.svc.addModel('codex', { modelId: 42 }, 'u1'), (e: any) => e.getStatus() === 400);
  await assert.rejects(f.svc.addModel('codex', { modelId: 'gpt-6.2-sol' }, 'u1'), (e: any) => e.getStatus() === 409);
  await assert.rejects(f.svc.addModel('nope', { modelId: 'x' }, 'u1'), (e: any) => e.getStatus() === 404);
  assert.deepEqual(f.probes, []);
  const hm = await f.svc.addModel('hermes', { modelId: 'arsitek' }, 'u1');
  assert.equal(hm.modelId, 'arsitek');
  assert.equal(hm.verified, true);
  assert.deepEqual(f.probes, ['arsitek']);
});

test('remove model: blocked while routing, an open task or a live run uses it', async () => {
  const used = fakeDb({
    probe: { ok: true, note: 'OK' },
    roleConfigs: [{ scopeKey: 'global', role: 'developer', fallback: [{ agentId: 'codex', modelId: 'gpt-6.2-sol' }] }],
    pinned: [{ number: 12 }],
    liveRuns: 1,
  });
  await assert.rejects(used.svc.removeModel('codex', 'gpt-6.2-sol', 'u1'), (e: any) => {
    assert.equal(e.getStatus(), 409);
    assert.match(e.message, /routing developer \(global\), TASK-12 \(dipin\), 1 run/);
    return true;
  });
  assert.equal(used.models.length, 1);

  const free = fakeDb({ probe: { ok: true, note: 'OK' }, roleConfigs: [{ scopeKey: 'global', role: 'developer', fallback: [{ agentId: 'codex' }] }] });
  assert.deepEqual(await free.svc.removeModel('codex', 'gpt-6.2-sol', 'u1'), { ok: true });
  assert.equal(free.models.length, 0);
  assert.equal(free.audit[0].action, 'model.remove');
  await assert.rejects(free.svc.removeModel('codex', 'gpt-6.2-sol', 'u1'), (e: any) => e.getStatus() === 404);
});

test('re-verify: a failure is recorded on the model and keeps it', async () => {
  const f = fakeDb({ probe: { ok: false, note: 'out of usage credits' } });
  assert.deepEqual(await f.svc.verifyModel('codex', 'gpt-6.2-sol', 'u1'), { ok: false, note: 'out of usage credits' });
  assert.equal(f.models[0].verified, false);
  assert.equal(f.models.length, 1);
  await assert.rejects(f.svc.verifyModel('codex', 'not-saved', 'u1'), (e: any) => e.getStatus() === 404);
});
