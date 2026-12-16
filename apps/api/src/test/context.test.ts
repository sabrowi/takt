import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTEXT_DOC_LIMIT } from '@takt/shared';
import { parseContextProposals, refreshNarrative } from '../projects/context-refresh';
import { ContextRefreshService } from '../projects/context-refresh.service';
import { contextRefreshPrompt } from '../runner/prompts';
import { registerSecret } from '../common/redact';

const current = [
  { name: 'PROJECT.md', content: '# Shop\n', version: 1 },
  { name: 'ARCHITECTURE.md', content: '', version: 3 },
  { name: 'KNOWN_ISSUES.md', content: 'Nothing known.\n', version: 2 },
];

test('context refresh: proposals only for known documents that change', () => {
  const r = parseContextProposals(
    {
      summary: 'Read 2 repos',
      docs: [
        { name: 'ARCHITECTURE.md', content: '  # Architecture\nserver → dashboard  ', note: 'from server docs', sources: ['server/docs/ai/architecture.md', ''] },
        { name: 'KNOWN_ISSUES.md', content: 'Nothing known.', note: 'same', sources: [] },
        { name: 'SECRETS.md', content: 'x', note: '', sources: [] },
        { name: 'ARCHITECTURE.md', content: 'second copy', note: '', sources: [] },
        { name: 'PROJECT.md', content: '   ', note: '', sources: [] },
      ],
    },
    current,
  );
  assert.ok(r);
  assert.equal(r.summary, 'Read 2 repos');
  assert.deepEqual(r.proposals, [{ name: 'ARCHITECTURE.md', content: '# Architecture\nserver → dashboard\n', note: 'from server docs', sources: ['server/docs/ai/architecture.md'], baseVersion: 3 }]);
  assert.deepEqual(
    r.skipped.map((s) => `${s.name}: ${s.reason}`),
    ['KNOWN_ISSUES.md: tidak berubah', 'SECRETS.md: bukan dokumen context project ini', 'ARCHITECTURE.md: diusulkan lebih dari sekali; yang pertama dipakai', 'PROJECT.md: isi kosong'],
  );
});

test('context refresh: output without a docs list is not a refresh result', () => {
  assert.equal(parseContextProposals(null, current), null);
  assert.equal(parseContextProposals({ summary: 'x', answer: 'a narrative instead' }, current), null);
  assert.deepEqual(parseContextProposals({ summary: '', docs: [] }, current)?.proposals, []);
});

test('context refresh: known credentials never reach a proposal', () => {
  registerSecret('glpat-SECRETVALUE123');
  const r = parseContextProposals({ summary: 'token glpat-SECRETVALUE123', docs: [{ name: 'PROJECT.md', content: 'Deploy with glpat-SECRETVALUE123', note: '', sources: ['a/.env glpat-SECRETVALUE123'] }] }, current);
  assert.ok(r);
  assert.doesNotMatch(JSON.stringify(r), /SECRETVALUE/);
});

test('context refresh: narrative lists proposals and flags documents over the prompt limit', () => {
  const long = 'x'.repeat(CONTEXT_DOC_LIMIT + 10);
  const r = parseContextProposals({ summary: 'done', docs: [{ name: 'PROJECT.md', content: long, note: 'overview', sources: ['a/README.md'] }] }, current)!;
  const n = refreshNarrative(r);
  assert.match(n.answer, /PROJECT\.md/);
  assert.equal(n.knownLimitations.length, 1);
  assert.deepEqual(n.references, [{ file: 'a/README.md' }]);
  assert.match(refreshNarrative({ summary: '', proposals: [], skipped: [] }).answer, /Tidak ada dokumen yang perlu diubah/);
});

test('context refresh: prompt lists every document with its version', () => {
  const p = contextRefreshPrompt({
    taskKey: 'TASK-9',
    title: 'Isi context',
    description: '',
    type: 'QUESTION',
    repoSummary: 'a (remote_git) — working directory\nb (remote_git) — read-only checkout at /w/b',
    contextDocs: [],
    answers: [],
    skillsAddendum: '',
    docs: current.map((d) => ({ name: d.name, version: d.version, empty: !d.content.trim() })),
  });
  assert.match(p, /## Repositories\n/);
  assert.match(p, /- ARCHITECTURE\.md \(v3, empty\)/);
  assert.match(p, /- PROJECT\.md \(v1\)/);
  assert.match(p, /`<repo>\/<path>`/);
});

/** In-memory stand-in for the few Prisma calls ContextRefreshService makes. */
function fakeDb() {
  const docs = new Map([['PROJECT.md', { id: 'd1', projectId: 'p1', name: 'PROJECT.md', content: '# Shop\n', version: 1 }]]);
  const proposals: any[] = [];
  const events: any[] = [];
  const audits: any[] = [];
  const db: any = {
    contextDoc: {
      findMany: async () => [...docs.values()],
      findUnique: async (q: any) => docs.get(q.where.projectId_name.name) ?? null,
      upsert: async (q: any) => {
        const d = docs.get(q.where.projectId_name.name)!;
        const next = { ...d, content: q.update.content, version: d.version + 1 };
        docs.set(d.name, next);
        return next;
      },
    },
    contextProposal: {
      create: async (q: any) => proposals.push({ id: `cp${proposals.length + 1}`, status: 'pending', ...q.data }),
      findUnique: async (q: any) => proposals.find((p) => p.id === q.where.id) ?? null,
      updateMany: async (q: any) => {
        const hit = proposals.filter((p) => (q.where.id ? p.id === q.where.id : true) && p.status === q.where.status && (q.where.name?.in ? q.where.name.in.includes(p.name) : true));
        hit.forEach((p) => Object.assign(p, q.data));
        return { count: hit.length };
      },
    },
  };
  db.$transaction = async (fn: (tx: any) => unknown) => fn(db);
  const svc = new ContextRefreshService(db, { log: async (e: any) => audits.push(e) } as any, { emit: async (e: any) => events.push(e) } as any, { requireProject: async () => 'member' } as any, null as any);
  return { svc, docs, proposals, events, audits };
}

const user = { id: 'u1', email: 'a@b.c', name: 'A', globalRole: 'user', kind: 'user' } as const;
const task = { id: 't1', projectId: 'p1' } as any;

test('context refresh: a newer proposal replaces an undecided one, accepting writes a new version', async () => {
  const { svc, docs, proposals, events } = fakeDb();
  await svc.saveFromRun(task, 'r1', { summary: '', docs: [{ name: 'PROJECT.md', content: 'first', note: '', sources: [] }] });
  await svc.saveFromRun(task, 'r2', { summary: '', docs: [{ name: 'PROJECT.md', content: 'second', note: '', sources: [] }] });
  assert.deepEqual(proposals.map((p) => p.status), ['superseded', 'pending']);
  assert.equal(events.filter((e) => e.type === 'context.proposed').length, 2);

  await svc.accept(user, 'cp2', { content: 'second, edited by a human\n' });
  assert.equal(docs.get('PROJECT.md')!.version, 2);
  assert.equal(docs.get('PROJECT.md')!.content, 'second, edited by a human\n');
  assert.equal(proposals[1].status, 'accepted');
  await assert.rejects(svc.accept(user, 'cp2', {}), /sudah diterapkan/);
});

test('context refresh: accepting over a document changed since the proposal needs force', async () => {
  const { svc, docs, proposals } = fakeDb();
  await svc.saveFromRun(task, 'r1', { summary: '', docs: [{ name: 'PROJECT.md', content: 'proposed', note: '', sources: [] }] });
  docs.set('PROJECT.md', { ...docs.get('PROJECT.md')!, content: 'human edit', version: 2 });
  await assert.rejects(svc.accept(user, 'cp1', {}), (e: any) => e.getStatus() === 409 && e.getResponse().code === 'context_changed');
  assert.equal(proposals[0].status, 'pending');
  await svc.accept(user, 'cp1', { force: true });
  assert.equal(docs.get('PROJECT.md')!.content, 'proposed\n');
  assert.equal(docs.get('PROJECT.md')!.version, 3);
});

test('context refresh: rejecting keeps the document as it is', async () => {
  const { svc, docs, proposals } = fakeDb();
  await svc.saveFromRun(task, 'r1', { summary: '', docs: [{ name: 'PROJECT.md', content: 'proposed', note: '', sources: [] }] });
  await svc.reject(user, 'cp1');
  assert.equal(proposals[0].status, 'rejected');
  assert.equal(docs.get('PROJECT.md')!.content, '# Shop\n');
  await assert.rejects(svc.reject(user, 'cp1'), /sudah ditolak/);
});
