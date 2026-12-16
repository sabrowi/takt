import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DEFAULT_POLICY, QuotaService, policyOf } from './quota.service';
import { PrismaService } from '../prisma.service';
import { AccessService } from '../auth/access.service';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';

@Controller('quota-pools')
export class QuotaController {
  constructor(private quota: QuotaService, private prisma: PrismaService, private access: AccessService, private audit: AuditService) {}

  @Get()
  list() {
    return this.quota.overview();
  }

  @Get('usage')
  async usage() {
    const since = new Date(Date.now() - 14 * 86400_000);
    const rows = await this.prisma.$queryRaw<Array<{ day: Date; agentId: string; input: bigint; output: bigint; cost: number | null; runs: bigint }>>`
      SELECT date_trunc('day', "observedAt") AS day, "agentId", SUM("inputTokens")::bigint AS input, SUM("outputTokens")::bigint AS output, SUM("costUsd") AS cost, COUNT(*)::bigint AS runs
      FROM "UsageRecord" WHERE "observedAt" >= ${since} GROUP BY 1, 2 ORDER BY 1`;
    return rows.map((r) => ({ day: r.day, agentId: r.agentId, inputTokens: Number(r.input), outputTokens: Number(r.output), costUsd: r.cost, runs: Number(r.runs) }));
  }

  @Patch(':id')
  async update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { enabled?: boolean; policy?: Record<string, unknown> }) {
    this.access.requireAdmin(u);
    const pool = await this.prisma.quotaPool.findUniqueOrThrow({ where: { id } });
    const policy = { ...policyOf(pool), ...(body.policy ?? {}) };
    // each probe spends real quota: keep the interval sane whatever the client sends
    policy.probeIntervalMin = Number.isFinite(Number(policy.probeIntervalMin)) ? Math.max(15, Math.round(Number(policy.probeIntervalMin))) : DEFAULT_POLICY.probeIntervalMin;
    policy.probeAllowed = policy.probeAllowed === true;
    if (policy.paidOverage && !policyOf(pool).paidOverage) {
      // paid overage is off by default and needs an explicit, audited human decision
      await this.audit.log({ actorType: 'user', actorId: u.id, action: 'quota.paid_overage.approved', targetType: 'quota_pool', targetId: id });
    }
    await this.prisma.quotaPool.update({ where: { id }, data: { enabled: body.enabled ?? pool.enabled, policy: policy as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ actorType: 'user', actorId: u.id, action: 'quota.policy.update', targetType: 'quota_pool', targetId: id, details: body });
    return this.quota.refreshStatus(id);
  }

  @Post(':id/reset-observation')
  async clear(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    this.access.requireAdmin(u);
    await this.prisma.quotaBucket.deleteMany({ where: { poolId: id } });
    await this.audit.log({ actorType: 'user', actorId: u.id, action: 'quota.observations.clear', targetType: 'quota_pool', targetId: id });
    return this.quota.refreshStatus(id);
  }
}
