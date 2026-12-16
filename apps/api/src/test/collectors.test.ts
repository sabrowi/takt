import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { parseClaudeAuthStatus, parseClaudeProbeOutput, probeDue } from '../quota/collectors.service';
import { checkModelsEndpoint } from '../hermes/hermes.service';

const now = Date.now();
const min = 60_000;
const policy = { probeIntervalMin: 60 };
const bucket = (b: { usedPct?: number | null; resetAt?: Date | null; observedAt?: Date; rawClassification?: string | null }) => ({
  usedPct: b.usedPct ?? null,
  resetAt: b.resetAt ?? null,
  observedAt: b.observedAt ?? new Date(now - 5 * min),
  rawClassification: b.rawClassification ?? null,
});

test('probe: due when there is no observation yet', () => {
  assert.equal(probeDue([], policy, now, null, 0).due, true);
});

test('probe: due once a measured window has reset', () => {
  const r = probeDue([bucket({ usedPct: 8, resetAt: new Date(now - min) })], policy, now, null, 0);
  assert.deepEqual(r, { due: true, reason: 'window sudah reset' });
});

test('probe: not due while the observation is newer than the interval', () => {
  assert.equal(probeDue([bucket({ usedPct: 30, resetAt: new Date(now + 60 * min) })], policy, now, null, 0).due, false);
});

test('probe: due when the observation is older than the interval', () => {
  assert.equal(probeDue([bucket({ usedPct: 30, resetAt: new Date(now + 60 * min), observedAt: new Date(now - 61 * min) })], policy, now, null, 0).due, true);
});

test('probe: never while a run on the pool is active', () => {
  assert.equal(probeDue([], policy, now, null, 1).due, false);
});

test('probe: never while a window is exhausted until its reset', () => {
  assert.equal(probeDue([bucket({ usedPct: 100, resetAt: new Date(now + 30 * min), observedAt: new Date(now - 120 * min) })], policy, now, null, 0).due, false);
  assert.equal(probeDue([bucket({ usedPct: 40, rawClassification: 'rejected', resetAt: new Date(now + 30 * min) })], policy, now, null, 0).due, false);
});

test('probe: at most once per interval, and the interval has a 15 minute floor', () => {
  assert.equal(probeDue([], policy, now, now - 10 * min, 0).due, false);
  assert.equal(probeDue([], { probeIntervalMin: 1 }, now, now - 5 * min, 0).due, false);
  assert.equal(probeDue([], { probeIntervalMin: 1 }, now, now - 16 * min, 0).due, true);
});

test('claude auth status: plan and login come from the CLI, not the seed', () => {
  assert.deepEqual(parseClaudeAuthStatus('{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro","planTier":"pro"}'), { loggedIn: true, plan: 'pro' });
  assert.deepEqual(parseClaudeAuthStatus('{"loggedIn":false}'), { loggedIn: false, plan: null });
  assert.throws(() => parseClaudeAuthStatus('not json'));
});

test('probe output: last rate_limit_event per window wins (real stream-json shape)', () => {
  const ev = (five: number, week: number) =>
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: five, resetsAt: 1796968200, status: 'allowed' }, seven_day: { utilization: week, resetsAt: 1796994000, status: 'allowed_warning' } } } });
  const out = ['{"type":"system","subtype":"init"}', ev(0.07, 0.78), ev(0.08, 0.79), '{"type":"result","is_error":false,"result":"OK"}', ''].join('\n');
  const r = parseClaudeProbeOutput(out);
  assert.equal(r.error, null);
  assert.deepEqual(r.observations.map((o) => [o.key, o.usedPct]), [['five_hour', 8], ['seven_day', 79]]);
  assert.equal(r.observations[0].resetAt?.toISOString(), new Date(1796968200 * 1000).toISOString());
});

test('probe output: a failed run reports its error', () => {
  const r = parseClaudeProbeOutput('{"type":"result","is_error":true,"result":"Invalid API key"}\n');
  assert.deepEqual(r, { observations: [], error: 'Invalid API key' });
});

// tiny OpenAI-compatible endpoint for the Hermes health check
let reply: { status: number; body: string } = { status: 200, body: '{"data":[{"id":"hermes"},{"id":"other"}]}' };
const server = http.createServer((req, res) => {
  res.writeHead(req.url === '/v1/models' ? reply.status : 404, { 'content-type': 'application/json' });
  res.end(reply.body);
});
const ready = new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`)));
after(() => server.close());

test('hermes endpoint: ok when the configured model is served', async () => {
  reply = { status: 200, body: '{"data":[{"id":"hermes"},{"id":"other"}]}' };
  const r = await checkModelsEndpoint(await ready, 'hermes');
  assert.equal(r.health, 'ok');
  assert.equal(r.endpointOk, true);
});

test('hermes endpoint: degraded when the model is missing or the endpoint errors', async () => {
  reply = { status: 200, body: '{"data":[{"id":"other"}]}' };
  assert.equal((await checkModelsEndpoint(await ready, 'hermes')).health, 'degraded');
  reply = { status: 500, body: 'boom' };
  assert.equal((await checkModelsEndpoint(await ready, 'hermes')).health, 'degraded');
});

test('hermes endpoint: an auth wall still proves the endpoint is up', async () => {
  reply = { status: 401, body: '{"error":"unauthorized"}' };
  assert.equal((await checkModelsEndpoint(await ready, 'hermes')).health, 'ok');
});

test('hermes endpoint: offline when nothing listens, and credentials never reach the message', async () => {
  const r = await checkModelsEndpoint('http://user:secret@127.0.0.1:9/v1', 'hermes', 2000);
  assert.equal(r.health, 'offline');
  assert.equal(r.endpointOk, false);
  assert.ok(!r.detail.includes('secret'), r.detail);
});
