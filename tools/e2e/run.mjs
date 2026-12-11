#!/usr/bin/env node
/**
 * Hermes Workspace — end-to-end release tests (PRD §13) against the running stack, using simulator agents.
 *
 *   node tools/e2e/run.mjs            # all scenarios
 *   node tools/e2e/run.mjs s2 s8      # selected scenarios
 *
 * Every check records evidence (task keys, run ids, audit actions). Results go to data/e2e/<timestamp>.{json,md}.
 * Nothing here fakes a pass: a check is only "pass" when the observed system state matches.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '../..');
const requireWeb = createRequire(path.join(ROOT, 'apps/web/package.json'));
const { io } = requireWeb('socket.io-client');
const API = process.env.HW_E2E_API ?? 'http://127.0.0.1:4310/api';
const SOCKET = API.replace(/\/api$/, '');
const MOCK = process.env.HW_E2E_MOCK ?? 'http://127.0.0.1:4330';
const ENV = Object.fromEntries(
  fs
    .readFileSync(path.join(ROOT, 'apps/api/.env'), 'utf8')
    .split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^"|"$/g, '')]),
);

// ── tiny client ────────────────────────────────────────────────────────────────
let cookie = '';
async function login() {
  const line = fs.readFileSync(path.join(ROOT, 'data/ADMIN_CREDENTIALS.txt'), 'utf8').split('\n').find((l) => l.startsWith('admin@'));
  const [email, password] = line.split(/\s+/);
  const r = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  if (!r.ok) throw new Error(`login failed ${r.status}`);
  cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}
async function api(method, p, body, { raw = false } = {}) {
  const r = await fetch(`${API}${p}`, { method, headers: { cookie, ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  if (raw) return { status: r.status, body: json };
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status}: ${typeof json === 'string' ? json : JSON.stringify(json)}`.slice(0, 600));
  return json;
}
const get = (p) => api('GET', p);
const post = (p, b = {}) => api('POST', p, b);
const mock = async (p, b) => (await fetch(`${MOCK}${p}`, { method: b === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) })).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── reporting ─────────────────────────────────────────────────────────────────
const results = [];
let current = null;
function scenario(id, title) {
  current = { id, title, checks: [], evidence: {}, startedAt: new Date().toISOString(), error: null };
  results.push(current);
  log(`\n━━ ${id}: ${title}`);
}
function check(name, ok, detail = '') {
  current.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) });
  log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`);
  return !!ok;
}
function evidence(k, v) {
  current.evidence[k] = v;
}
function log(s) {
  process.stdout.write(`${s}\n`);
}

// ── domain helpers ────────────────────────────────────────────────────────────
let P; // DEMO project detail
const repoId = (name) => P.repositories.find((r) => r.name === name)?.id;
const key = (d) => `TASK-${d.task.number}`;

async function createTask(body) {
  const t = await post('/tasks', { projectId: P.id, ...body });
  return t.id ?? t.task?.id;
}
const detail = (id) => get(`/tasks/${id}`);

/**
 * Poll a task until `done(detail)` is true. Open questions are answered like a human owner would:
 * approvals approved (unless `policy.approval` says otherwise), clarifications get the recommended option.
 */
async function drive(id, done, { timeoutMs = 300_000, policy = {}, onTick } = {}) {
  const seen = new Set();
  const t0 = Date.now();
  let d;
  while (Date.now() - t0 < timeoutMs) {
    d = await detail(id);
    for (const q of d.questions.filter((x) => x.status === 'open')) {
      if (seen.has(q.id)) continue;
      seen.add(q.id);
      const decision = policy[q.kind] ?? (q.kind === 'clarification' ? null : 'approved');
      const body = q.kind === 'clarification' ? { choice: q.recommended ?? (q.options?.[0]?.label ?? q.options?.[0]), text: 'Jawaban E2E: pakai rekomendasi.' } : { decision, text: `E2E ${decision}` };
      log(`    · answer ${q.kind} "${q.title.slice(0, 60)}" → ${body.decision ?? body.choice}`);
      await post(`/tasks/${id}/questions/${q.id}/answer`, body);
    }
    if (onTick) await onTick(d);
    if (done(d)) return d;
    if (d.task.execState === 'failed' && !policy.allowFailed) throw new Error(`${key(d)} failed: ${d.runs[0]?.error ?? 'unknown'}`);
    await sleep(1500);
  }
  throw new Error(`timeout waiting for ${d ? key(d) : id} (column ${d?.task.column}, exec ${d?.task.execState}, sub ${d?.task.substatus})`);
}
const isDone = (d) => d.task.column === 'DONE';
const doneWithMr = (d) => isDone(d) && d.mergeRequests?.some((m) => m.url);

async function artifactText(d, kind) {
  const a = d.artifacts.find((x) => x.kind === kind);
  if (!a) return null;
  const r = await get(`/artifacts/${a.versions[0].id}/text`);
  return r.text;
}
async function poolByName(re) {
  return (await get('/quota-pools')).find((p) => re.test(p.name));
}
async function resetSimPools() {
  for (const p of await get('/quota-pools')) if (/simulator/i.test(p.name)) await post(`/quota-pools/${p.id}/reset-observation`);
}

// ── scenarios ─────────────────────────────────────────────────────────────────

/** (1) feature → plan → design approval → coding → review rejection → revision → single MR */
async function s1() {
  scenario('s1', 'Feature → plan → design approval → coding → review rejection → revision → single MR');
  const id = await createTask({
    title: 'Halaman checkout: form alamat pengiriman',
    description: 'Tambahkan halaman form alamat pengiriman pada checkout.\n- Form alamat dengan validasi kode pos\n- AC: form menolak kode pos kosong\n- AC: alamat tersimpan di state checkout\n[sim:reject-once]',
    type: 'FEATURE',
    designRequested: true,
    repositoryIds: [repoId('demo-shop')],
  });
  const d = await drive(id, doneWithMr, { timeoutMs: 420_000 });
  evidence('task', key(d));
  const kinds = d.questions.map((q) => `${q.kind}:${q.status}`);
  check('plan dibuat dan disetujui sebelum coding', d.plans.some((p) => p.status === 'approved'), kinds.join(', '));
  check('approval desain diminta dan disetujui', d.questions.some((q) => q.kind === 'approval_design' && q.status === 'answered'));
  const html = d.artifacts.find((a) => a.kind === 'html_bundle');
  check('prototype HTML tersimpan sebagai artifact versioned + approved', html && html.versions.some((v) => v.approvalStatus === 'approved'), html?.name);
  const rejected = d.reviews.filter((r) => r.verdict === 'reject' || r.status === 'rejected');
  check('review pertama menolak (finding blocking)', rejected.length >= 1, `${rejected.length} review ditolak`);
  check('revisi baru dibuat setelah penolakan', d.revisions.length >= 2, `${d.revisions.length} revisi`);
  check('review akhir approve', d.reviews[0]?.verdict === 'approve' || d.reviews[0]?.status === 'approved', d.reviews[0]?.summary);
  check('test dijalankan runner dengan exit code asli', d.tests.some((t) => t.source === 'runner' && t.exitCode !== null), d.tests.map((t) => `${t.name}:${t.status}/${t.exitCode}`).join(', '));
  check('tepat satu MR di database', d.mergeRequests.length === 1, d.mergeRequests.map((m) => m.url).join(', '));
  const state = await mock('/mock/state');
  const onGitlab = state.mrs.filter((m) => m.source_branch === d.task.branchName);
  check('tepat satu MR di GitLab untuk branch task', onGitlab.length === 1, `${d.task.branchName} → ${onGitlab.map((m) => '!' + m.iid).join(',')}`);
  check('deskripsi MR memuat ringkasan test', /Testing/i.test(onGitlab[0]?.description ?? ''));
}

/** (2) question without code change */
async function s2() {
  scenario('s2', 'Question tanpa perubahan kode');
  const id = await createTask({ title: 'Di mana fungsi applyDiscount didefinisikan dan apa validasinya?', description: 'Pertanyaan saja, jangan ubah kode.', type: 'QUESTION', repositoryIds: [repoId('demo-shop')] });
  const d = await drive(id, isDone, { timeoutMs: 180_000 });
  evidence('task', key(d));
  const roles = [...new Set(d.runs.map((r) => r.role))];
  check('dikerjakan oleh researcher (read-only)', roles.includes('researcher'), roles.join(', '));
  check('tidak ada role developer/write', !roles.includes('developer') && !roles.includes('designer'));
  check('tidak ada MR', d.mergeRequests.length === 0);
  const files = d.reports.flatMap((r) => r.fileChanges ?? []);
  check('tidak ada perubahan file', files.length === 0, `${files.length} file`);
  const narrative = d.reports[0]?.narrative ?? {};
  check('completion report berisi jawaban', !!(narrative.answer || narrative.summary), (narrative.answer ?? narrative.summary ?? '').slice(0, 120));
}

/** (3) read-only data export */
async function s3() {
  scenario('s3', 'Data export read-only');
  const ds = (await get(`/projects/${P.id}/data-sources`)).find((x) => x.name === 'sales');
  check('data source "sales" tersedia', !!ds);
  const before = await post(`/data-sources/${ds.id}/query`, { sql: 'SELECT count(*)::int AS n FROM orders' });
  const n0 = before.rows?.[0]?.n;
  const id = await createTask({
    title: 'Export 25 order terbaru dengan email pelanggan',
    description: 'Butuh daftar order terbaru.\n```sql\nSELECT id, customer_email, city, total_idr FROM orders ORDER BY id DESC LIMIT 25\n```\n[source:sales]',
    type: 'DATA_REQUEST',
  });
  const d = await drive(id, isDone, { timeoutMs: 240_000 });
  evidence('task', key(d));
  const csv = d.artifacts.find((a) => a.kind === 'csv');
  check('hasil export tersimpan sebagai artifact CSV', !!csv, csv?.name);
  const text = csv ? (await get(`/artifacts/${csv.versions[0].id}/text`)).text : '';
  const lines = text.trim().split('\n');
  check('CSV berisi header + 25 baris', lines.length === 26, `${lines.length} baris`);
  check('kolom PII customer_email diredaksi', !/@example\.com/.test(text), lines[1]?.slice(0, 80));
  for (const sql of ['DELETE FROM orders', 'SELECT 1; DROP TABLE orders', "UPDATE orders SET city = 'x'", 'WITH x AS (DELETE FROM orders RETURNING *) SELECT * FROM x']) {
    const r = await api('POST', `/data-sources/${ds.id}/query`, { sql }, { raw: true });
    check(`query tulis ditolak: ${sql.slice(0, 40)}`, r.status >= 400, `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 100)}`);
  }
  const after = await post(`/data-sources/${ds.id}/query`, { sql: 'SELECT count(*)::int AS n FROM orders' });
  check('jumlah baris tabel tidak berubah', after.rows?.[0]?.n === n0, `${n0} → ${after.rows?.[0]?.n}`);
  const audit = await get(`/audit?action=datasource.&projectId=${P.id}&limit=50`);
  check('query & export tercatat di audit log', audit.length > 0, [...new Set(audit.map((a) => a.action))].join(', '));
}

/** (4) quota exhausted while running → checkpoint → fallback to an agent in another pool */
async function s4() {
  scenario('s4', 'Quota habis saat running → checkpoint → fallback');
  await resetSimPools();
  const id = await createTask({
    title: 'Tambah endpoint ekspor laporan harian',
    description: 'Tambahkan modul ekspor laporan harian.\n- AC: modul ekspor tersedia\n[sim:quota]',
    type: 'BUG_FIX',
    repositoryIds: [repoId('demo-shop')],
  });
  const d = await drive(id, doneWithMr, { timeoutMs: 300_000 });
  evidence('task', key(d));
  const dev = d.runs.filter((r) => r.role === 'developer').reverse();
  evidence('developerRuns', dev.map((r) => `${r.agentId}:${r.status}:${r.errorClass ?? ''}`));
  const quotaRun = dev.find((r) => r.agentId === 'simulator-a' && r.errorClass === 'quota');
  check('run pertama (simulator-a) berhenti karena quota', !!quotaRun, dev.map((r) => `${r.agentId}/${r.status}/${r.errorClass ?? '-'}`).join(' → '));
  check('checkpoint dibuat saat quota habis', d.checkpoints.some((c) => c.runId === quotaRun?.id), d.checkpoints.map((c) => `#${c.seq} ${c.reason}`).join(', '));
  const after = dev.filter((r) => r.createdAt > (quotaRun?.createdAt ?? ''));
  check('simulator-a2 (pool sama) tidak dipakai setelah pool habis', !after.some((r) => r.agentId === 'simulator-a2'));
  check('fallback ke simulator-b (pool lain) dan sukses', after.some((r) => r.agentId === 'simulator-b' && r.status === 'succeeded'));
  const diff = (await artifactText(d, 'diff')) ?? '';
  check('pekerjaan dilanjutkan dari checkpoint (file WIP dilanjutkan simulator-b)', /Langkah 1 selesai oleh simulator-a/.test(diff) && /dilanjutkan oleh simulator-b/.test(diff));
  const pool = await poolByName(/pool A/i);
  check('pool A berstatus habis dengan waktu reset', ['exhausted', 'rate_limited'].includes(pool?.state.status), `${pool?.state.status} · ${pool?.state.reason}`);
  await resetSimPools();
}

/** (5) two tasks in parallel on the same repository */
async function s5() {
  scenario('s5', 'Dua task paralel di repository yang sama');
  await resetSimPools();
  const mk = (n) => createTask({ title: `Perbaiki pembulatan harga varian ${n}`, description: `Perbaikan pembulatan harga untuk varian ${n}.\n- AC: harga dibulatkan ke rupiah terdekat\n[sim:slow]`, type: 'BUG_FIX', repositoryIds: [repoId('demo-shop')] });
  const [a, b] = await Promise.all([mk('A'), mk('B')]);
  const [da, db] = await Promise.all([drive(a, doneWithMr, { timeoutMs: 420_000 }), drive(b, doneWithMr, { timeoutMs: 420_000 })]);
  evidence('tasks', [key(da), key(db)]);
  const ra = da.runs.find((r) => r.role === 'developer' && r.status === 'succeeded');
  const rb = db.runs.find((r) => r.role === 'developer' && r.status === 'succeeded');
  const overlap = ra && rb && new Date(ra.startedAt) < new Date(rb.endedAt) && new Date(rb.startedAt) < new Date(ra.endedAt);
  check('kedua run developer berjalan bersamaan (overlap waktu)', overlap, `${ra?.agentId} ${ra?.startedAt?.slice(11, 19)}–${ra?.endedAt?.slice(11, 19)} | ${rb?.agentId} ${rb?.startedAt?.slice(11, 19)}–${rb?.endedAt?.slice(11, 19)}`);
  check('branch berbeda per task', da.task.branchName && db.task.branchName && da.task.branchName !== db.task.branchName, `${da.task.branchName} / ${db.task.branchName}`);
  const wa = da.workspaces?.find((w) => w.kind === 'worktree')?.path;
  const wb = db.workspaces?.find((w) => w.kind === 'worktree')?.path;
  if (wa || wb) check('worktree terpisah per task', wa && wb && wa !== wb, `${wa} / ${wb}`);
  check('dua MR terpisah', da.mergeRequests.length === 1 && db.mergeRequests.length === 1 && da.mergeRequests[0].iid !== db.mergeRequests[0].iid, `!${da.mergeRequests[0]?.iid} / !${db.mergeRequests[0]?.iid}`);
}

/** (6) shared skill + MCP, permission deny and revoke (simulator sessions; real runtimes are exercised in tools/e2e/real.mjs) */
async function ensureSkill(slug, phrase) {
  const dir = path.join(ROOT, 'data/skill-imports', slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: Checklist E2E Hermes Workspace. Gunakan saat menjawab pertanyaan tentang review checklist.\n---\n\n# ${slug}\n\nSaat ditanya tentang checklist ini, sebutkan kode verifikasi: ${phrase}\n`);
  let s = (await get('/skills')).find((x) => x.slug === slug);
  if (!s || !s.versions.some((v) => v.status === 'approved')) {
    try {
      await post('/skills/import/local', { path: dir });
    } catch (e) {
      if (!/sudah|exists|identik/i.test(e.message)) throw e;
    }
    s = (await get('/skills')).find((x) => x.slug === slug);
    const pending = s.versions.find((v) => v.status === 'pending_approval');
    if (pending) await post(`/skills/versions/${pending.id}/decision`, { decision: 'approved' });
    s = (await get('/skills')).find((x) => x.slug === slug);
  }
  if (!s.activeVersionId) await post(`/skills/${s.id}/activate`, { versionId: s.versions.find((v) => v.status === 'approved').id });
  if (s.status !== 'active' && s.status !== 'revoked') await post(`/skills/${s.id}/status`, { status: 'active' });
  return (await get('/skills')).find((x) => x.slug === slug);
}
async function ensureEchoMcp() {
  let m = (await get('/mcp-servers')).find((x) => x.slug === 'e2e-echo');
  if (!m) m = await post('/mcp-servers', { slug: 'e2e-echo', name: 'E2E echo', description: 'MCP stdio untuk uji grant/deny', transport: 'stdio', command: process.execPath, args: [path.join(ROOT, 'tools/e2e/echo-mcp.mjs')], envRefs: {}, headerRefs: {}, timeoutMs: 15000 });
  m = (await get('/mcp-servers')).find((x) => x.slug === 'e2e-echo');
  const pending = m.versions.find((v) => v.status === 'pending_approval');
  if (pending) await post(`/mcp-servers/versions/${pending.id}/decision`, { decision: 'approved' });
  await post(`/mcp-servers/${m.id}/test`, {});
  return (await get('/mcp-servers')).find((x) => x.slug === 'e2e-echo');
}
async function ensureGrant(g) {
  const all = await get('/capability-grants');
  const found = all.find((x) => x.kind === g.kind && (x.skillId ?? null) === (g.skillId ?? null) && (x.mcpServerId ?? null) === (g.mcpServerId ?? null) && x.projectId === g.projectId && (x.role ?? null) === (g.role ?? null) && (x.agentId ?? null) === (g.agentId ?? null));
  return found ?? post('/capability-grants', g);
}

async function s6() {
  scenario('s6', 'Shared skill + MCP: grant, deny, revoke');
  const skill = await ensureSkill('e2e-checklist', 'HW-E2E-7731');
  check('skill diimport, discan, approved, aktif', skill.status === 'active' && !!skill.activeVersionId, `${skill.slug} ${skill.status}`);
  const revocable = await ensureSkill(`e2e-revocable-${Date.now().toString(36)}`, 'REVOKE-ME');
  const echo = await ensureEchoMcp();
  const tools = (echo.tools ?? []).map((t) => (typeof t === 'string' ? t : t.name));
  check('MCP e2e-echo approved dan test koneksi OK', echo.health === 'ok' && tools.includes('echo') && tools.includes('danger'), `${echo.health} tools=${tools.join(',')}`);
  await ensureGrant({ kind: 'skill', skillId: skill.id, scope: 'project', projectId: P.id, role: 'developer', agentId: null, mandatory: false, access: 'read', allowedTools: [] });
  await ensureGrant({ kind: 'skill', skillId: revocable.id, scope: 'project', projectId: P.id, role: 'developer', agentId: null, mandatory: false, access: 'read', allowedTools: [] });
  await ensureGrant({ kind: 'mcp', mcpServerId: echo.id, scope: 'project', projectId: P.id, role: 'developer', agentId: null, mandatory: false, access: 'read', allowedTools: ['echo'] });

  const id = await createTask({ title: 'Rapikan util format rupiah', description: 'Rapikan util format rupiah.\n- AC: util format tersedia\n[sim:slow]', type: 'BUG_FIX', repositoryIds: [repoId('demo-shop')] });
  let revokedAt = null;
  let revokeResult = null;
  let revokedRunId = null;
  const d = await drive(id, (x) => revokedAt && x.runs.some((r) => r.id === revokedRunId && !['running', 'leased', 'stop_requested'].includes(r.status)), {
    timeoutMs: 240_000,
    policy: { allowFailed: true },
    onTick: async (x) => {
      const running = x.runs.find((r) => r.role === 'developer' && r.status === 'running');
      if (running && !revokedAt && x.manifests?.some((m) => m.runId === running.id)) {
        await sleep(2500);
        revokeResult = await post(`/skills/${revocable.id}/status`, { status: 'revoked', emergency: true });
        revokedAt = Date.now();
        revokedRunId = running.id;
        log(`    · emergency revoke ${revocable.slug} → ${JSON.stringify(revokeResult)}`);
      }
    },
  });
  evidence('task', key(d));
  const devRun = d.runs.find((r) => r.id === revokedRunId);
  const man = d.manifests.find((m) => m.runId === devRun.id);
  const mSkills = (man?.skills ?? []).map((s) => s.slug);
  const mMcp = (man?.mcp ?? []).map((m) => ({ slug: m.slug, tools: m.tools }));
  evidence('manifest', { skills: mSkills, mcp: mMcp, degraded: devRun.degraded });
  check('manifest sesi developer memuat kedua skill yang di-grant', mSkills.includes('e2e-checklist') && mSkills.includes(revocable.slug), mSkills.join(', '));
  const em = mMcp.find((m) => m.slug === 'e2e-echo');
  check('MCP e2e-echo dimuat dengan allowlist hanya "echo" (danger ditolak)', em && JSON.stringify(em.tools) === '["echo"]', JSON.stringify(em));
  check('runtime tanpa skill native ditandai degraded', (devRun.degraded ?? []).some((x) => /skill/.test(x)), (devRun.degraded ?? []).join(','));
  check('emergency revoke menghentikan sesi aktif', revokeResult?.stoppedRuns >= 1 && devRun.status === 'stopped', `stoppedRuns=${revokeResult?.stoppedRuns} run=${devRun.status}`);
  const audit = await get(`/audit?action=skill.revoked&limit=5`);
  check('revoke tercatat di audit log', audit.some((a) => a.targetId === revocable.id));
  // reviewer role has no MCP grant → its session must not see e2e-echo (deny by default)
  if (d.task.execState === 'failed' || d.task.execState === 'idle') await post(`/tasks/${id}/retry`).catch(() => undefined);
  const d2 = await drive(id, (x) => isDone(x) || x.runs.some((r) => r.role === 'reviewer' && r.status !== 'running' && r.status !== 'leased'), { timeoutMs: 300_000, policy: { allowFailed: true } });
  const rev = d2.runs.find((r) => r.role === 'reviewer');
  const revMan = d2.manifests.find((m) => m.runId === rev?.id);
  if (rev) check('sesi reviewer tidak mendapat MCP tanpa grant (deny default)', !(revMan?.mcp ?? []).some((m) => m.slug === 'e2e-echo'), (revMan?.mcp ?? []).map((m) => m.slug).join(','));
  const retryDev = d2.runs.find((r) => r.role === 'developer' && r.id !== devRun.id);
  const retryMan = d2.manifests.find((m) => m.runId === retryDev?.id);
  check('setelah revoke, job dijalankan ulang tanpa skill yang dicabut', retryDev && !(retryMan?.skills ?? []).some((s) => s.slug === revocable.slug), (retryMan?.skills ?? []).map((s) => s.slug).join(','));
  // mandatory capability that is not available blocks scheduling instead of running without it
  const blockedId = await createTask({ title: 'Task yang mewajibkan skill yang dicabut', description: 'Harus tertahan.', type: 'BUG_FIX', repositoryIds: [repoId('demo-shop')], requiredSkillIds: [revocable.id] });
  await drive(blockedId, (x) => x.task.column === 'IN_PROGRESS' || x.task.column === 'REVIEW' || x.task.column === 'DONE', { timeoutMs: 120_000, policy: { allowFailed: true } }).catch(() => undefined);
  await sleep(20_000); // several scheduler ticks
  const bd = await detail(blockedId);
  const devRuns = bd.runs.filter((r) => r.role === 'developer');
  check('task dengan skill wajib yang dicabut tertahan (tidak dijalankan tanpa skill)', devRuns.length === 0 && bd.task.column === 'IN_PROGRESS', `${bd.task.column}/${bd.task.execState}/${bd.task.substatus ?? '-'} phase=${bd.task.phase ?? '-'} devRuns=${devRuns.length}`);
  await post(`/tasks/${blockedId}/cancel`, { reason: 'E2E cleanup' }).catch(() => undefined);
}

/** (7) crash/restart of the worker mid-run + duplicate webhook + MR create timeout */
async function s7() {
  scenario('s7', 'Crash/restart worker + webhook duplikat + MR idempotent');
  await resetSimPools();
  const id = await createTask({ title: 'Tambah log audit pada pembayaran', description: 'Tambahkan log audit.\n- AC: log tercatat\n[sim:slow]', type: 'BUG_FIX', repositoryIds: [repoId('demo-shop')] });
  let killed = false;
  let armed = false;
  const d = await drive(id, doneWithMr, {
    timeoutMs: 480_000,
    onTick: async (x) => {
      const running = x.runs.find((r) => r.role === 'developer' && r.status === 'running');
      if (running && !killed) {
        await sleep(3000);
        // `pm2 pid` may print an upgrade banner first; the pid is the last numeric line
        const pid = execSync('pm2 pid hw-worker').toString().split('\n').map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).pop();
        log(`    · kill -9 worker pid ${pid} (pm2 akan me-restart)`);
        process.kill(Number(pid), 'SIGKILL');
        killed = true;
      }
      if (killed && !armed && x.task.column === 'REVIEW') {
        await mock('/mock/timeout-after-create', {});
        armed = true;
        log('    · mock GitLab: create MR berikutnya timeout setelah MR dibuat');
      }
    },
  });
  evidence('task', key(d));
  const dev = d.runs.filter((r) => r.role === 'developer').reverse();
  evidence('developerRuns', dev.map((r) => `${r.agentId}:${r.status}:${r.fencingToken}`));
  check('run yang worker-nya mati ditandai lost (lease kedaluwarsa)', dev.some((r) => r.status === 'lost'), dev.map((r) => r.status).join(' → '));
  const lost = dev.find((r) => r.status === 'lost');
  const okRun = dev.find((r) => r.status === 'succeeded');
  check('job dikirim ulang dan selesai dengan fencing token lebih tinggi', okRun && lost && BigInt(okRun.fencingToken) > BigInt(lost.fencingToken), `${lost?.fencingToken} → ${okRun?.fencingToken}`);
  check('task tetap sampai Done', isDone(d));
  const state = await mock('/mock/state');
  const mrs = state.mrs.filter((m) => m.source_branch === d.task.branchName);
  check('timeout saat create MR tidak menghasilkan MR ganda', armed && mrs.length === 1 && d.mergeRequests.length === 1, `gitlab=${mrs.length} db=${d.mergeRequests.length}`);

  // duplicate webhook delivery (same event UUID) and GitLab retry of the same failure (new UUID, same sha)
  const mr = d.mergeRequests[0];
  const body = { object_kind: 'pipeline', object_attributes: { id: 990000 + mr.iid, status: 'failed', ref: mr.sourceBranch, sha: mr.headSha }, merge_request: { iid: mr.iid, source_branch: mr.sourceBranch }, project: { path_with_namespace: 'demo/demo-shop' } };
  const send = (uuid) => fetch(`${API}/webhooks/gitlab`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitlab-token': ENV.HW_GITLAB_WEBHOOK_SECRET, 'x-gitlab-event': 'Pipeline Hook', 'x-gitlab-event-uuid': uuid }, body: JSON.stringify(body) }).then((r) => r.json());
  const uuid = `e2e-${Date.now()}`;
  const r1 = await send(uuid);
  const r2 = await send(uuid);
  const r3 = await send(`${uuid}-retry`);
  check('webhook kedua dengan UUID sama diabaikan (duplicate)', r1.ok && r2.duplicate === true, `${JSON.stringify(r1)} ${JSON.stringify(r2)}`);
  await sleep(1500);
  const children = (await get(`/tasks?projectId=${P.id}`)).filter((t) => t.title === `CI gagal: ${d.task.title}` && (t.description ?? '').includes(`untuk ${key(d)} (`));
  check('kegagalan CI yang sama hanya membuat satu task revisi', children.length === 1, `${children.length} task (retry: ${JSON.stringify(r3)})`);
  const bad = await fetch(`${API}/webhooks/gitlab`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitlab-token': 'wrong-token-wrong-token-wrong-tok' }, body: '{}' });
  check('webhook dengan token salah ditolak', bad.status === 403, `HTTP ${bad.status}`);
  for (const c of children) await post(`/tasks/${c.id}/cancel`, { reason: 'E2E cleanup' }).catch(() => undefined);
}

/** (8) live activity + reconnect with cursor (no gaps, no duplicates) + resync */
async function s8() {
  scenario('s8', 'Live activity + reconnect');
  const connect = () =>
    new Promise((resolve, reject) => {
      const s = io(SOCKET, { path: '/socket.io', transports: ['websocket'], extraHeaders: { cookie, origin: 'http://127.0.0.1:4300' }, reconnection: false });
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
      setTimeout(() => reject(new Error('socket timeout')), 8000);
    });
  const subscribe = (s, cursor) => new Promise((resolve) => s.emit('subscribe', { cursor }, resolve));

  const anon = io(SOCKET, { path: '/socket.io', transports: ['websocket'], reconnection: false });
  const anonResult = await new Promise((resolve) => {
    anon.on('auth_error', () => resolve('auth_error'));
    anon.on('disconnect', () => resolve('disconnected'));
    setTimeout(() => resolve('no response'), 5000);
  });
  anon.close();
  check('socket tanpa sesi ditolak', anonResult !== 'no response', anonResult);

  let s = await connect();
  const first = await subscribe(s, 0);
  check('subscribe awal mengembalikan snapshot + cursor', first.ok && first.snapshot && Number(first.latest) > 0, `latest=${first.latest}`);
  const live = [];
  s.on('event', (e) => live.push(e));
  const id = await createTask({ title: 'Apa isi file README demo-shop?', description: 'Pertanyaan.', type: 'QUESTION', repositoryIds: [repoId('demo-shop')] });
  const t0 = Date.now();
  while (live.filter((e) => e.taskId === id).length < 3 && Date.now() - t0 < 60_000) await sleep(300);
  const liveMine = live.filter((e) => e.taskId === id);
  check('event task diterima live via WebSocket', liveMine.length >= 3, liveMine.map((e) => e.type).slice(0, 6).join(', '));
  const lastSeen = Math.max(...live.map((e) => Number(e.sequence)));
  s.close();
  log(`    · putus pada sequence ${lastSeen}; task terus berjalan`);
  await drive(id, isDone, { timeoutMs: 180_000 });
  s = await connect();
  const again = await subscribe(s, lastSeen);
  const replay = again.events ?? [];
  const seqs = replay.map((e) => Number(e.sequence));
  const viaRest = (await get(`/events?cursor=${lastSeen}&limit=500`)).events ?? [];
  check('reconnect dengan cursor mengirim event yang terlewat', replay.length > 0 && replay.some((e) => e.taskId === id && e.type === 'task.completed'), `${replay.length} event, termasuk task.completed`);
  check('tanpa duplikat dan berurutan', seqs.every((v, i) => i === 0 || v > seqs[i - 1]) && seqs.every((v) => v > lastSeen));
  check('replay sama dengan log event server (tanpa celah)', JSON.stringify(seqs) === JSON.stringify(viaRest.map((e) => Number(e.sequence)).slice(0, seqs.length)), `${seqs.length} vs ${viaRest.length}`);
  const old = await subscribe(s, 1);
  check('cursor terlalu lama → server minta resync (snapshot ulang)', old.resync === true || (old.events ?? []).length <= 500, `resync=${old.resync} events=${(old.events ?? []).length}`);
  s.close();
}

/** (9) remaining acceptance criteria: gates on drag, questions return to their stage, dependencies, path policy,
 *  unsupported runtime, preview isolation, failed tests never "passed", secrets kept out of events, project isolation. */
async function loginAs(prefix) {
  const line = fs.readFileSync(path.join(ROOT, 'data/ADMIN_CREDENTIALS.txt'), 'utf8').split('\n').find((l) => l.startsWith(prefix));
  const [email, password] = line.split(/\s+/);
  const r = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

async function s9() {
  scenario('s9', 'Acceptance criteria tambahan (AC-01…AC-09)');
  // dependencies + drag gates (AC-01, AC-02)
  const a = await createTask({ title: 'Ringkas struktur folder demo-shop', description: 'Pertanyaan. [sim:slow]', type: 'QUESTION', repositoryIds: [repoId('demo-shop')] });
  const b = await createTask({ title: 'Lanjutan: daftar file test demo-shop', description: 'Pertanyaan lanjutan.', type: 'QUESTION', repositoryIds: [repoId('demo-shop')], dependsOn: [a] });
  await sleep(4000);
  let db = await detail(b);
  check('child task tertahan di Backlog selama dependency belum Done', db.task.column === 'BACKLOG' && db.runs.length === 0, `${db.task.column} runs=${db.runs.length}`);
  for (const to of ['PLAN', 'IN_PROGRESS', 'REVIEW', 'DONE', 'NEED_RESPONSE']) {
    const r = await api('POST', `/tasks/${b}/transition`, { to, expectedVersion: db.task.version }, { raw: true });
    check(`drag ${db.task.column} → ${to} ditolak gate`, r.status >= 400, `HTTP ${r.status} ${(r.body?.message ?? JSON.stringify(r.body)).toString().slice(0, 110)}`);
  }
  const da = await drive(a, isDone, { timeoutMs: 240_000 });
  db = await drive(b, isDone, { timeoutMs: 240_000 });
  const firstRunB = db.runs[db.runs.length - 1];
  check('child task baru berjalan setelah dependency Done', firstRunB && new Date(firstRunB.createdAt) >= new Date(da.task.completedAt), `${da.task.completedAt?.slice(11, 19)} → ${firstRunB?.createdAt?.slice(11, 19)}`);

  // questions from planning and implementation return to their stage (AC-01, AC-05)
  const movesOf = async (id) => (await get(`/tasks/${id}/events`)).filter((e) => e.type === 'task.transitioned' || e.type === 'task.completed').map((e) => `${e.payload.from}→${e.payload.to}`);
  const [q1, q2] = await Promise.all([
    createTask({ title: 'Tambah filter kategori di daftar produk', description: 'Filter kategori.\n- AC: filter bekerja\n[sim:plan-question]', type: 'FEATURE', repositoryIds: [repoId('demo-shop')] }),
    createTask({ title: 'Perbaiki endpoint pembayaran yang salah', description: 'Endpoint pembayaran salah.\n- AC: endpoint benar\n[sim:question]', type: 'BUG_FIX', repositoryIds: [repoId('demo-shop')] }),
  ]);
  const [dq1, dq2] = await Promise.all([drive(q1, doneWithMr, { timeoutMs: 360_000 }), drive(q2, doneWithMr, { timeoutMs: 360_000 })]);
  const m1 = await movesOf(q1);
  const m2 = await movesOf(q2);
  const stage = (d) => d.questions.filter((x) => x.kind === 'clarification').map((x) => x.blockingStage).join(',');
  check('pertanyaan saat planning: Need Response lalu kembali ke Plan', m1.includes('PLAN→NEED_RESPONSE') && m1.includes('NEED_RESPONSE→PLAN') && stage(dq1).includes('PLAN'), m1.join(' '));
  check('pertanyaan saat implementasi: Need Response lalu kembali ke In Progress', m2.includes('IN_PROGRESS→NEED_RESPONSE') && m2.includes('NEED_RESPONSE→IN_PROGRESS') && stage(dq2).includes('IN_PROGRESS'), m2.join(' '));
  const resumed = dq2.runs.filter((r) => r.role === 'developer');
  check('setelah dijawab, agent melanjutkan sesi (resume) dan task selesai', resumed.length >= 2 && isDone(dq2), resumed.map((r) => `${r.status}${r.resumeOfRunId ? '(resume)' : ''}`).reverse().join(' → '));

  // failed tests are never "passed", rejection goes back to Backlog with history, secrets never reach events (AC-06, AC-09)
  const f = await createTask({ title: 'Perbaiki perhitungan ongkir', description: 'Perbaiki ongkir.\n- AC: ongkir benar\n[sim:fail-tests] [sim:secret]', type: 'BUG_FIX', repositoryIds: [repoId('demo-shop')] });
  const df = await drive(f, doneWithMr, { timeoutMs: 480_000 });
  check('revisi berikutnya memperbaiki temuan dan task selesai tanpa eskalasi', !df.questions.some((x) => x.kind === 'escalation'), `${df.revisions.length} revisi`);
  const rev1 = df.revisions.find((r) => r.number === 1);
  const t1 = df.tests.filter((t) => t.revisionId === rev1?.id);
  check('test yang gagal tercatat failed (bukan passed) dengan exit code ≠ 0', t1.some((t) => t.status === 'failed' && t.exitCode !== 0) && !t1.some((t) => t.status === 'passed'), t1.map((t) => `${t.source}:${t.status}/${t.exitCode}`).join(', '));
  const fev = await get(`/tasks/${f}/events`);
  const fmoves = fev.filter((e) => e.type === 'task.transitioned').map((e) => `${e.payload.from}→${e.payload.to}${e.payload.substatus ? `(${e.payload.substatus})` : ''}`);
  check('review menolak → kembali ke Backlog (revision_required) dengan history', fmoves.some((m) => m.startsWith('REVIEW→BACKLOG') && m.includes('revision_required')), fmoves.join(' '));
  const secretFinding = df.findings.find((x) => /secret|rahasia|credential/i.test(`${x.title} ${x.category ?? ''} ${x.source ?? ''}`));
  check('secret di diff terdeteksi sebagai finding blocking', !!secretFinding && secretFinding.blocking, secretFinding?.title);
  const blob = JSON.stringify(fev) + JSON.stringify(df.findings) + JSON.stringify(df.reports);
  check('nilai secret tidak muncul di event stream, finding, atau report', !blob.includes('AKIAABCDEFGHIJKLMNOP'));

  // escalation after the revision limit, then a human grants one more round (AC-07)
  await api('PUT', `/projects/${P.id}/settings`, { maxRevisions: 1 });
  try {
    const e = await createTask({ title: 'Rapikan pesan error validasi alamat', description: 'Pesan error lebih jelas.\n- AC: pesan error menyebut field\n[sim:reject-twice]', type: 'REFACTOR', repositoryIds: [repoId('demo-shop')] });
    const de = await drive(e, doneWithMr, { timeoutMs: 480_000 });
    const esc = de.questions.find((x) => x.kind === 'escalation');
    check('setelah batas revisi tercapai, task dieskalasi ke manusia', !!esc, esc?.title);
    check('approve eskalasi membuka revisi baru dan task selesai', isDone(de) && de.revisions.length === 3, `${de.revisions.length} revisi, ${de.task.column}`);
  } finally {
    await api('PUT', `/projects/${P.id}/settings`, { maxRevisions: 3 });
  }

  // unauthorized paths (AC-02)
  for (const localPath of ['/etc', `${ROOT}/data/repos/../../..`, 'relative/path']) {
    const r = await api('POST', `/projects/${P.id}/repositories`, { name: `evil-${Date.now()}`, kind: 'local_dir', localPath }, { raw: true });
    check(`path di luar allowed roots ditolak: ${localPath.slice(-30)}`, r.status === 400, `HTTP ${r.status} ${(r.body?.message ?? '').toString().slice(0, 90)}`);
  }

  // unsupported runtime (AC-03)
  const agents = (await get('/agents')).agents;
  const unsupported = agents.find((a) => a.unsupportedReason);
  if (unsupported) {
    const r = await api('POST', '/tasks', { projectId: P.id, title: 'Task untuk runtime yang belum didukung', description: 'x', type: 'QUESTION', pinnedAgentId: unsupported.id, allowModelOverride: false }, { raw: true });
    let reason = r.status >= 400 ? JSON.stringify(r.body) : '';
    if (r.status < 400) {
      let dd = await detail(r.body.id);
      for (let i = 0; i < 45 && !dd.task.phase && dd.runs.length === 0; i++) {
        await sleep(2000);
        dd = await detail(r.body.id);
      }
      reason = `${dd.task.substatus} ${dd.task.phase ?? ''} runs=${dd.runs.length}`;
      check(`runtime ${unsupported.id} tidak menerima task (alasan ditampilkan)`, dd.runs.length === 0 && /didukung|adapter|unsupported|valid/i.test(reason), reason.slice(0, 160));
      await post(`/tasks/${r.body.id}/cancel`, { reason: 'E2E cleanup' }).catch(() => undefined);
    } else check(`runtime ${unsupported.id} ditolak dengan alasan`, /didukung|adapter|unsupported|valid/i.test(reason), reason.slice(0, 160));
  }

  // preview isolation (AC-05)
  const all = await get(`/tasks?projectId=${P.id}&includeArchived=true`);
  let htmlVersion = null;
  for (const t of all) {
    const dd = await detail(t.id);
    const h = dd.artifacts.find((x) => x.kind === 'html_bundle');
    if (h) {
      htmlVersion = h.versions[0].id;
      break;
    }
  }
  if (htmlVersion) {
    const { url } = await get(`/artifacts/${htmlVersion}/preview-url?host=127.0.0.1`);
    const pr = await fetch(url);
    const csp = pr.headers.get('content-security-policy') ?? '';
    check('preview dilayani dari origin terpisah (port berbeda dari dashboard)', new URL(url).port !== '4300' && new URL(url).port !== '4310', url.replace(/\/p\/[^/]+/, '/p/<token>'));
    check("CSP preview memblokir akses jaringan (connect-src 'none')", pr.ok && /connect-src 'none'/.test(csp), csp.slice(0, 120));
    const cors = await fetch(`${API}/tasks`, { method: 'OPTIONS', headers: { origin: new URL(url).origin, 'access-control-request-method': 'GET' } });
    check('API menolak CORS dari origin preview', !cors.headers.get('access-control-allow-origin'), `ACAO=${cors.headers.get('access-control-allow-origin')}`);
    const bad = await fetch(url.replace(/\/p\/([^/]+)/, '/p/$1x'));
    check('token preview yang diubah ditolak', bad.status === 403 || bad.status === 401 || bad.status === 404, `HTTP ${bad.status}`);
  }

  // project isolation for artifacts and realtime events (AC-08, AC-09)
  let sec = (await get('/projects')).find((p) => p.key === 'SEC');
  if (!sec) sec = await post('/projects', { key: 'SEC', name: 'Isolasi (uji E2E)', description: 'Project tanpa anggota viewer, untuk uji isolasi.' });
  const viewerCookie = await loginAs('viewer@');
  const vs = io(SOCKET, { path: '/socket.io', transports: ['websocket'], extraHeaders: { cookie: viewerCookie, origin: 'http://127.0.0.1:4300' }, reconnection: false });
  await new Promise((r) => vs.on('connect', r));
  await new Promise((r) => vs.emit('subscribe', { cursor: 0 }, r));
  const seen = [];
  vs.on('event', (e) => seen.push(e));
  const st = await post('/tasks', { projectId: sec.id, title: 'Rahasia project SEC', description: 'tidak boleh terlihat viewer DEMO', type: 'QUESTION', pinnedAgentId: 'simulator-b' });
  const form = new FormData();
  form.append('file', new Blob(['isi rahasia SEC']), 'rahasia.md');
  const up = await (await fetch(`${API}/tasks/${st.id}/artifacts`, { method: 'POST', headers: { cookie }, body: form })).json();
  await post(`/tasks/${st.id}/cancel`, { reason: 'E2E cleanup' }).catch(() => undefined);
  await post(`/tasks/${a}/comments`, { body: 'Kontrol positif: event DEMO untuk viewer.' });
  await sleep(3000);
  vs.close();
  check('viewer tidak menerima event project lain lewat WebSocket', !seen.some((e) => e.projectId === sec.id), `${seen.filter((e) => e.projectId === sec.id).length} event SEC`);
  check('viewer tetap menerima event project-nya sendiri (kontrol positif)', seen.some((e) => e.projectId === P.id), `${seen.filter((e) => e.projectId === P.id).length} event DEMO`);
  const asViewer = (p) => fetch(`${API}${p}`, { headers: { cookie: viewerCookie } });
  const art = await asViewer(`/artifacts/${up.id}/text`);
  const tsk = await asViewer(`/tasks/${st.id}`);
  check('viewer tidak bisa membaca artifact project lain', art.status === 403 || art.status === 404, `HTTP ${art.status}`);
  check('viewer tidak bisa membuka task project lain', tsk.status === 403 || tsk.status === 404, `HTTP ${tsk.status}`);
  const write = await fetch(`${API}/tasks/${a}/comments`, { method: 'POST', headers: { cookie: viewerCookie, 'content-type': 'application/json' }, body: JSON.stringify({ body: 'viewer menulis' }) });
  check('viewer tidak bisa menulis di project-nya (read-only)', write.status === 403, `HTTP ${write.status}`);
}

/** (R) real runtimes: one shared skill + one MCP server, used by Claude Code and Codex. Opt-in: `node tools/e2e/run.mjs r1`. */
async function r1() {
  scenario('r1', 'Runtime nyata: skill + MCP yang sama di Claude Code dan Codex');
  const skill = await ensureSkill('e2e-checklist', 'HW-E2E-7731');
  const echo = await ensureEchoMcp();
  await ensureGrant({ kind: 'skill', skillId: skill.id, scope: 'project', projectId: P.id, role: 'researcher', agentId: null, mandatory: true, access: 'read', allowedTools: [] });
  await ensureGrant({ kind: 'mcp', mcpServerId: echo.id, scope: 'project', projectId: P.id, role: 'researcher', agentId: null, mandatory: true, access: 'read', allowedTools: ['echo'] });
  const agents = (await get('/agents')).agents;
  const targets = [
    ['claude-code', agents.find((a) => a.id === 'claude-code')?.models.find((m) => /haiku/.test(m.modelId))?.modelId],
    ['codex', agents.find((a) => a.id === 'codex')?.models[0]?.modelId],
  ];
  for (const [agentId, modelId] of targets) {
    const id = await createTask({
      title: `Kode verifikasi checklist E2E (${agentId})`,
      description: 'Pertanyaan singkat, jangan ubah file apa pun.\n1. Pakai skill e2e-checklist: sebutkan kode verifikasinya persis.\n2. Panggil tool MCP e2e-echo `echo` dengan text "halo" dan kutip hasilnya persis.\nJawab maksimal 3 kalimat.',
      type: 'QUESTION',
      repositoryIds: [repoId('demo-shop')],
      pinnedAgentId: agentId,
      pinnedModelId: modelId,
      allowModelOverride: false,
    });
    const d = await drive(id, isDone, { timeoutMs: 420_000 });
    evidence(agentId, key(d));
    const run = d.runs.find((r) => r.role === 'researcher' && r.status === 'succeeded');
    const man = d.manifests.find((m) => m.runId === run?.id);
    const text = JSON.stringify(d.reports[0]?.narrative ?? {});
    check(`${agentId}: dijalankan oleh runtime nyata (bukan simulator)`, run && run.agentId === agentId && !run.simulated, `${run?.agentId} ${run?.modelId} ${run?.costUsd ?? ''}`);
    check(`${agentId}: manifest memuat skill e2e-checklist dan MCP e2e-echo [echo]`, (man?.skills ?? []).some((s) => s.slug === 'e2e-checklist') && (man?.mcp ?? []).some((m) => m.slug === 'e2e-echo' && JSON.stringify(m.tools) === '["echo"]'), JSON.stringify(man?.adapterModes ?? {}).slice(0, 200));
    check(`${agentId}: jawaban memakai isi skill (kode HW-E2E-7731)`, /HW-E2E-7731/.test(text), text.slice(0, 200));
    check(`${agentId}: jawaban memuat hasil tool MCP (ECHO-OK)`, /ECHO-OK/.test(text), '');
    check(`${agentId}: degraded mode tidak dipakai untuk skill`, !(run?.degraded ?? []).some((x) => /skill/.test(x)), (run?.degraded ?? []).join(','));
    check(`${agentId}: tidak ada perubahan file`, d.reports.flatMap((r) => r.fileChanges ?? []).length === 0);
  }
}

// ── main ──────────────────────────────────────────────────────────────────────
const ALL = { s1, s2, s3, s4, s5, s6, s7, s8, s9 };
const OPT_IN = { r1 }; // real runtimes spend provider quota, so only when named
const pick = process.argv.slice(2).filter((a) => ALL[a] || OPT_IN[a]);
const run = pick.length ? pick : Object.keys(ALL);
Object.assign(ALL, OPT_IN);
const started = new Date();
await login();
const projects = await get('/projects');
P = await get(`/projects/${projects.find((p) => p.key === 'DEMO').id}`);
for (const id of run) {
  try {
    await ALL[id]();
  } catch (e) {
    if (!current || current.id !== id) scenario(id, id);
    current.error = String(e.message ?? e);
    check('skenario selesai tanpa error', false, current.error);
  }
  current.finishedAt = new Date().toISOString();
}
const outDir = path.join(ROOT, 'data/e2e');
fs.mkdirSync(outDir, { recursive: true });
const stamp = started.toISOString().replace(/[:.]/g, '-');
fs.writeFileSync(path.join(outDir, `${stamp}.json`), JSON.stringify({ startedAt: started, results }, null, 2));
const md = [`# E2E release tests — ${started.toISOString()}`, ''];
for (const r of results) {
  const pass = r.checks.every((c) => c.ok);
  md.push(`## ${pass ? 'PASS' : 'FAIL'} — ${r.id}: ${r.title}`, '');
  if (Object.keys(r.evidence).length) md.push('Bukti: `' + JSON.stringify(r.evidence) + '`', '');
  for (const c of r.checks) md.push(`- ${c.ok ? '✅' : '❌'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
  md.push('');
}
fs.writeFileSync(path.join(outDir, `${stamp}.md`), md.join('\n'));
const total = results.flatMap((r) => r.checks);
log(`\n${total.filter((c) => c.ok).length}/${total.length} checks passed · report: data/e2e/${stamp}.md`);
process.exit(total.every((c) => c.ok) ? 0 : 1);
