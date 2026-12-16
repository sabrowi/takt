import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heuristicTriage, normalizeTriage } from '../workflow/triage';
import { TriageService } from '../workflow/triage.service';

const baseTask = {
  id: 'task-1',
  number: 7,
  projectId: 'proj-1',
  title: 'Apakah fitur ekspor sudah ada?',
  description: 'Tolong cek bug urgent di halaman login.',
  type: 'FEATURE',
  priority: 'low',
  repositories: ['web'],
};

test('heuristicTriage: classifies automatically when type/priority are not explicit', () => {
  const r = heuristicTriage(baseTask);
  assert.equal(r.source, 'heuristic');
  assert.equal(r.type, 'QUESTION');
  assert.equal(r.priority, 'urgent');
  assert.equal(r.uiRelated, true);
});

test('heuristicTriage: preserves explicit user type and priority (no silent overwrite)', () => {
  const r = heuristicTriage(baseTask, { type: true, priority: true });
  assert.equal(r.type, 'FEATURE');
  assert.equal(r.priority, 'low');
  assert.equal(r.source, 'heuristic');
});

test('normalizeTriage: rejects invalid LLM fields and preserves explicit choices', () => {
  const fb = heuristicTriage(baseTask, { type: true, priority: false });
  const r = normalizeTriage(
    { type: 'NOT_A_TYPE' as any, priority: 'high', uiRelated: false, complexity: 'complex', rationale: 'Alasan LLM', suggestedRoles: ['developer', 'bogus' as any] },
    fb,
    { type: true, priority: false },
    baseTask,
  );
  assert.equal(r.type, 'FEATURE');
  assert.equal(r.priority, 'high');
  assert.equal(r.uiRelated, false);
  assert.equal(r.complexity, 'complex');
  assert.deepEqual(r.suggestedRoles, ['developer']);
});

test('TriageService: uses built-in heuristic immediately when orchestrator routing is empty', async () => {
  let hermesCalled = false;
  const svc = new TriageService(
    { model: { findUnique: async () => null } } as any,
    { candidates: async () => ({ list: [], pinnedStrict: false }) } as any,
    {} as any,
    { triageOne: async () => ((hermesCalled = true), null) } as any,
  );
  const r = await svc.triage(baseTask, { type: true, priority: true });
  assert.equal(r.source, 'heuristic');
  assert.equal(r.type, 'FEATURE');
  assert.equal(r.priority, 'low');
  assert.equal(hermesCalled, false);
});

test('TriageService: runs coding agent adapter from orchestrator routing and records usage', async () => {
  const usageCalls: any[] = [];
  const claude = { id: 'claude-code', name: 'Claude Code', runtime: 'claude_code', enabled: true, quotaPoolId: 'pool-claude' };
  const fakeAdapter = {
    start: (opts: any) => {
      assert.equal(opts.role, 'orchestrator');
      assert.equal(opts.readOnly, true);
      assert.deepEqual(opts.mcp, []);
      assert.deepEqual(opts.skills, []);
      assert.ok(opts.outputSchema);
      return {
        pid: null,
        stop: async () => undefined,
        done: Promise.resolve({
          exitCode: 0,
          sessionRef: null,
          structuredOutput: { type: 'BUG_FIX', priority: 'high', uiRelated: true, complexity: 'moderate', rationale: 'Bug pada form login.', suggestedRoles: ['planner', 'developer', 'reviewer'] },
          finalText: '',
          usage: { inputTokens: 120, outputTokens: 40, cachedTokens: 0 },
          costUsd: 0.001,
          costKind: 'estimated',
          errorClass: null,
          error: null,
          retryAt: null,
          quota: [],
          degraded: [],
        }),
      };
    },
  };
  const svc = new TriageService(
    { model: { findUnique: async () => ({ enabled: true }) } } as any,
    {
      candidates: async () => ({ list: [{ agent: claude, modelId: 'claude-haiku-5-5', source: 'global' }], pinnedStrict: false }),
      unsupportedReason: () => null,
      adapterFor: () => fakeAdapter,
    } as any,
    {
      eligible: async () => ({ ok: true }),
      recordUsage: async (u: any) => usageCalls.push(u),
      observe: async () => undefined,
    } as any,
    { triageOne: async () => assert.fail('hermes should not be called') } as any,
  );
  const r = await svc.triage(baseTask, { type: false, priority: true });
  assert.equal(r.source, 'agent');
  assert.equal(r.agentId, 'claude-code');
  assert.equal(r.modelId, 'claude-haiku-5-5');
  assert.equal(r.type, 'BUG_FIX');
  assert.equal(r.priority, 'low', 'explicit priority preserved');
  assert.equal(r.complexity, 'moderate');
  assert.equal(usageCalls.length, 1);
});

test('TriageService: falls back across disabled Hermes → exhausted agent → healthy Hermes → heuristic', async () => {
  const disabledHermes = { id: 'hermes', name: 'Hermes CLI', runtime: 'hermes', enabled: false, health: 'ok' };
  const exhaustedCodex = { id: 'codex', name: 'Codex CLI', runtime: 'codex', enabled: true, quotaPoolId: 'pool-codex' };
  const activeHermes = { id: 'hermes', name: 'Hermes CLI', runtime: 'hermes', enabled: true, health: 'ok' };

  // 1) skips disabled Hermes & exhausted Codex, then falls back to heuristic
  const svcHeuristic = new TriageService(
    { model: { findUnique: async () => ({ enabled: true }) } } as any,
    {
      candidates: async () => ({
        list: [
          { agent: disabledHermes, modelId: 'hermes', source: 'global' },
          { agent: exhaustedCodex, modelId: 'gpt-6.2-sol', source: 'global' },
        ],
        pinnedStrict: false,
      }),
      unsupportedReason: (a: any) => (a.enabled ? null : `${a.name} dinonaktifkan.`),
    } as any,
    { eligible: async () => ({ ok: false, reason: 'quota habis' }) } as any,
    { triageOne: async () => assert.fail('disabled hermes must not be called') } as any,
  );
  const r1 = await svcHeuristic.triage(baseTask, { type: true, priority: false });
  assert.equal(r1.source, 'heuristic');
  assert.equal(r1.type, 'FEATURE');
  assert.match(r1.rationale, /Fallback heuristik/);

  // 2) optional Hermes works when enabled and selected in orchestrator routing
  const svcHermes = new TriageService(
    { model: { findUnique: async () => null } } as any,
    {
      candidates: async () => ({ list: [{ agent: activeHermes, modelId: 'hermes', source: 'global' }], pinnedStrict: false }),
      unsupportedReason: () => null,
    } as any,
    {} as any,
    {
      triageOne: async () => ({
        type: 'INVESTIGATION',
        priority: 'high',
        uiRelated: false,
        complexity: 'moderate',
        rationale: 'Dipilih lewat Hermes opsional.',
        suggestedRoles: ['researcher'],
        source: 'hermes',
        agentId: 'hermes',
        modelId: 'hermes',
        durationMs: 420,
      }),
    } as any,
  );
  const r2 = await svcHermes.triage(baseTask, { type: false, priority: false });
  assert.equal(r2.source, 'hermes');
  assert.equal(r2.agentId, 'hermes');
  assert.equal(r2.type, 'INVESTIGATION');
});
