import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitLabClient, GitLabError } from '../gitlab/gitlab.client';

/** Runs the mock GitLab server on a free port with an isolated data dir. */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-mockgl-'));
const port = 45000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
let proc: ChildProcess;
const project = 'demo/unit';

before(async () => {
  fs.writeFileSync(path.join(dir, 'token.txt'), 'unit-token-123');
  proc = spawn(process.execPath, [path.resolve(__dirname, '../../../../tools/mock-gitlab/server.js')], { env: { ...process.env, HW_MOCK_GITLAB_PORT: String(port), HW_MOCK_GITLAB_DIR: dir, HW_WEBHOOK_URL: 'http://127.0.0.1:1/none' }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('mock gitlab did not start');
});
after(() => {
  proc?.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

const input = (branch: string) => ({ source_branch: branch, target_branch: 'main', title: 't', description: 'd' });

/** The reconcile pattern used by MrService: look up by source branch first, create only when absent. */
async function ensureMr(c: GitLabClient, branch: string) {
  const found = (await c.findOpenMrs(project, branch))[0];
  return found ?? c.createMr(project, input(branch));
}

test('wrong token is rejected and not retryable', async () => {
  const c = new GitLabClient(base, 'nope');
  await assert.rejects(c.findOpenMrs(project, 'x'), (e: GitLabError) => e.status === 401 && !e.retryable);
});

test('5xx is surfaced as retryable', async () => {
  const c = new GitLabClient(base, 'unit-token-123');
  await fetch(`${base}/mock/fail-next`, { method: 'POST', body: JSON.stringify({ count: 1, status: 502 }) });
  await assert.rejects(c.createMr(project, input('agent/fail')), (e: GitLabError) => e.status === 502 && e.retryable);
});

test('timeout after create + retry reconciles to the single existing MR', async () => {
  const c = new GitLabClient(base, 'unit-token-123', 1500);
  await fetch(`${base}/mock/timeout-after-create`, { method: 'POST', body: '{}' });
  await assert.rejects(ensureMr(c, 'agent/TASK-1-x'), (e: GitLabError) => e.retryable);
  const retry = await ensureMr(c, 'agent/TASK-1-x');
  const again = await ensureMr(c, 'agent/TASK-1-x');
  assert.equal(retry.iid, again.iid);
  const all = await c.findOpenMrs(project, 'agent/TASK-1-x');
  assert.equal(all.length, 1);
});

test('duplicate create for the same open branch is refused by GitLab (409)', async () => {
  const c = new GitLabClient(base, 'unit-token-123');
  await ensureMr(c, 'agent/TASK-2-y');
  await assert.rejects(c.createMr(project, input('agent/TASK-2-y')), (e: GitLabError) => e.status === 409);
});
