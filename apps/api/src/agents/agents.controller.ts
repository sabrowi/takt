import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { AgentsService } from './agents.service';
import { PrismaService } from '../prisma.service';
import { AccessService } from '../auth/access.service';
import { AuditService } from '../audit/audit.service';
import { HermesService } from '../hermes/hermes.service';
import { CliToolsService } from './cli-tools.service';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';

@Controller()
export class AgentsController {
  constructor(private agents: AgentsService, private prisma: PrismaService, private access: AccessService, private audit: AuditService, private hermes: HermesService, private cli: CliToolsService) {}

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

  /** What the runtime's CLI offers, for picking; nothing is saved here. */
  @Get('agents/:id/models/available')
  available(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('refresh') refresh?: string) {
    this.access.requireAdmin(u);
    return this.agents.availableModels(id, refresh === '1');
  }

  /** Verifies with a real call first; a model that fails is rejected (422) and not saved. */
  @Post('agents/:id/models')
  addModel(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { modelId?: unknown; label?: unknown; tier?: unknown }) {
    this.access.requireAdmin(u);
    return this.agents.addModel(id, b ?? {}, u.id);
  }

  @Post('agents/:id/models/:modelId/verify')
  verify(@CurrentUser() u: AuthUser, @Param('id') id: string, @Param('modelId') modelId: string) {
    this.access.requireAdmin(u);
    return this.agents.verifyModel(id, decodeURIComponent(modelId), u.id);
  }

  @Delete('agents/:id/models/:modelId')
  removeModel(@CurrentUser() u: AuthUser, @Param('id') id: string, @Param('modelId') modelId: string) {
    this.access.requireAdmin(u);
    return this.agents.removeModel(id, decodeURIComponent(modelId), u.id);
  }

  @Get('hermes/status')
  hermesStatus() {
    return this.hermes.status();
  }

  /** Installed and latest version of each agent CLI; refresh=1 re-checks the latest now (admin). */
  @Get('agent-cli')
  cliStatus(@CurrentUser() u: AuthUser, @Query('refresh') refresh?: string) {
    if (refresh === '1') this.access.requireAdmin(u);
    return this.cli.status(refresh === '1');
  }

  @Get('agent-cli/:runtime/operation')
  cliOperation(@CurrentUser() u: AuthUser, @Param('runtime') runtime: string) {
    this.access.requireAdmin(u);
    return { operation: this.cli.operation(runtime) };
  }

  /** Starts install (missing CLI) or update; 409 with code confirm_major when the target leaves the validated major. */
  @Post('agent-cli/:runtime/:action')
  cliStart(@CurrentUser() u: AuthUser, @Param('runtime') runtime: string, @Param('action') action: string, @Body() b: { version?: unknown; confirmMajor?: unknown }) {
    this.access.requireAdmin(u);
    if (action !== 'install' && action !== 'update') throw new BadRequestException('Aksi harus install atau update.');
    return this.cli.start(runtime, action, b ?? {}, u.id);
  }
}
