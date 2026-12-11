import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { z } from 'zod';
import { SkillsService } from './skills.service';
import { McpService } from './mcp.service';
import { PrismaService } from '../prisma.service';
import { AccessService } from '../auth/access.service';
import { AuditService } from '../audit/audit.service';
import { EventsService } from '../events/events.service';
import { CurrentUser } from '../auth/decorators';
import { parse } from '../common/validation';
import type { AuthUser } from '../auth/auth.types';

const GrantDto = z.object({
  kind: z.enum(['skill', 'mcp']),
  skillId: z.string().uuid().optional(),
  mcpServerId: z.string().uuid().optional(),
  scope: z.enum(['global', 'project', 'repository', 'task']),
  projectId: z.string().uuid().optional(),
  repositoryId: z.string().uuid().optional(),
  taskId: z.string().uuid().optional(),
  role: z.string().optional().nullable(),
  agentId: z.string().optional().nullable(),
  allowedTools: z.array(z.string()).default([]),
  access: z.enum(['read', 'write']).default('read'),
  approvalPolicy: z.enum(['none', 'dry_run', 'human']).default('none'),
  mandatory: z.boolean().default(false),
});

@Controller()
export class RegistryController {
  constructor(private skills: SkillsService, private mcp: McpService, private prisma: PrismaService, private access: AccessService, private audit: AuditService, private events: EventsService) {}

  // ───── skills ─────
  @Get('skills')
  listSkills() {
    return this.skills.list();
  }
  @Post('skills/import/local')
  importLocal(@CurrentUser() u: AuthUser, @Body() b: { path: string }) {
    this.access.requireAdmin(u);
    return this.skills.importLocal(u, b?.path);
  }
  @Post('skills/import/git')
  importGit(@CurrentUser() u: AuthUser, @Body() b: { url: string; subdir?: string }) {
    this.access.requireAdmin(u);
    return this.skills.importGit(u, b?.url, b?.subdir);
  }
  @Post('skills/import/upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024 } }))
  importUpload(@CurrentUser() u: AuthUser, @UploadedFile() file: Express.Multer.File) {
    this.access.requireAdmin(u);
    if (!file) throw new BadRequestException('File zip wajib.');
    return this.skills.importUpload(u, file.buffer, file.originalname);
  }
  @Post('skills/versions/:id/decision')
  decideSkill(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { decision: 'approved' | 'rejected' }) {
    this.access.requireAdmin(u);
    return this.skills.approve(u, id, b.decision);
  }
  @Post('skills/:id/activate')
  activate(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { versionId: string; pin?: boolean }) {
    this.access.requireAdmin(u);
    return this.skills.setActive(u, id, b.versionId, !!b.pin);
  }
  @Post('skills/:id/status')
  skillStatus(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { status: 'active' | 'disabled' | 'revoked'; emergency?: boolean }) {
    this.access.requireAdmin(u);
    return this.skills.setStatus(u, id, b.status, !!b.emergency);
  }
  @Patch('skills/:id')
  skillMeta(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { compatibleAgents?: string[]; trust?: string; owner?: string }) {
    this.access.requireAdmin(u);
    return this.skills.updateMeta(u, id, b);
  }

  // ───── MCP ─────
  @Get('mcp-servers')
  listMcp() {
    return this.mcp.list();
  }
  @Post('mcp-servers')
  createMcp(@CurrentUser() u: AuthUser, @Body() b: unknown) {
    this.access.requireAdmin(u);
    return this.mcp.create(u, b);
  }
  @Post('mcp-servers/:id/versions')
  addMcpVersion(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    this.access.requireAdmin(u);
    return this.mcp.addVersion(u, id, b);
  }
  @Post('mcp-servers/versions/:id/decision')
  decideMcp(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { decision: 'approved' | 'rejected' }) {
    this.access.requireAdmin(u);
    return this.mcp.approve(u, id, b.decision);
  }
  @Post('mcp-servers/:id/status')
  mcpStatus(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { status: 'active' | 'disabled' | 'revoked'; emergency?: boolean }) {
    this.access.requireAdmin(u);
    return this.mcp.setStatus(u, id, b.status, !!b.emergency);
  }
  @Post('mcp-servers/:id/test')
  testMcp(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { versionId?: string }) {
    this.access.requireAdmin(u);
    return this.mcp.testConnection(id, b?.versionId);
  }

  // ───── grants ─────
  @Get('capability-grants')
  grants() {
    return this.prisma.capabilityGrant.findMany({ where: { revokedAt: null }, orderBy: { createdAt: 'desc' } });
  }
  @Post('capability-grants')
  async createGrant(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const dto = parse(GrantDto, body);
    if (dto.scope === 'global') this.access.requireAdmin(u);
    else if (dto.projectId) await this.access.requireProject(u, dto.projectId, 'owner');
    else this.access.requireAdmin(u);
    if (dto.kind === 'skill' && !dto.skillId) throw new BadRequestException('skillId wajib.');
    if (dto.kind === 'mcp' && !dto.mcpServerId) throw new BadRequestException('mcpServerId wajib.');
    if (dto.scope === 'project' && !dto.projectId) throw new BadRequestException('projectId wajib untuk scope project.');
    if (dto.scope === 'repository' && !dto.repositoryId) throw new BadRequestException('repositoryId wajib.');
    if (dto.scope === 'task' && !dto.taskId) throw new BadRequestException('taskId wajib.');
    const g = await this.prisma.capabilityGrant.create({ data: { ...dto, role: dto.role ?? null, agentId: dto.agentId ?? null, createdById: u.id } });
    await this.audit.log({ actorType: 'user', actorId: u.id, action: 'grant.create', targetType: 'grant', targetId: g.id, projectId: dto.projectId, details: dto });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'grant', action: 'created', grantId: g.id } });
    return g;
  }
  @Delete('capability-grants/:id')
  async revokeGrant(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const g = await this.prisma.capabilityGrant.findUniqueOrThrow({ where: { id } });
    if (g.projectId) await this.access.requireProject(u, g.projectId, 'owner');
    else this.access.requireAdmin(u);
    await this.prisma.capabilityGrant.update({ where: { id }, data: { revokedAt: new Date() } });
    await this.audit.log({ actorType: 'user', actorId: u.id, action: 'grant.revoke', targetType: 'grant', targetId: id, projectId: g.projectId });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'grant', action: 'revoked', grantId: id } });
    return { ok: true };
  }
  @Get('session-manifests/:runId')
  manifest(@Param('runId') runId: string) {
    return this.prisma.sessionManifest.findUnique({ where: { runId } });
  }
}
