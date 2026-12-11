'use strict';
/**
 * Mock GitLab (subset of REST v4 merge requests + webhooks) for local E2E of Hermes Workspace.
 * NOT GitLab: it exists because a real GitLab CE instance is too heavy for this host.
 * Fault injection: POST /mock/fail-next {count,status}, POST /mock/timeout-after-create,
 * POST /mock/pipeline {iid,status}, POST /mock/merge {iid}.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.HW_MOCK_GITLAB_PORT || 4330);
const DATA = process.env.HW_MOCK_GITLAB_DIR || path.resolve(__dirname, '../../data/mock-gitlab');
const WEBHOOK_URL = process.env.HW_WEBHOOK_URL || 'http://127.0.0.1:4310/api/webhooks/gitlab';
const WEBHOOK_SECRET = process.env.HW_GITLAB_WEBHOOK_SECRET || '';
const DB = path.join(DATA, 'db.json');
fs.mkdirSync(DATA, { recursive: true });

const load = () => (fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : { seq: 0, mrs: [], faults: { failNext: 0, failStatus: 500, timeoutAfterCreate: false }, calls: [] });
let db = load();
const save = () => fs.writeFileSync(DB, JSON.stringify(db, null, 2));
const token = () => (fs.existsSync(path.join(DATA, 'token.txt')) ? fs.readFileSync(path.join(DATA, 'token.txt'), 'utf8').trim() : null);

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => {
      try {
        resolve(s ? JSON.parse(s) : {});
      } catch {
        resolve({});
      }
    });
  });
}

async function webhook(kind, payload) {
  if (!WEBHOOK_SECRET) return { skipped: 'no secret configured' };
  const res = await fetch(WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gitlab-Token': WEBHOOK_SECRET, 'X-Gitlab-Event': kind === 'pipeline' ? 'Pipeline Hook' : 'Merge Request Hook', 'X-Gitlab-Event-UUID': crypto.randomUUID() },
    body: JSON.stringify(payload),
  }).catch((e) => ({ status: 0, text: async () => e.message }));
  return { status: res.status, body: await res.text() };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;
  try {
    if (p === '/health') return send(res, 200, { ok: true, mock: true });
    if (req.method === 'GET' && (p === '/' || /\/-\/merge_requests\/\d+$/.test(p))) {
      const iid = Number(p.split('/').pop());
      const list = p === '/' ? db.mrs : db.mrs.filter((m) => m.iid === iid);
      const rows = list.map((m) => `<tr><td>!${m.iid}</td><td>${esc(m.title)}</td><td>${esc(m.source_branch)} → ${esc(m.target_branch)}</td><td>${m.state}</td><td>${m.pipeline || '-'}</td></tr>`).join('');
      const detail = p === '/' ? '' : list.map((m) => `<h2>Description</h2><pre style="white-space:pre-wrap">${esc(m.description)}</pre>`).join('');
      return send(res, 200, `<!doctype html><meta charset="utf-8"><title>Mock GitLab</title><body style="font-family:system-ui;background:#0b0f14;color:#e6edf3;padding:24px"><h1>Mock GitLab <small style="color:#8b949e">(bukan GitLab asli — untuk E2E lokal)</small></h1><table border="1" cellpadding="6" style="border-collapse:collapse"><tr><th>MR</th><th>Title</th><th>Branch</th><th>State</th><th>Pipeline</th></tr>${rows}</table>${detail}</body>`, 'text/html; charset=utf-8');
    }
    if (p.startsWith('/mock/')) {
      const body = await readBody(req);
      if (p === '/mock/fail-next') {
        db.faults.failNext = Number(body.count ?? 1);
        db.faults.failStatus = Number(body.status ?? 500);
      } else if (p === '/mock/timeout-after-create') db.faults.timeoutAfterCreate = true;
      else if (p === '/mock/reset') db = { seq: 0, mrs: [], faults: { failNext: 0, failStatus: 500, timeoutAfterCreate: false }, calls: [] };
      else if (p === '/mock/pipeline' || p === '/mock/merge') {
        const mr = db.mrs.find((m) => m.iid === Number(body.iid));
        if (!mr) return send(res, 404, { message: 'MR not found' });
        let hook;
        if (p === '/mock/pipeline') {
          mr.pipeline = body.status || 'success';
          hook = await webhook('pipeline', { object_kind: 'pipeline', object_attributes: { id: Math.floor(Math.random() * 1e6), ref: mr.source_branch, sha: mr.sha, status: mr.pipeline }, merge_request: { iid: mr.iid, source_branch: mr.source_branch, target_branch: mr.target_branch }, project: { path_with_namespace: mr.project } });
        } else {
          mr.state = 'merged';
          hook = await webhook('merge_request', { object_kind: 'merge_request', object_attributes: { iid: mr.iid, state: 'merged', source_branch: mr.source_branch, target_branch: mr.target_branch, action: 'merge' }, project: { path_with_namespace: mr.project } });
        }
        save();
        return send(res, 200, { ok: true, mr, webhook: hook });
      } else if (p === '/mock/state') return send(res, 200, db);
      save();
      return send(res, 200, { ok: true, faults: db.faults });
    }
    const m = p.match(/^\/api\/v4\/projects\/([^/]+)\/merge_requests(?:\/(\d+))?$/);
    if (!m) return send(res, 404, { message: '404 Not Found' });
    const expected = token();
    if (!expected || req.headers['private-token'] !== expected) return send(res, 401, { message: '401 Unauthorized' });
    const project = decodeURIComponent(m[1]);
    db.calls.push({ at: new Date().toISOString(), method: req.method, path: p + url.search });
    db.calls = db.calls.slice(-200);
    if (req.method === 'GET' && m[2]) {
      const mr = db.mrs.find((x) => x.project === project && x.iid === Number(m[2]));
      return mr ? send(res, 200, mr) : send(res, 404, { message: '404 Not found' });
    }
    if (req.method === 'GET') {
      const state = url.searchParams.get('state');
      const sb = url.searchParams.get('source_branch');
      return send(res, 200, db.mrs.filter((x) => x.project === project && (!state || x.state === state) && (!sb || x.source_branch === sb)));
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (db.faults.failNext > 0) {
        db.faults.failNext--;
        save();
        return send(res, db.faults.failStatus, { message: 'injected failure' });
      }
      if (!body.source_branch || !body.target_branch || !body.title) return send(res, 400, { message: 'missing fields' });
      if (db.mrs.some((x) => x.project === project && x.state === 'opened' && x.source_branch === body.source_branch)) {
        return send(res, 409, { message: ['Another open merge request already exists for this source branch: !' + db.mrs.find((x) => x.source_branch === body.source_branch).iid] });
      }
      const iid = db.mrs.filter((x) => x.project === project).length + 1;
      const mr = {
        id: ++db.seq,
        iid,
        project,
        title: body.title,
        description: body.description || '',
        state: 'opened',
        source_branch: body.source_branch,
        target_branch: body.target_branch,
        sha: crypto.randomBytes(20).toString('hex'),
        web_url: `http://localhost:${PORT}/${project}/-/merge_requests/${iid}`,
        labels: body.labels || '',
        created_at: new Date().toISOString(),
      };
      db.mrs.push(mr);
      if (db.faults.timeoutAfterCreate) {
        db.faults.timeoutAfterCreate = false;
        save();
        return send(res, 504, { message: 'gateway timeout (MR was created)' });
      }
      save();
      return send(res, 201, mr);
    }
    return send(res, 405, { message: 'method not allowed' });
  } catch (e) {
    return send(res, 500, { message: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`mock gitlab on :${PORT} (webhooks → ${WEBHOOK_URL})`));
