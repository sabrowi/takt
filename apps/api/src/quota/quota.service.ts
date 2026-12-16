import { Injectable, Logger } from '@nestjs/common';
import { QuotaBucket, QuotaPool } from '@prisma/client';
import type { QuotaStatus } from '@takt/shared';
import { PrismaService } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { NotificationsService } from '../workflow/notifications.service';
import type { QuotaObservation } from '../runner/adapters/types';

export interface PoolPolicy {
  warnPct: number;
  stopPct: number;
  unknownPolicy: 'strict' | 'lenient';
  staleAfterMin: number;
  /** Claude only: allow a minimal `claude -p` call (costs a little quota) to refresh usage when no run reports it. */
  probeAllowed: boolean;
  probeIntervalMin: number;
  paidOverage: boolean;
  dailyBudgetUsd: number | null;
  monthlyBudgetUsd: number | null;
  collector: 'claude_stream' | 'codex_app_server' | 'agy_usage' | 'none';
  /** agy_usage only: which `agy usage` model group this pool tracks (gemini | claude_gpt). */
  agyGroup: string | null;
}

export const DEFAULT_POLICY: PoolPolicy = {
  warnPct: 80,
  stopPct: 95,
  unknownPolicy: 'strict',
  staleAfterMin: 30,
  probeAllowed: false,
  probeIntervalMin: 60,
  paidOverage: false,
  dailyBudgetUsd: null,
  monthlyBudgetUsd: null,
  collector: 'none',
  agyGroup: null,
};

export const policyOf = (p: { policy: unknown }): PoolPolicy => ({ ...DEFAULT_POLICY, ...((p.policy as Partial<PoolPolicy>) ?? {}) });

export interface PoolState {
  status: QuotaStatus;
  reason: string;
  maxUsedPct: number | null;
  effectivePct: number | null;
  reservedPct: number;
  retryAt: Date | null;
  stale: boolean;
}

const RESERVE_BY_COMPLEXITY: Record<string, number> = { simple: 1, moderate: 3, complex: 6 };

/**
 * Quota model (PRD §9): Provider → Account → Pool → limit buckets → sessions. Several runtimes may share a
 * pool, so exhaustion of one account blocks every agent using it. Unknown/stale usage is shown as such and
 * never replaced with invented numbers. Reservations are estimates, not provider guarantees.
 */
@Injectable()
export class QuotaService {
  private log = new Logger('Quota');
  constructor(private prisma: PrismaService, private events: EventsService, private notifications: NotificationsService) {}

  reserveEstimate(complexity?: string | null) {
    return RESERVE_BY_COMPLEXITY[complexity ?? 'moderate'] ?? 3;
  }

  async state(pool: QuotaPool & { buckets: QuotaBucket[]; account?: { status: string } | null }): Promise<PoolState> {
    const policy = policyOf(pool);
    const now = Date.now();
    const activeLeases = await this.prisma.lease.findMany({ where: { quotaPoolId: pool.id, status: 'active' } });
    const reservedPct = activeLeases.reduce((s, l) => s + (l.reservedEstimate ?? 0), 0);
    const base = { reservedPct, retryAt: null as Date | null, stale: false };
    if (!pool.enabled) return { ...base, status: 'disabled', reason: 'Pool dinonaktifkan admin.', maxUsedPct: null, effectivePct: null };
    if (pool.account?.status === 'auth_required') return { ...base, status: 'auth_required', reason: 'Login/credential akun diperlukan.', maxUsedPct: null, effectivePct: null };
    if (pool.account?.status === 'offline') return { ...base, status: 'offline', reason: 'Provider tidak dapat dihubungi.', maxUsedPct: null, effectivePct: null };

    // budget caps (actual or estimated cost, tracked separately from subscription windows)
    if (policy.dailyBudgetUsd != null || policy.monthlyBudgetUsd != null) {
      const day = new Date();
      day.setHours(0, 0, 0, 0);
      const month = new Date(day.getFullYear(), day.getMonth(), 1);
      const [d, m] = await Promise.all([
        this.prisma.usageRecord.aggregate({ where: { poolId: pool.id, observedAt: { gte: day } }, _sum: { costUsd: true } }),
        this.prisma.usageRecord.aggregate({ where: { poolId: pool.id, observedAt: { gte: month } }, _sum: { costUsd: true } }),
      ]);
      if (policy.dailyBudgetUsd != null && (d._sum.costUsd ?? 0) >= policy.dailyBudgetUsd) return { ...base, status: 'budget_exceeded', reason: `Budget harian $${policy.dailyBudgetUsd} tercapai.`, maxUsedPct: null, effectivePct: null };
      if (policy.monthlyBudgetUsd != null && (m._sum.costUsd ?? 0) >= policy.monthlyBudgetUsd) return { ...base, status: 'budget_exceeded', reason: `Budget bulanan $${policy.monthlyBudgetUsd} tercapai.`, maxUsedPct: null, effectivePct: null };
    }

    const live = pool.buckets.filter((b) => b.key !== 'reactive' || (b.resetAt && b.resetAt.getTime() > now));
    const blocking = live.find((b) => (b.usedPct != null && b.usedPct >= 100) || b.rawClassification === 'rejected');
    if (blocking) {
      if (blocking.resetAt && blocking.resetAt.getTime() <= now) {
        // window passed: blocked until recovery is verified by a fresh observation
        return { ...base, status: 'unknown', reason: `Window ${blocking.label} sudah reset ${blocking.resetAt.toISOString()}, menunggu verifikasi.`, maxUsedPct: null, effectivePct: null, stale: true };
      }
      const rl = blocking.key.includes('rate') || blocking.rawClassification === 'rate_limit';
      return { ...base, status: rl ? 'rate_limited' : 'exhausted', reason: `${blocking.label} habis${blocking.resetAt ? `, reset ${blocking.resetAt.toISOString()}` : ''}.`, maxUsedPct: blocking.usedPct, effectivePct: blocking.usedPct, retryAt: blocking.resetAt ?? blocking.retryAfter };
    }
    if (!live.length) return { ...base, status: 'unknown', reason: 'Belum ada observasi usage.', maxUsedPct: null, effectivePct: null };
    const newest = Math.max(...live.map((b) => b.observedAt.getTime()));
    const stale = now - newest > policy.staleAfterMin * 60_000;
    // a percentage belongs to its window: once that window's resetAt has passed the number no longer applies
    const measuredAll = live.filter((b) => b.usedPct != null);
    const measured = measuredAll.filter((b) => !b.resetAt || b.resetAt.getTime() > now);
    if (measuredAll.length && !measured.length) {
      return { ...base, status: 'unknown', reason: `Semua window sudah reset (${measuredAll.map((b) => b.label).join(', ')}); menunggu observasi baru.`, maxUsedPct: null, effectivePct: null, stale: true };
    }
    const maxUsed = measured.length ? Math.max(...measured.map((b) => b.usedPct!)) : null;
    if (stale) return { ...base, status: 'stale', reason: `Observasi terakhir ${Math.round((now - newest) / 60000)} menit lalu.`, maxUsedPct: maxUsed, effectivePct: maxUsed, stale: true };
    if (maxUsed == null) return { ...base, status: 'unknown', reason: 'Provider tidak melaporkan persentase.', maxUsedPct: null, effectivePct: null };
    const effective = maxUsed + reservedPct;
    if (effective >= policy.warnPct) return { ...base, status: 'near_limit', reason: `Usage ${maxUsed}% (+${reservedPct}% reservasi).`, maxUsedPct: maxUsed, effectivePct: effective };
    return { ...base, status: activeLeases.length ? 'busy' : 'available', reason: `Usage ${maxUsed}%.`, maxUsedPct: maxUsed, effectivePct: effective };
  }

  /** Scheduling policy table (PRD §9). */
  async eligible(poolId: string | null, task: { priority: string; complexity: string | null }): Promise<{ ok: boolean; reason: string; status: QuotaStatus; retryAt: Date | null }> {
    if (!poolId) return { ok: true, reason: 'Tidak ada pool quota terkait.', status: 'unknown', retryAt: null };
    const pool = await this.prisma.quotaPool.findUnique({ where: { id: poolId }, include: { buckets: true, account: true } });
    if (!pool) return { ok: false, reason: 'Pool tidak ditemukan.', status: 'offline', retryAt: null };
    const policy = policyOf(pool);
    const st = await this.state(pool);
    switch (st.status) {
      case 'available':
      case 'busy':
        return { ok: true, reason: st.reason, status: st.status, retryAt: null };
      case 'near_limit': {
        if ((st.effectivePct ?? 0) + this.reserveEstimate(task.complexity) >= policy.stopPct) return { ok: false, reason: `Stop new tasks ≥${policy.stopPct}%: ${st.reason}`, status: st.status, retryAt: null };
        const small = task.complexity === 'simple' || ['high', 'urgent'].includes(task.priority);
        return small ? { ok: true, reason: `Near limit, task kecil/prioritas diizinkan. ${st.reason}`, status: st.status, retryAt: null } : { ok: false, reason: `Near limit: hanya task kecil/prioritas tinggi. ${st.reason}`, status: st.status, retryAt: null };
      }
      case 'unknown':
      case 'stale':
        return policy.unknownPolicy === 'lenient' ? { ok: true, reason: `Usage ${st.status}; policy lenient.`, status: st.status, retryAt: null } : { ok: false, reason: `Usage ${st.status}; policy strict tidak assign otomatis.`, status: st.status, retryAt: null };
      default:
        return { ok: false, reason: st.reason, status: st.status, retryAt: st.retryAt };
    }
  }

  async observe(poolId: string | null, obs: QuotaObservation[], ctx: { agentId?: string; runId?: string; taskId?: string; projectId?: string | null; via?: 'run' | 'probe' } = {}) {
    if (!poolId || !obs.length) return;
    const now = new Date();
    for (const o of obs) {
      await this.prisma.quotaBucket.upsert({
        where: { poolId_key: { poolId, key: o.key } },
        update: { label: o.label, usedPct: o.usedPct, resetAt: o.resetAt, windowMins: o.windowMins ?? undefined, source: o.source, confidence: o.confidence, observedAt: now, rawClassification: o.status === 'rejected' ? 'rejected' : (o.raw ?? null) },
        create: { poolId, key: o.key, label: o.label, usedPct: o.usedPct, resetAt: o.resetAt, windowMins: o.windowMins ?? null, source: o.source, confidence: o.confidence, observedAt: now, rawClassification: o.status === 'rejected' ? 'rejected' : (o.raw ?? null) },
      });
    }
    await this.events.emit({ type: 'quota.observed', projectId: null, taskId: null, runId: ctx.runId, payload: { poolId, agentId: ctx.agentId, via: ctx.via ?? 'run', observations: obs.map((o) => ({ key: o.key, usedPct: o.usedPct, resetAt: o.resetAt, source: o.source })) } });
    await this.refreshStatus(poolId);
  }

  async refreshStatus(poolId: string) {
    const pool = await this.prisma.quotaPool.findUnique({ where: { id: poolId }, include: { buckets: true, account: true } });
    if (!pool) return null;
    const st = await this.state(pool);
    if (st.status !== pool.status || st.reason !== pool.statusReason) {
      await this.prisma.quotaPool.update({ where: { id: poolId }, data: { status: st.status, statusReason: st.reason } });
      await this.events.emit({ type: st.status === 'exhausted' ? 'quota.exhausted' : 'quota.status', payload: { poolId, name: pool.name, status: st.status, reason: st.reason, retryAt: st.retryAt } });
      if (['exhausted', 'rate_limited', 'budget_exceeded', 'auth_required'].includes(st.status)) {
        await this.notifications.notifyAdmins({ kind: 'quota', title: `Quota ${pool.name}: ${st.status}`, body: st.reason, dedupeKey: `quota:${poolId}:${st.status}:${st.retryAt?.toISOString() ?? ''}` });
      }
    }
    return st;
  }

  async recordUsage(input: { poolId: string | null; agentId: string; runId?: string; taskId?: string; usage: { inputTokens: number; outputTokens: number; cachedTokens: number } | null; costUsd: number | null; costKind: string; source: 'direct' | 'estimated' }) {
    if (!input.usage && input.costUsd == null) return;
    await this.prisma.usageRecord.create({
      data: {
        poolId: input.poolId,
        agentId: input.agentId,
        runId: input.runId,
        taskId: input.taskId,
        inputTokens: input.usage?.inputTokens ?? 0,
        outputTokens: input.usage?.outputTokens ?? 0,
        cachedTokens: input.usage?.cachedTokens ?? 0,
        costUsd: input.costUsd,
        costKind: input.costKind,
        source: input.source,
      },
    });
  }

  async markAccount(accountId: string, status: 'ok' | 'auth_required' | 'offline' | 'unknown') {
    const acc = await this.prisma.providerAccount.update({ where: { id: accountId }, data: { status } });
    const pools = await this.prisma.quotaPool.findMany({ where: { accountId: acc.id } });
    for (const p of pools) await this.refreshStatus(p.id);
  }

  async overview() {
    const pools = await this.prisma.quotaPool.findMany({ include: { buckets: true, account: true }, orderBy: { name: 'asc' } });
    const agents = await this.prisma.agent.findMany({ select: { id: true, name: true, quotaPoolId: true, runtime: true } });
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    const out = [];
    for (const p of pools) {
      const st = await this.state(p);
      const usageToday = await this.prisma.usageRecord.aggregate({ where: { poolId: p.id, observedAt: { gte: day } }, _sum: { inputTokens: true, outputTokens: true, cachedTokens: true, costUsd: true }, _count: true });
      out.push({
        id: p.id,
        name: p.name,
        enabled: p.enabled,
        account: { id: p.account.id, name: p.account.name, provider: p.account.provider, authKind: p.account.authKind, planType: p.account.planType, status: p.account.status },
        policy: policyOf(p),
        state: st,
        buckets: p.buckets,
        agents: agents.filter((a) => a.quotaPoolId === p.id),
        usageToday: { runs: usageToday._count, inputTokens: usageToday._sum.inputTokens ?? 0, outputTokens: usageToday._sum.outputTokens ?? 0, cachedTokens: usageToday._sum.cachedTokens ?? 0, costUsd: usageToday._sum.costUsd },
      });
    }
    return out;
  }
}
