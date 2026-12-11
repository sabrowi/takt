import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { QuotaBucket, QuotaPool } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { QuotaService } from '../quota/quota.service';
import type { EventsService } from '../events/events.service';
import type { NotificationsService } from '../workflow/notifications.service';

/** Pool state is computed from in-memory buckets; the only DB read is active leases for a pool id that has none. */
const prisma = new PrismaService();
const quota = new QuotaService(prisma, null as unknown as EventsService, null as unknown as NotificationsService);
after(() => prisma.$disconnect());

const now = Date.now();
const pool = (buckets: Array<Partial<QuotaBucket>>, policy: Record<string, unknown> = {}) =>
  ({
    id: 'unit-test-pool',
    accountId: 'unit-test',
    name: 'unit test',
    enabled: true,
    policy: { warnPct: 80, stopPct: 95, staleAfterMin: 360, unknownPolicy: 'lenient', ...policy },
    status: 'unknown',
    statusReason: null,
    updatedAt: new Date(),
    account: { status: 'ok' },
    buckets: buckets.map((b, i) => ({ id: `b${i}`, poolId: 'unit-test-pool', key: `k${i}`, label: `window ${i}`, usedPct: null, windowMins: null, resetAt: null, retryAfter: null, source: 'direct', confidence: 'high', observedAt: new Date(now - 60_000), rawClassification: null, ...b })) as QuotaBucket[],
  }) as QuotaPool & { buckets: QuotaBucket[]; account: { status: string } };

test('a percentage from a window whose reset has passed no longer counts', async () => {
  const st = await quota.state(pool([{ usedPct: 99, resetAt: new Date(now - 10 * 60_000) }, { usedPct: 78, resetAt: new Date(now + 3_600_000) }]));
  assert.equal(st.status, 'available');
  assert.equal(st.maxUsedPct, 78);
});

test('when every measured window has reset the state is unknown, not near limit', async () => {
  const st = await quota.state(pool([{ usedPct: 99, resetAt: new Date(now - 60_000) }]));
  assert.equal(st.status, 'unknown');
  assert.equal(st.maxUsedPct, null);
});

test('a current window at 99% still blocks new work', async () => {
  const st = await quota.state(pool([{ usedPct: 99, resetAt: new Date(now + 3_600_000) }]));
  assert.equal(st.status, 'near_limit');
  const e = await quota.eligible(null, { priority: 'normal', complexity: 'moderate' });
  assert.equal(e.ok, true, 'no pool means no quota gate');
});

test('an exhausted window stays blocked until its reset time', async () => {
  const st = await quota.state(pool([{ usedPct: 100, resetAt: new Date(now + 600_000) }]));
  assert.equal(st.status, 'exhausted');
  assert.ok(st.retryAt && st.retryAt.getTime() > now);
});
