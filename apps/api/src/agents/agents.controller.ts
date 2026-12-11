import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AgentsService } from './agents.service';
import { PrismaService } from '../prisma.service';
import { AccessService } from '../auth/access.service';
import { AuditService } from '../audit/audit.service';
import { HermesService } from '../hermes/hermes.service';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';

@Controller()
export class AgentsController {
  constructor(private agents: AgentsService, private prisma: PrismaService, private access: AccessService, private audit: AuditService, private hermes: HermesService) {}

  @Get('agents')
  async list() {
    const agents = await this.prisma.agent.findMany({ include: { models: { orderBy: { tier: 'desc' } } }, orderBy: { name: 'asc' } });
    const roleConfigs = await this.prisma.roleConfig.findMany();
    const running = await this.prisma.taskRun.groupBy({ by: ['agentId'], where: { status: { in: ['leased', 'running'] } }, _count: true });
    return {
      agents: agents.map((a) => ({ ...a, unsupportedReason: this.agents.unsupportedReason(a), activeRuns: running.find((r) => r.agentId === a.id)?._count ?? 0 })),
      roleConfigs,
    };
  }

  @Post('agents/discover')
  async discover(@CurrentUser() u: AuthUser) {
    this.access.requireAdmin(u);
    await this.agents.discoverAll();
    return this.list();
  }

  @Patch('agents/:id')
  async update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { enabled?: boolean; maxConcurrency?: number; quotaPoolId?: string | null; roles?: string[] }) {
    this.access.requireAdmin(u);
    const a = await this.prisma.agent.update({ where: { id }, data: { enabled: b.enabled, maxConcurrency: b.maxConcurrency, quotaPoolId: b.quotaPoolId, roles: b.roles } });
    await this.audit.log({ actorType: 'user', actorId: u.id, action: 'agent.update', targetType: 'agent', targetId: id, details: b });
    return a;
  }

  @Post('agents/:id/models')
  async addModel(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { modelId: string; label?: string; tier?: number }) {
    this.access.requireAdmin(u);
    const m = await this.prisma.model.upsert({ where: { agentId_modelId: { agentId: id, modelId: b.modelId } }, update: { label: b.label ?? b.modelId, tier: b.tier ?? 2 }, create: { agentId: id, modelId: b.modelId, label: b.label ?? b.modelId, tier: b.tier ?? 2 } });
    await this.audit.log({ actorType: 'user', actorId: u.id, action: 'model.add', targetType: 'model', targetId: `${id}/${b.modelId}` });
    return m;
  }

  @Post('agents/:id/models/:modelId/verify')
  verify(@CurrentUser() u: AuthUser, @Param('id') id: string, @Param('modelId') modelId: string) {
    this.access.requireAdmin(u);
    return this.agents.verifyModel(id, decodeURIComponent(modelId), u.id);
  }

  @Get('hermes/status')
  hermesStatus() {
    return this.hermes.status();
  }
}
