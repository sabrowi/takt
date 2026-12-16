import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma.service';

/** Integration tests against the real Postgres used by the app (DATABASE_URL). */
const prisma = new PrismaService();
/**
 * A running worker on the same database leases queued jobs with runAfter <= now. Test jobs are due far in the
 * future so it never picks one up (it would fail them as an unknown kind while the test still holds them).
 */
const NEVER = new Date('2999-01-01T00:00:00Z');
after(async () => {
  await prisma.job.deleteMany({ where: { idempotencyKey: { startsWith: 'unit-test:' } } });
  await prisma.$disconnect();
});

test('fencing tokens are unique and strictly increasing under concurrency', async () => {
  const tokens = await Promise.all(Array.from({ length: 40 }, () => prisma.nextFencingToken()));
  const sorted = [...tokens].sort((a, b) => (a < b ? -1 : 1));
  assert.equal(new Set(tokens.map(String)).size, tokens.length);
  const next = await prisma.nextFencingToken();
  assert.ok(next > sorted[sorted.length - 1]);
});

test('job claim with FOR UPDATE SKIP LOCKED: one claimant wins, the other skips', async () => {
  const job = await prisma.job.create({ data: { kind: 'gc', status: 'queued', runAfter: NEVER, idempotencyKey: `unit-test:${Date.now()}`, payload: {} } });
  const a = new PrismaClient();
  const b = new PrismaClient();
  try {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let claimedA = 0;
    const ta = a.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Job" WHERE id = ${job.id} AND status = 'queued' FOR UPDATE SKIP LOCKED`;
      claimedA = rows.length;
      await hold; // keep the row lock while B tries
      await tx.job.update({ where: { id: job.id }, data: { status: 'running' } });
    });
    await new Promise((r) => setTimeout(r, 300));
    const rowsB = await b.$transaction((tx) => tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Job" WHERE id = ${job.id} AND status = 'queued' FOR UPDATE SKIP LOCKED`);
    release();
    await ta;
    assert.equal(claimedA, 1);
    assert.equal(rowsB.length, 0, 'second claimant must skip the locked job');
    const rowsAfter = await b.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Job" WHERE id = ${job.id} AND status = 'queued' FOR UPDATE SKIP LOCKED`;
    assert.equal(rowsAfter.length, 0, 'claimed job is no longer queued');
  } finally {
    await a.$disconnect();
    await b.$disconnect();
  }
});

test('idempotency key prevents duplicate jobs', async () => {
  const key = `unit-test:dup:${Date.now()}`;
  await prisma.job.create({ data: { kind: 'gc', status: 'queued', runAfter: NEVER, idempotencyKey: key, payload: {} } });
  await assert.rejects(prisma.job.create({ data: { kind: 'gc', status: 'queued', runAfter: NEVER, idempotencyKey: key, payload: {} } }));
});
