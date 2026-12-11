import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { ROLES, DESIGN_MODES } from '@hw/shared';
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { AccessService } from '../auth/access.service';
import type { AuthUser } from '../auth/auth.types';
import { parse } from '../common/validation';
import { validateWorkerPath, PathPolicyError } from '../common/paths';
import { git, isGitRepo } from '../common/git';
import { config } from '../config';
import { DEFAULT_PROJECT_SETTINGS, projectSettings } from '../workflow/workflow.service';

export const CONTEXT_DOCS = ['PROJECT.md', 'ARCHITECTURE.md', 'CODING_STANDARDS.md', 'BUSINESS_LOGIC.md', 'DATABASE_SCHEMA.md', 'API_DOCUMENTATION.md', 'DECISIONS.md', 'KNOWN_ISSUES.md', 'DESIGN_TOKENS.md'];

const ProjectDto = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/, 'Key 2-10 huruf kapital/angka, diawali huruf'),
  name: z.string().min(2).max(100),
  description: z.string().max(5000).default(''),
  rootFolder: z.string().optional(),
});

const SettingsDto = z.object({
  autoStart: z.boolean().optional(),
  planApprovalMode: z.enum(['manual', 'auto']).optional(),
  designMode: z.enum(DESIGN_MODES).optional(),
  questionReview: z.enum(['skip', 'required']).optional(),
  requireTests: z.boolean().optional(),
  maxRevisions: z.number().int().min(1).max(10).optional(),
  maxConcurrency: z.number().int().min(1).max(20).optional(),
  perTaskBudgetUsd: z.number().min(0).nullable().optional(),
  notifyOn: z.array(z.string()).optional(),
});

const RepoDto = z.object({
  name: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/),
  kind: z.enum(['remote_git', 'local_git', 'local_dir']),
  remoteUrl: z.string().optional(),
  localPath: z.string().optional(),
  baseBranch: z.string().default('main'),
  targetBranch: z.string().default('main'),
  credentialRefId: z.string().uuid().optional().nullable(),
  stack: z.array(z.string()).default([]),
  commands: z.object({ install: z.string().optional(), build: z.string().optional(), test: z.string().optional(), lint: z.string().optional() }).default({}),
  protectedPaths: z.array(z.string()).default([]),
  allowedCommands: z.array(z.string()).default([]),
  branchPattern: z.string().default('agent/{key}-{slug}'),
  mrTemplate: z.string().optional().nullable(),
  resourceLimits: z.object({ cpuPercent: z.number().optional(), memoryMb: z.number().optional(), timeoutMin: z.number().optional() }).default({}),
  gitlab: z.object({ baseUrl: z.string().optional(), projectPath: z.string().optional() }).default({}),
  workerBinding: z.string().default('any'),
});

@Injectable()
export class ProjectsService {
  constructor(private prisma: PrismaService, private audit: AuditService, private access: AccessService) {}

  async list(user: AuthUser) {
    const ids = await this.access.projectIds(user);
    const projects = await this.prisma.project.findMany({
      where: { archivedAt: null, ...(ids === 'all' ? {} : { id: { in: ids } }) },
      include: { _count: { select: { repositories: true, tasks: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const counts = await this.prisma.task.groupBy({ by: ['projectId', 'column'], where: { projectId: { in: projects.map((p) => p.id) }, archivedAt: null, canceledAt: null }, _count: true });
    return projects.map((p) => ({ ...p, settings: projectSettings(p.settings), columns: Object.fromEntries(counts.filter((c) => c.projectId === p.id).map((c) => [c.column, c._count])) }));
  }

  async get(user: AuthUser, id: string) {
    const role = await this.access.requireProject(user, id);
    const p = await this.prisma.project.findUnique({ where: { id }, include: { repositories: { where: { archivedAt: null } }, memberships: { include: { user: { select: { id: true, name: true, email: true } } } } } });
    if (!p) throw new NotFoundException();
    const roleConfigs = await this.prisma.roleConfig.findMany({ where: { scopeKey: { in: ['global', `project:${id}`] } } });
    return { ...p, settings: projectSettings(p.settings), myRole: role, roleConfigs };
  }

  async create(user: AuthUser, body: unknown) {
    this.access.requireAdmin(user);
    const dto = parse(ProjectDto, body);
    let rootFolder: string | undefined;
    if (dto.rootFolder) rootFolder = this.validatePath(dto.rootFolder, false);
    const p = await this.prisma.project.create({
      data: {
        key: dto.key,
        name: dto.name,
        description: dto.description,
        rootFolder,
        settings: DEFAULT_PROJECT_SETTINGS as unknown as Prisma.InputJsonValue,
        memberships: { create: [{ userId: user.id, role: 'owner' }] },
        contextDocs: { create: CONTEXT_DOCS.map((name) => ({ name, content: name === 'PROJECT.md' ? `# ${dto.name}\n\n${dto.description}\n` : '' })) },
      },
    });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'project.create', targetType: 'project', targetId: p.id, projectId: p.id, details: { key: p.key } });
    return p;
  }

  async update(user: AuthUser, id: string, body: unknown) {
    await this.access.requireProject(user, id, 'owner');
    const dto = parse(ProjectDto.partial().omit({ key: true }), body);
    const data: Prisma.ProjectUpdateInput = { ...dto };
    if (dto.rootFolder) data.rootFolder = this.validatePath(dto.rootFolder, false);
    const p = await this.prisma.project.update({ where: { id }, data });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'project.update', targetType: 'project', targetId: id, projectId: id, details: dto });
    return p;
  }

  async updateSettings(user: AuthUser, id: string, body: unknown) {
    await this.access.requireProject(user, id, 'owner');
    const dto = parse(SettingsDto, body);
    const p = await this.prisma.project.findUniqueOrThrow({ where: { id } });
    const merged = { ...projectSettings(p.settings), ...dto };
    await this.prisma.project.update({ where: { id }, data: { settings: merged as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'project.settings', targetType: 'project', targetId: id, projectId: id, details: dto });
    return merged;
  }

  async setRoleConfig(user: AuthUser, projectId: string | null, role: string, fallback: Array<{ agentId: string; modelId?: string | null }>) {
    if (projectId) await this.access.requireProject(user, projectId, 'owner');
    else this.access.requireAdmin(user);
    if (!(ROLES as readonly string[]).includes(role)) throw new BadRequestException('Role tidak dikenal.');
    for (const f of fallback) {
      const agent = await this.prisma.agent.findUnique({ where: { id: f.agentId }, include: { models: true } });
      if (!agent) throw new BadRequestException(`Agent ${f.agentId} tidak terdaftar.`);
      if (f.modelId && !agent.models.some((m) => m.modelId === f.modelId)) throw new BadRequestException(`Model ${f.modelId} tidak tersedia untuk ${agent.name}.`);
    }
    const scopeKey = projectId ? `project:${projectId}` : 'global';
    const rc = await this.prisma.roleConfig.upsert({
      where: { scopeKey_role: { scopeKey, role } },
      update: { fallback: fallback as unknown as Prisma.InputJsonValue },
      create: { scopeKey, projectId, role, fallback: fallback as unknown as Prisma.InputJsonValue },
    });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'role_config.update', targetType: 'role_config', targetId: rc.id, projectId, details: { role, fallback } });
    return rc;
  }

  async addMember(user: AuthUser, projectId: string, email: string, role: string) {
    await this.access.requireProject(user, projectId, 'owner');
    if (!['owner', 'member', 'viewer'].includes(role)) throw new BadRequestException('Role tidak valid.');
    const target = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (!target) throw new NotFoundException('User tidak ditemukan.');
    const m = await this.prisma.membership.upsert({ where: { userId_projectId: { userId: target.id, projectId } }, update: { role }, create: { userId: target.id, projectId, role } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'membership.set', targetType: 'user', targetId: target.id, projectId, details: { role } });
    return m;
  }

  async removeMember(user: AuthUser, projectId: string, userId: string) {
    await this.access.requireProject(user, projectId, 'owner');
    await this.prisma.membership.deleteMany({ where: { projectId, userId } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'membership.remove', targetType: 'user', targetId: userId, projectId });
    return { ok: true };
  }

  // ───────── repositories ─────────

  validatePath(p: string, mustExist = true) {
    try {
      return validateWorkerPath(p, { mustExist });
    } catch (e) {
      if (e instanceof PathPolicyError) throw new BadRequestException({ code: e.code, message: e.message });
      throw e;
    }
  }

  async addRepository(user: AuthUser, projectId: string, body: unknown) {
    await this.access.requireProject(user, projectId, 'owner');
    const dto = parse(RepoDto, body);
    let localPath: string;
    if (dto.kind === 'remote_git') {
      if (!dto.remoteUrl) throw new BadRequestException('Remote URL wajib untuk remote Git.');
      if (/^(file:\/\/|\/)/.test(dto.remoteUrl)) {
        const p = dto.remoteUrl.replace(/^file:\/\//, '');
        this.validatePath(p, true);
      } else if (!/^(https?:\/\/|ssh:\/\/|git@)/.test(dto.remoteUrl)) {
        throw new BadRequestException('Remote URL harus http(s), ssh, git@ atau path lokal di allowed roots.');
      }
      const probe = await git(config.dataDir, ['ls-remote', '--heads', dto.remoteUrl], { allowFail: true, timeoutMs: 30_000 });
      if (probe.code !== 0) throw new BadRequestException(`Remote tidak dapat diakses: ${probe.stderr.trim().slice(0, 300)}`);
      localPath = path.join(config.dirs.repos, `${projectId.slice(0, 8)}-${dto.name}`);
    } else {
      if (!dto.localPath) throw new BadRequestException('Path lokal wajib.');
      localPath = this.validatePath(dto.localPath, true);
      if (!fs.statSync(localPath).isDirectory()) throw new BadRequestException('Path harus berupa direktori.');
      const isGit = await isGitRepo(localPath);
      if (dto.kind === 'local_git' && !isGit) throw new BadRequestException('Direktori bukan repository Git.');
    }
    const repo = await this.prisma.repository.create({
      data: {
        projectId,
        name: dto.name,
        kind: dto.kind,
        remoteUrl: dto.remoteUrl,
        localPath,
        baseBranch: dto.baseBranch,
        targetBranch: dto.targetBranch,
        credentialRefId: dto.credentialRefId ?? null,
        stack: dto.stack,
        commands: dto.commands,
        protectedPaths: dto.protectedPaths,
        allowedCommands: dto.allowedCommands,
        branchPattern: dto.branchPattern,
        mrTemplate: dto.mrTemplate ?? null,
        resourceLimits: dto.resourceLimits,
        gitlab: dto.gitlab,
        workerBinding: dto.workerBinding,
      },
    });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'repository.add', targetType: 'repository', targetId: repo.id, projectId, details: { name: repo.name, kind: repo.kind } });
    return repo;
  }

  async updateRepository(user: AuthUser, repoId: string, body: unknown) {
    const repo = await this.prisma.repository.findUniqueOrThrow({ where: { id: repoId } });
    await this.access.requireProject(user, repo.projectId, 'owner');
    const dto = parse(RepoDto.partial().omit({ kind: true, localPath: true, remoteUrl: true, name: true }), body);
    const updated = await this.prisma.repository.update({ where: { id: repoId }, data: dto as Prisma.RepositoryUpdateInput });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'repository.update', targetType: 'repository', targetId: repoId, projectId: repo.projectId, details: dto });
    return updated;
  }

  async archiveRepository(user: AuthUser, repoId: string) {
    const repo = await this.prisma.repository.findUniqueOrThrow({ where: { id: repoId } });
    await this.access.requireProject(user, repo.projectId, 'owner');
    await this.prisma.repository.update({ where: { id: repoId }, data: { archivedAt: new Date() } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'repository.archive', targetType: 'repository', targetId: repoId, projectId: repo.projectId });
    return { ok: true };
  }

  // ───────── context docs ─────────

  async contextDocs(user: AuthUser, projectId: string) {
    await this.access.requireProject(user, projectId);
    return this.prisma.contextDoc.findMany({ where: { projectId }, orderBy: { name: 'asc' } });
  }

  async saveContextDoc(user: AuthUser, projectId: string, name: string, content: string) {
    await this.access.requireProject(user, projectId, 'member');
    if (!/^[A-Z0-9_]+\.md$/.test(name)) throw new BadRequestException('Nama dokumen harus UPPER_CASE.md');
    const doc = await this.prisma.contextDoc.upsert({
      where: { projectId_name: { projectId, name } },
      update: { content, version: { increment: 1 }, updatedById: user.id },
      create: { projectId, name, content, updatedById: user.id },
    });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'context.update', targetType: 'context_doc', targetId: doc.id, projectId, details: { name, version: doc.version } });
    return doc;
  }

  /** Directory picker that runs on the worker filesystem, restricted to allowed roots. */
  browse(p?: string) {
    if (!p) return { path: null, roots: config.allowedRoots.filter((r) => fs.existsSync(r)), entries: [] };
    const real = this.validatePath(p, true);
    const entries = fs
      .readdirSync(real, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .slice(0, 300)
      .map((e) => ({ name: e.name, path: path.join(real, e.name), isGit: fs.existsSync(path.join(real, e.name, '.git')) }));
    return { path: real, roots: config.allowedRoots, entries, isGit: fs.existsSync(path.join(real, '.git')) };
  }
}
