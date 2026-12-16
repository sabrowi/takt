import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHmac } from 'crypto';
import type { AddressInfo } from 'net';
import { GitHubClient, GitHubError } from '../gitlab/github.client';
import { forgeOf } from '../gitlab/forge';
import { githubCiStatus, verifyGithubSignature } from '../gitlab/webhook.controller';
import { credentialEnvForGit, gitUsernameFor } from '../credentials/git-credentials';
import { ProjectsService } from '../projects/projects.service';
import { git } from '../common/git';

const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.close()));
async function serve(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

/** Tiny GitHub pulls API: open PRs per head, create, labels; records what it was sent. */
async function fakeGithub() {
  const prs: Array<{ number: number; head: string; html_url: string }> = [];
  const seen: Array<{ method: string; url: string; auth?: string; version?: string; body?: any }> = [];
  let failNext: { status: number; headers?: Record<string, string> } | null = null;
  const url = await serve((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, version: req.headers['x-github-api-version'] as string, body });
      const send = (status: number, data: unknown, headers: Record<string, string> = {}) => (res.writeHead(status, { 'content-type': 'application/json', ...headers }), res.end(JSON.stringify(data)));
      if (req.headers.authorization !== 'Bearer good-token') return send(401, { message: 'Bad credentials' });
      if (failNext) {
        const f = failNext;
        failNext = null;
        return send(f.status, { message: 'nope' }, f.headers);
      }
      const u = new URL(req.url!, 'http://x');
      if (req.method === 'GET' && u.pathname === '/repos/acme/widgets/pulls') {
        const head = u.searchParams.get('head')!;
        return send(200, prs.filter((p) => `acme:${p.head}` === head).map((p) => ({ number: p.number, html_url: p.html_url, state: 'open', head: { ref: p.head, sha: 'x' }, base: { ref: 'main' }, title: 't' })));
      }
      if (req.method === 'POST' && u.pathname === '/repos/acme/widgets/pulls') {
        const pr = { number: prs.length + 1, head: body.head, html_url: `https://github.com/acme/widgets/pull/${prs.length + 1}` };
        prs.push(pr);
        return send(201, { number: pr.number, html_url: pr.html_url, state: 'open', head: { ref: pr.head, sha: 'x' }, base: { ref: body.base }, title: body.title });
      }
      if (req.method === 'POST' && /^\/repos\/acme\/widgets\/issues\/\d+\/labels$/.test(u.pathname)) return send(200, body.labels.map((name: string) => ({ name })));
      send(404, { message: 'Not Found' });
    });
  });
  return { url, prs, seen, failNext: (f: { status: number; headers?: Record<string, string> }) => (failNext = f) };
}

test('github: reconcile by head then create, with the documented headers', async () => {
  const gh = await fakeGithub();
  const c = new GitHubClient(gh.url, 'good-token');
  const ensure = async (branch: string) => (await c.findOpenPrs('acme', 'widgets', branch))[0] ?? c.createPr('acme', 'widgets', { title: 't', head: branch, base: 'main', body: 'b' });
  const first = await ensure('agent/TASK-1-x');
  const again = await ensure('agent/TASK-1-x');
  assert.equal(first.number, again.number);
  assert.equal(gh.prs.length, 1);
  assert.equal(first.html_url, 'https://github.com/acme/widgets/pull/1');
  assert.ok(gh.seen.some((r) => r.url.includes('head=acme%3Aagent%2FTASK-1-x')));
  assert.ok(gh.seen.every((r) => r.version === '2022-11-28'));
  await c.addLabels('acme', 'widgets', 1, ['takt']);
});

test('github: bad token is final, 5xx and rate limits are retryable', async () => {
  const gh = await fakeGithub();
  await assert.rejects(new GitHubClient(gh.url, 'nope').findOpenPrs('acme', 'widgets', 'b'), (e: GitHubError) => e.status === 401 && !e.retryable);
  const c = new GitHubClient(gh.url, 'good-token');
  gh.failNext({ status: 502 });
  await assert.rejects(c.findOpenPrs('acme', 'widgets', 'b'), (e: GitHubError) => e.status === 502 && e.retryable);
  gh.failNext({ status: 403, headers: { 'x-ratelimit-remaining': '0' } });
  await assert.rejects(c.findOpenPrs('acme', 'widgets', 'b'), (e: GitHubError) => e.status === 403 && e.retryable);
  gh.failNext({ status: 403 });
  await assert.rejects(c.findOpenPrs('acme', 'widgets', 'b'), (e: GitHubError) => e.status === 403 && !e.retryable);
  await assert.rejects(new GitHubClient('http://127.0.0.1:1', 'good-token', 2000).findOpenPrs('a', 'b', 'c'), (e: GitHubError) => e.status === 0 && e.retryable);
});

test('webhook: GitHub signature is an HMAC of the exact bytes', () => {
  const raw = Buffer.from('{"action":"closed"}');
  const sig = `sha256=${createHmac('sha256', 's3cret').update(raw).digest('hex')}`;
  assert.equal(verifyGithubSignature(raw, sig, 's3cret'), true);
  assert.equal(verifyGithubSignature(Buffer.from('{"action":"opened"}'), sig, 's3cret'), false);
  assert.equal(verifyGithubSignature(raw, sig, 'other'), false);
  assert.equal(verifyGithubSignature(raw, sig.replace('sha256=', 'sha1='), 's3cret'), false);
  assert.equal(verifyGithubSignature(raw, sig, ''), false); // no secret configured: reject everything
  assert.equal(verifyGithubSignature(undefined, sig, 's3cret'), false);
});

test('webhook: workflow_run outcome → CI status', () => {
  assert.equal(githubCiStatus({ status: 'in_progress' }), 'ci_running');
  assert.equal(githubCiStatus({ status: 'completed', conclusion: 'success' }), 'ci_passed');
  assert.equal(githubCiStatus({ status: 'completed', conclusion: 'timed_out' }), 'ci_failed');
  assert.equal(githubCiStatus({ status: 'completed', conclusion: 'cancelled' }), null);
});

test('forge: needs a platform and a token; local folders never get one', () => {
  const base = { kind: 'local_git', gitlab: {}, github: {}, credentialRefId: 'c1' };
  assert.equal(forgeOf(base).kind, 'none');
  assert.deepEqual(forgeOf({ ...base, github: { owner: 'acme', repo: 'widgets' } }), { kind: 'github', apiUrl: 'https://api.github.com', owner: 'acme', repo: 'widgets', label: 'GitHub acme/widgets' });
  assert.equal(forgeOf({ ...base, gitlab: { baseUrl: 'https://gl', projectPath: 'g/r' } }).kind, 'gitlab');
  const noToken = forgeOf({ ...base, credentialRefId: null, github: { owner: 'acme', repo: 'widgets' } });
  assert.equal(noToken.kind, 'none');
  assert.match((noToken as { reason: string }).reason, /tanpa token/);
  assert.equal(forgeOf({ ...base, kind: 'local_dir', github: { owner: 'a', repo: 'b' } }).kind, 'none');
});

test('repository settings: auto reads the remote, explicit fields win, one platform is kept', () => {
  const svc = new ProjectsService(null as never, null as never, null as never, null as never);
  const resolve = (dto: object, remote: string | null) => (svc as unknown as { resolveForge: (d: object, r: string | null) => { gitlab: object; github: object } }).resolveForge({ forge: 'auto', gitlab: {}, github: {}, ...dto }, remote);
  assert.deepEqual(resolve({}, 'git@github.com:acme/widgets.git'), { gitlab: {}, github: { apiUrl: 'https://api.github.com', owner: 'acme', repo: 'widgets' } });
  assert.deepEqual(resolve({}, 'https://gitlab.corp.id/ops/infra.git'), { gitlab: { baseUrl: 'https://gitlab.corp.id', projectPath: 'ops/infra' }, github: {} });
  assert.deepEqual(resolve({}, 'https://git.corp.id/ops/infra.git'), { gitlab: {}, github: {} });
  assert.deepEqual(resolve({ forge: 'gitlab' }, 'https://git.corp.id/ops/infra.git'), { gitlab: { baseUrl: 'https://git.corp.id', projectPath: 'ops/infra' }, github: {} });
  assert.deepEqual(resolve({ forge: 'github', github: { repo: 'renamed' } }, 'https://github.com/acme/widgets'), { gitlab: {}, github: { apiUrl: 'https://api.github.com', owner: 'acme', repo: 'renamed' } });
  assert.deepEqual(resolve({ forge: 'none' }, 'https://github.com/acme/widgets'), { gitlab: {}, github: {} });
  assert.throws(() => resolve({ forge: 'github' }, null), /owner dan repo wajib/);
});

test('git askpass: the token reaches the server as Basic auth with the platform username', async () => {
  const auths: string[] = [];
  const url = await serve((req, res) => {
    if (!req.headers.authorization) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' });
      return res.end();
    }
    auths.push(Buffer.from(req.headers.authorization.replace(/^Basic /, ''), 'base64').toString());
    res.writeHead(403);
    res.end();
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-askpass-'));
  const env = credentialEnvForGit('tok-123', dir, gitUsernameFor('github_token'));
  const r = await git(dir, ['ls-remote', '--heads', `${url}/acme/widgets.git`], { env, allowFail: true, timeoutMs: 20_000 });
  assert.notEqual(r.code, 0);
  assert.deepEqual(auths, ['x-access-token:tok-123']);
  assert.ok(!r.stderr.includes('tok-123'));
  assert.equal(gitUsernameFor('gitlab_token'), 'oauth2');
  assert.equal(fs.statSync(env.GIT_ASKPASS).mode & 0o777, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});
