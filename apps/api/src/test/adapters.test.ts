import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { antigravityParser, AntigravityAdapter } from '../runner/adapters/antigravity.adapter';
import { grokConfigToml, grokParser, GrokAdapter } from '../runner/adapters/grok.adapter';
import { opencodeConfig, opencodeParser } from '../runner/adapters/opencode.adapter';
import { cleanHermesOutput, HermesAdapter, hermesSessionConfig } from '../runner/adapters/hermes.adapter';
import { emptyResult, extractJson, LineParser, parseRetry, reactiveQuota } from '../runner/adapters/jsonl-run';
import { AgentEvent, classifyError } from '../runner/adapters/types';
import { agyObservations, parseAgyUsage } from '../quota/collectors.service';

// Streams recorded from real runs (paths shortened to /w); grok-stream.jsonl follows the documented wire format.
const FIX = path.resolve(__dirname, '../../src/test/fixtures');
function feed(file: string, make: (r: ReturnType<typeof emptyResult>, on: (e: AgentEvent) => void) => LineParser, code = 0) {
  const result = emptyResult(null, 'estimated');
  const events: AgentEvent[] = [];
  const p = make(result, (e) => events.push(e));
  for (const line of fs.readFileSync(path.join(FIX, file), 'utf8').split('\n')) if (line.trim()) p.line(JSON.parse(line));
  p.finish?.(code);
  return { result, events, kinds: events.map((e) => e.kind) };
}
const count = (kinds: string[], k: string) => kinds.filter((x) => x === k).length;

test('antigravity: tools, MCP, denied command, structured output and usage from a real stream', () => {
  const { result, events, kinds } = feed('antigravity-stream.jsonl', (r, on) => antigravityParser(r, on, { resumed: false, wantsSchema: true, model: 'gemini-4-neon-low' }));
  assert.equal(result.sessionRef, '7028a4d9-f7c0-4c11-99ca-0f3f8cab00aa');
  assert.equal(kinds[0], 'started');
  assert.ok(events.some((e) => e.kind === 'file.reading' && e.data.path === '/w/repo/hello.txt'));
  assert.ok(events.some((e) => e.kind === 'file.editing' && e.data.path === '/w/repo/out.txt'));
  assert.ok(events.some((e) => e.kind === 'command.finished' && e.data.exitCode === 0 && !e.data.isError));
  assert.ok(events.some((e) => e.kind === 'tool' && e.data.name === 'mcp__probe__echo'));
  // wget hit a deny rule: reported as a failed command and a permission denial, never left running
  assert.equal(count(kinds, 'command.running'), count(kinds, 'command.finished'));
  assert.ok(events.some((e) => e.kind === 'tool' && e.data.name === 'permission_denied'));
  const out = result.structuredOutput as Record<string, string>;
  assert.deepEqual({ ...out, summary: typeof out.summary }, { echoed: 'ECHO:hi', secret: 'PINEAPPLE-42', summary: 'string', wget: 'blocked' });
  assert.ok(result.usage && result.usage.inputTokens > 0 && result.usage.outputTokens > 0);
  assert.equal(result.error, null);
});

test('antigravity: a resumed turn ignores the conversation-level structured_output', () => {
  const result = emptyResult(null, 'subscription');
  const p = antigravityParser(result, () => undefined, { resumed: true, wantsSchema: true, model: null });
  p.line({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '{"summary":"turn 2"}', structured_output: { summary: 'turn 1' }, usage: { input_tokens: 5 } } });
  p.finish?.(0);
  assert.deepEqual(result.structuredOutput, { summary: 'turn 2' });
});

test('antigravity: failed result status is classified', () => {
  const result = emptyResult(null, 'subscription');
  antigravityParser(result, () => undefined, { resumed: false, wantsSchema: false, model: null }).line({ event: 'result', result: { status: 'ERROR', error: { message: 'RESOURCE_EXHAUSTED: weekly limit reached' } } });
  assert.equal(result.errorClass, 'quota');
});

test('antigravity: session settings allow only the run commands, its MCP servers and workspace writes', () => {
  const a = new AntigravityAdapter('agy', '/nonexistent');
  const s = a.settingsFor({ cwd: '/w/repo', readOnly: false, allowedCommands: ['cat', 'npm test'], mcp: [{ name: 'hermes-workspace', transport: 'stdio' }], addDirs: [] });
  assert.deepEqual(s.permissions.allow, ['command(cat)', 'command(npm test)', 'mcp(hermes-workspace/*)', 'write_file(/w/repo)']);
  assert.ok(s.permissions.deny.includes('command(git push)') && s.permissions.deny.includes('read_url(*)'));
  const ro = a.settingsFor({ cwd: '/w/repo', readOnly: true, allowedCommands: [], mcp: [], addDirs: [] });
  assert.ok(ro.permissions.deny.includes('write_file(*)') && !ro.permissions.allow.some((r) => r.startsWith('write_file')));
});

test('antigravity: session home links login and shared conversations, nothing else', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-agy-'));
  const user = path.join(tmp, 'user');
  fs.mkdirSync(path.join(user, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(user, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'x');
  const a = new AntigravityAdapter('agy', user);
  const sd = path.join(tmp, 'session');
  a.prepareMcp(sd, [{ name: 'hermes-workspace', transport: 'stdio', command: 'node', args: ['mcp.js'], env: { HW_SESSION_TOKEN: 't' } }]);
  const cli = path.join(sd, 'agy-home', '.gemini', 'antigravity-cli');
  assert.ok(fs.lstatSync(path.join(cli, 'antigravity-oauth-token')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(cli, 'conversations')).isSymbolicLink());
  const mcp = JSON.parse(fs.readFileSync(path.join(sd, 'agy-home', '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers), ['hermes-workspace']);
  assert.equal(fs.statSync(path.join(sd, 'agy-home', '.gemini', 'config', 'mcp_config.json')).mode & 0o077, 0);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('opencode: tools, MCP, denied command, usage and JSON from the last message of a real stream', () => {
  const { result, events, kinds } = feed('opencode-stream.jsonl', (r, on) => opencodeParser(r, on, { wantsSchema: true, model: 'opencode/x' }));
  assert.equal(result.sessionRef, 'ses_d9958c2ceffelZsOvX1whqWKhM');
  assert.ok(events.some((e) => e.kind === 'file.reading' && e.data.path === '/w/repo/hello.txt'));
  assert.ok(events.some((e) => e.kind === 'file.editing' && e.data.path === '/w/repo/out.txt'));
  assert.ok(events.some((e) => e.kind === 'tool' && e.data.name === 'probe_echo'));
  assert.ok(events.some((e) => e.kind === 'command.finished' && e.data.isError === true));
  assert.ok(events.some((e) => e.kind === 'tool' && e.data.name === 'permission_denied'));
  assert.equal(count(kinds, 'command.running'), count(kinds, 'command.finished'));
  assert.equal((result.structuredOutput as Record<string, string>).secret, 'PINEAPPLE-42');
  assert.deepEqual(result.degraded, []);
  assert.ok((result.usage?.inputTokens ?? 0) >= 5708 + 1002); // both steps, cache writes folded in
  assert.equal(result.usage?.outputTokens, 257 + 40 + 130); // output + reasoning
  assert.ok((result.usage?.cachedTokens ?? 0) > 0);
  assert.equal(result.costUsd, 0);
});

test('opencode v2: shell tool, MCP through execute, denied command and JSON from a real stream', () => {
  const { result, events, kinds } = feed('opencode-v2-stream.jsonl', (r, on) => opencodeParser(r, on, { wantsSchema: true, model: 'opencode-go/x' }));
  assert.equal(result.sessionRef, 'ses_d8ce99bfbffeR6NdSOe1xubwU1');
  assert.equal(kinds[0], 'started');
  assert.ok(events.some((e) => e.kind === 'file.reading' && e.data.path === 'hello.txt'));
  assert.ok(events.some((e) => e.kind === 'file.editing' && e.data.path === 'out.txt'));
  assert.ok(events.some((e) => e.kind === 'command.running' && e.data.command === 'cat hello.txt' && typeof e.data.itemId === 'string'));
  assert.ok(events.some((e) => e.kind === 'command.finished' && e.data.exitCode === 0 && e.data.isError === false));
  assert.ok(events.some((e) => e.kind === 'command.finished' && e.data.isError === true));
  assert.equal(count(kinds, 'command.running'), count(kinds, 'command.finished'));
  assert.ok(events.some((e) => e.kind === 'tool' && e.data.name === 'probe_echo'));
  assert.ok(!events.some((e) => e.kind === 'tool' && e.data.name === 'execute'));
  assert.ok(events.some((e) => e.kind === 'tool' && e.data.name === 'permission_denied'));
  assert.deepEqual(result.structuredOutput, { secret: 'PINEAPPLE-42', echo: 'ECHO:hi' });
  assert.deepEqual(result.degraded, []);
  assert.ok((result.usage?.cachedTokens ?? 0) > 0);
  assert.equal(result.costUsd, 0);
});

test('opencode: config denies by default, allows the run commands, blocks the hard denials last', () => {
  const c = opencodeConfig({ readOnly: false, allowedCommands: ['cat', 'git status'], mcp: [{ name: 'hermes-workspace', transport: 'stdio', command: 'node', args: ['mcp.js'] }], addDirs: [] });
  const shell = c.permissions.filter((r) => r.action === 'shell');
  const at = (resource: string) => shell.findIndex((r) => r.resource === resource);
  assert.deepEqual(shell[0], { action: 'shell', resource: '*', effect: 'deny' });
  assert.equal(shell[at('git status *')].effect, 'allow');
  assert.ok(at('git push *') > at('git status *') && shell[at('git push *')].effect === 'deny');
  const effect = (action: string) => c.permissions.find((r) => r.action === action)?.effect;
  assert.equal(effect('webfetch'), 'deny');
  assert.equal(effect('edit'), 'allow');
  assert.equal(c.update, 'disable');
  assert.deepEqual((c.mcp.servers['hermes-workspace'] as { command: string[] }).command, ['node', 'mcp.js']);
  assert.equal(opencodeConfig({ readOnly: true, allowedCommands: [], mcp: [], addDirs: [] }).permissions.find((r) => r.action === 'edit')?.effect, 'deny');
});

test('grok: Messages-format stream maps tools, skips subagent steps and reads structured output', () => {
  const { result, events, kinds } = feed('grok-stream.jsonl', (r, on) => grokParser(r, on, { wantsSchema: true, model: 'grok-4.7' }));
  assert.equal(result.sessionRef, 'abc123');
  assert.equal(count(kinds, 'file.reading'), 1); // the subagent's read_file is not reported twice
  assert.ok(events.some((e) => e.kind === 'file.editing' && e.data.path === '/w/repo/out.txt'));
  assert.ok(events.some((e) => e.kind === 'command.finished' && e.data.isError === false));
  assert.ok(events.some((e) => e.kind === 'tool' && e.data.name === 'hermes-workspace__save_checkpoint'));
  assert.deepEqual(result.structuredOutput, { summary: 'done' });
  assert.equal(result.costUsd, 0.0127);
  assert.deepEqual(result.usage, { inputTokens: 812, outputTokens: 210, cachedTokens: 300 });
});

test('grok: 402 balance exhausted from a real stream is a quota error', () => {
  const { result } = feed('grok-402-stream.jsonl', (r, on) => grokParser(r, on, { wantsSchema: true, model: 'grok-4.7-build-fast' }), 1);
  assert.equal(result.errorClass, 'quota');
  assert.match(result.error ?? '', /402/);
});

test('grok: deny-by-default arguments and isolated config', () => {
  const g = new GrokAdapter('grok', '/nonexistent');
  const args = g.buildArgs({ cwd: '/w/repo', modelId: 'grok-4.7', readOnly: false, allowedCommands: ['npm test'], mcp: [{ name: 'hermes-workspace', transport: 'stdio' }], addDirs: [], outputSchema: { type: 'object' } }, { id: 's1' });
  const pairs = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
  assert.equal(pairs('--permission-mode')[0], 'dontAsk');
  assert.deepEqual(pairs('--allow'), ['Bash(npm test *)', 'MCPTool(hermes-workspace__*)', 'Edit(/w/repo/**)']);
  assert.ok(pairs('--deny').includes('Bash(git push)') && pairs('--deny').includes('WebFetch'));
  assert.ok(args.includes('--no-memory') && args.at(-1) === '-p');
  assert.deepEqual(pairs('-s'), ['s1']);
  const ro = g.buildArgs({ cwd: '/w/repo', modelId: null, readOnly: true, allowedCommands: [], mcp: [], addDirs: [] }, { resume: 's1' });
  assert.ok(ro.includes('Edit') && !ro.some((a) => a.startsWith('Edit(')) && ro.includes('--resume'));
  const toml = grokConfigToml([{ name: 'hermes-workspace', transport: 'stdio', command: 'node', args: ['a "b".js'], env: { K: 'v' } }]);
  assert.match(toml, /\[compat\.claude\][\s\S]*mcps = false/);
  assert.match(toml, /\[mcp_servers\.hermes-workspace\]\ncommand = "node"\nargs = \["a \\"b\\".js"\]\nenv = \{ K = "v" \}/);
});

test('errors: 402 / balance exhausted are quota; reactive quota retries later', () => {
  assert.equal(classifyError('API error (status 402 Payment Required): Grok Build usage balance exhausted'), 'quota');
  assert.equal(classifyError('insufficient balance'), 'quota');
  const q = reactiveQuota('payment required');
  assert.equal(q.source, 'reactive');
  assert.ok(q.resetAt && q.resetAt.getTime() > Date.now() + 50 * 60_000);
  assert.ok((parseRetry('please try again in 2 hours')?.getTime() ?? 0) > Date.now() + 110 * 60_000);
});

test('extractJson: whole text, fenced block, or the last object after prose', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('Done.\n```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(extractJson('Summary {not json} then {"a":{"b":"}"}} end'), { a: { b: '}' } });
  assert.deepEqual(extractJson('first {"a":1} last {"a":3}'), { a: 3 });
  assert.equal(extractJson('no json here'), null);
});

test('agy usage: groups map to weekly and 5-hour buckets; empty reset means the window is unused', () => {
  const rows = parseAgyUsage('Gemini Models\tWeekly Limit Remaining\t79%\t2026-12-14T19:23:12Z\nGemini Models\tFive Hour Limit Remaining\t98%\t2026-12-12T00:32:22Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t\n');
  assert.equal(rows.length, 4);
  const gem = agyObservations(rows, 'gemini');
  assert.deepEqual(gem.map((o) => [o.key, o.usedPct, o.resetAt?.toISOString() ?? null]), [['weekly', 21, '2026-12-14T19:23:12.000Z'], ['five_hour', 2, '2026-12-12T00:32:22.000Z']]);
  const cg = agyObservations(rows, 'claude_gpt');
  assert.deepEqual(cg.map((o) => [o.key, o.usedPct, o.resetAt]), [['weekly', 0, null], ['five_hour', 0, null]]);
  assert.equal(cg[0].windowMins, 7 * 24 * 60);
});

test('hermes: isolated session config, arguments, output cleaning and model listing', async () => {
  const cfg = hermesSessionConfig(
    { model: { provider: 'custom', default: 'hermes', base_url: 'http://127.0.0.1:9/v1' } },
    { cwd: '/w/repo', mcp: [{ name: 'takt-workspace', transport: 'stdio', command: 'node', args: ['takt-mcp.js'], env: { K: 'v' } }] },
  );
  assert.deepEqual(Object.keys(cfg.mcp_servers as Record<string, unknown>), ['takt-workspace']);
  assert.deepEqual(cfg.plugins, { enabled: [] });
  assert.deepEqual(cfg.terminal, { cwd: '/w/repo' });

  const h = new HermesAdapter('hermes', '/nonexistent');
  const devArgs = h.buildArgs({ role: 'developer', modelId: 'tukang', readOnly: false, allowedCommands: ['npm test'] }, 'do work');
  assert.ok(devArgs.includes('-m') && devArgs.includes('tukang') && devArgs.includes('--yolo') && devArgs.includes('--ignore-rules'));
  const roArgs = h.buildArgs({ role: 'reviewer', modelId: 'review', readOnly: true, allowedCommands: [] }, 'check');
  assert.ok(!roArgs.includes('--yolo') && roArgs.includes('file'));
  assert.equal(cleanHermesOutput('  ⚠ tirith security scanner enabled\r\n{"ok":true}\n'), '{"ok":true}');

  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'arsitek' }, { id: 'tukang' }, { id: 'arsitek' }] }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-hermes-'));
  try {
    const port = (srv.address() as AddressInfo).port;
    fs.writeFileSync(path.join(base, 'config.yaml'), `model:\n  provider: custom\n  default: hermes\n  base_url: http://127.0.0.1:${port}/v1\n`);
    const listed = await new HermesAdapter('hermes', base).listModels();
    assert.equal(listed.source, 'cli');
    assert.deepEqual(listed.models.map((m) => m.modelId), ['arsitek', 'tukang']);
  } finally {
    srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
