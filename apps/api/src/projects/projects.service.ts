import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { ROLES, DESIGN_MODES, forgeDefaults, ForgeKind } from '@takt/shared';
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { AccessService } from '../auth/access.service';
import type { AuthUser } from '../auth/auth.types';
import { parse } from '../common/validation';
import { deniedReason, validateWorkerPath, PathPolicyError } from '../common/paths';
import { git, isGitRepo } from '../common/git';
import { config } from '../config';
import { DEFAULT_PROJECT_SETTINGS, projectSettings } from '../workflow/workflow.service';
import { CredentialsService } from '../credentials/credentials.service';
import { credentialEnvForGit, GIT_TOKEN_KINDS, gitUsernameFor } from '../credentials/git-credentials';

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
  gitlab: z.object({ baseUrl: z.string().url().optional(), projectPath: z.string().max(300).optional() }).default({}),
  github: z.object({ apiUrl: z.string().url().optional(), owner: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).optional(), repo: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).optional() }).default({}),
  /** auto: detect GitLab/GitHub from the remote URL (or the local repo's origin); none: keep branches on the server. */
  forge: z.enum(['auto', 'gitlab', 'github', 'none']).default('auto'),
  workerBinding: z.string().default('any'),
});

const clean = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')) as Partial<T>;

@Injectable()
export class ProjectsService {
  constructor(private prisma: PrismaService, private audit: AuditService, private access: AccessService, private credentials: CredentialsService) {}

  async list(user: AuthUser) {
    const ids = await this.access.projectIds(user);
    const projects = await this.prisma.project.findMany({
      where: { archivedAt: null, ...(ids === 'all' ? {} : { id: { in: ids } }) },
      include: { _count: { select: { repositories: true, tasks: true } }, repositories: { select: { id: true, name: true, kind: true, localPath: true, baseBranch: true }, orderBy: { name: 'asc' } } },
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

  validatePath(p: string, mustExist = true, purpose: 'browse' | 'workspace' = 'workspace') {
    try {
      return validateWorkerPath(p, { mustExist, purpose });
    } catch (e) {
      if (e instanceof PathPolicyError) throw new BadRequestException({ code: e.code, message: e.message });
      throw e;
    }
  }

  /**
   * The credential a repository may use: it must exist, not be revoked, belong to this project or be global, and
   * be a token kind git can send. Returns git env for it (or nothing without a credential).
   */
  private async repoCredentialEnv(projectId: string, credentialRefId: string | null | undefined): Promise<Record<string, string>> {
    if (!credentialRefId) return {};
    let c: Awaited<ReturnType<CredentialsService['revealRef']>>;
    try {
      c = await this.credentials.revealRef(credentialRefId);
    } catch {
      throw new BadRequestException('Credential tidak ditemukan atau sudah dicabut.');
    }
    if (c.scope === 'project' && c.projectId !== projectId) throw new BadRequestException('Credential ini milik project lain.');
    if (c.kind === 'ssh_key') throw new BadRequestException('Credential ssh_key belum didukung untuk Git; pakai URL https dengan token, atau kunci SSH milik user server.');
    if (!GIT_TOKEN_KINDS.includes(c.kind)) throw new BadRequestException(`Credential jenis ${c.kind} bukan token Git.`);
    return credentialEnvForGit(c.value, config.dirs.sessions, gitUsernameFor(c.kind));
  }

  /** Remote of an existing local repository (origin), used to detect its GitLab/GitHub project. */
  private async originUrl(localPath: string): Promise<string | null> {
    const r = await git(localPath, ['remote', 'get-url', 'origin'], { allowFail: true, timeoutMs: 10_000 });
    // an origin may carry a token (https://user:token@host/...): never store or show that part
    return r.code === 0 ? r.stdout.trim().replace(/^(https?:\/\/)[^/@]*@/i, '$1') || null : null;
  }

  /** GitLab/GitHub settings to store: explicit fields win, then what the remote URL says; only one platform is kept. */
  private resolveForge(dto: { forge: 'auto' | ForgeKind | 'none'; gitlab: { baseUrl?: string; projectPath?: string }; github: { apiUrl?: string; owner?: string; repo?: string } }, remote: string | null) {
    if (dto.forge === 'none') return { gitlab: {}, github: {} };
    const gitlab = clean(dto.gitlab);
    const github = clean(dto.github);
    const explicit: ForgeKind | null = dto.forge !== 'auto' ? dto.forge : github.owner || github.repo ? 'github' : gitlab.projectPath || gitlab.baseUrl ? 'gitlab' : null;
    const guess = remote ? forgeDefaults(remote, explicit) : { gitlab: {}, github: {} };
    const kind: ForgeKind | null = explicit ?? (guess.github.owner ? 'github' : guess.gitlab.projectPath ? 'gitlab' : null);
    if (kind === 'github') {
      const gh = { ...guess.github, ...github };
      if (!gh.owner || !gh.repo) throw new BadRequestException('GitHub: owner dan repo wajib (tidak bisa dibaca dari URL remote).');
      return { gitlab: {}, github: { apiUrl: gh.apiUrl ?? 'https://api.github.com', owner: gh.owner, repo: gh.repo } };
    }
    if (kind === 'gitlab') {
      const gl = { ...guess.gitlab, ...gitlab };
      if (!gl.baseUrl || !gl.projectPath) throw new BadRequestException('GitLab: base URL dan project path wajib (tidak bisa dibaca dari URL remote).');
      return { gitlab: { baseUrl: gl.baseUrl.replace(/\/$/, ''), projectPath: gl.projectPath.replace(/^\/+|\/+$/g, '') }, github: {} };
    }
    return { gitlab: {}, github: {} };
  }

  async addRepository(user: AuthUser, projectId: string, body: unknown) {
    await this.access.requireProject(user, projectId, 'owner');
    const dto = parse(RepoDto, body);
    const credEnv = await this.repoCredentialEnv(projectId, dto.credentialRefId);
    let localPath: string;
    let remote: string | null = null;
    if (dto.kind === 'remote_git') {
      if (!dto.remoteUrl) throw new BadRequestException('Remote URL wajib untuk remote Git.');
      if (/^(file:\/\/|\/)/.test(dto.remoteUrl)) {
        const p = dto.remoteUrl.replace(/^file:\/\//, '');
        this.validatePath(p, true);
      } else if (!/^(https?:\/\/|ssh:\/\/|git@)/.test(dto.remoteUrl)) {
        throw new BadRequestException('Remote URL harus http(s), ssh, git@ atau path lokal di allowed roots.');
      }
      if (/^https?:\/\/[^/]*@/.test(dto.remoteUrl)) throw new BadRequestException('Jangan taruh user/token di URL; simpan token di Credentials lalu pilih di sini.');
      // with the chosen token, so a private repository is reachable here exactly as it will be when cloned
      const probe = await git(config.dataDir, ['ls-remote', '--heads', dto.remoteUrl], { env: credEnv, allowFail: true, timeoutMs: 30_000 });
      if (probe.code !== 0) {
        const hint = /authentication|could not read username|403|401|terminal prompts disabled/i.test(probe.stderr) ? (dto.credentialRefId ? ' Token ditolak atau tidak punya akses ke repo ini.' : ' Repo private butuh credential token.') : '';
        throw new BadRequestException(`Remote tidak dapat diakses: ${probe.stderr.trim().slice(0, 300)}${hint}`);
      }
      localPath = path.join(config.dirs.repos, `${projectId.slice(0, 8)}-${dto.name}`);
      remote = dto.remoteUrl;
    } else {
      if (!dto.localPath) throw new BadRequestException('Path lokal wajib.');
      localPath = this.validatePath(dto.localPath, true);
      if (!fs.statSync(localPath).isDirectory()) throw new BadRequestException('Path harus berupa direktori.');
      const isGit = await isGitRepo(localPath);
      if (dto.kind === 'local_git' && !isGit) throw new BadRequestException('Direktori bukan repository Git.');
      if (dto.kind === 'local_git') remote = await this.originUrl(localPath);
    }
    const forge = dto.kind === 'local_dir' ? { gitlab: {}, github: {} } : this.resolveForge(dto, remote);
    const repo = await this.prisma.repository.create({
      data: {
        projectId,
        name: dto.name,
        kind: dto.kind,
        remoteUrl: dto.remoteUrl ?? (dto.kind === 'local_git' ? remote : null),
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
        gitlab: forge.gitlab,
        github: forge.github,
        workerBinding: dto.workerBinding,
      },
    });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'repository.add', targetType: 'repository', targetId: repo.id, projectId, details: { name: repo.name, kind: repo.kind, forge: forge.github.owner ? 'github' : forge.gitlab.projectPath ? 'gitlab' : 'none' } });
    return repo;
  }

  async updateRepository(user: AuthUser, repoId: string, body: unknown) {
    const repo = await this.prisma.repository.findUniqueOrThrow({ where: { id: repoId } });
    await this.access.requireProject(user, repo.projectId, 'owner');
    const dto = parse(RepoDto.partial().omit({ kind: true, localPath: true, remoteUrl: true, name: true }), body);
    const { forge: forgeChoice, gitlab, github, ...rest } = dto;
    const data: Prisma.RepositoryUpdateInput = { ...rest };
    if (dto.credentialRefId !== undefined) await this.repoCredentialEnv(repo.projectId, dto.credentialRefId);
    if (forgeChoice !== undefined || gitlab !== undefined || github !== undefined) {
      if (repo.kind === 'local_dir') throw new BadRequestException('Folder non-git tidak punya MR/PR.');
      const f = this.resolveForge({ forge: forgeChoice ?? 'auto', gitlab: gitlab ?? {}, github: github ?? {} }, repo.remoteUrl);
      data.gitlab = f.gitlab;
      data.github = f.github;
    }
    const updated = await this.prisma.repository.update({ where: { id: repoId }, data });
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

  /**
   * Directory picker that runs on the worker filesystem, restricted to allowed roots. Only for people who can add
   * repositories (admin, or owner of a project). Hidden folders, secret stores and the app itself are not listed.
   */
  async browse(user: AuthUser, p?: string) {
    if (!this.access.isAdmin(user) && !(await this.prisma.membership.count({ where: { userId: user.id, role: 'owner' } }))) {
      throw new ForbiddenException('Menjelajah folder server hanya untuk admin atau owner project.');
    }
    const roots = config.allowedRoots.map((r) => path.resolve(r)).filter((r) => fs.existsSync(r));
    if (!p) return { path: null, roots, entries: [] };
    const real = this.validatePath(p, true, 'browse');
    const realRoots = roots.map((r) => fs.realpathSync(r));
    const entries = fs
      .readdirSync(real, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !deniedReason(path.join(real, e.name), realRoots, 'browse'))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 500)
      .map((e) => ({ name: e.name, path: path.join(real, e.name), isGit: fs.existsSync(path.join(real, e.name, '.git')) }));
    const why = deniedReason(real, realRoots, 'workspace');
    return { path: real, roots, entries, isGit: fs.existsSync(path.join(real, '.git')), selectable: !why, reason: why };
  }
}
