import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Column, humanDropTargets, TASK_TYPES, TaskType, PRIORITIES, Priority } from '@takt/shared';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { AuditService } from '../audit/audit.service';
import { WorkflowService } from '../workflow/workflow.service';
import { OrchestratorService } from '../workflow/orchestrator.service';
import { JobsService } from '../queue/jobs.service';
import { AccessService } from '../auth/access.service';
import type { AuthUser } from '../auth/auth.types';
import { parse } from '../common/validation';

export const CreateTaskDto = z.object({
  projectId: z.string().uuid(),
  title: z.string().min(3).max(200),
  description: z.string().max(20000).default(''),
  type: z.enum(TASK_TYPES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  repositoryIds: z.array(z.string().uuid()).default([]),
  dependsOn: z.array(z.string().uuid()).default([]),
  designRequested: z.boolean().default(false),
  pinnedAgentId: z.string().optional(),
  pinnedModelId: z.string().optional(),
  allowModelOverride: z.boolean().default(true),
  requiredSkillIds: z.array(z.string()).default([]),
  requiredMcpIds: z.array(z.string()).default([]),
  parentId: z.string().uuid().optional(),
});

export const ListTasksDto = z.object({
  projectId: z.string().uuid().optional(),
  type: z.string().optional(),
  column: z.string().optional(),
  priority: z.string().optional(),
  repositoryId: z.string().optional(),
  agentId: z.string().optional(),
  modelId: z.string().optional(),
  blocker: z.enum(['question', 'quota', 'dependency', 'failed']).optional(),
  q: z.string().optional(),
  includeArchived: z.coerce.boolean().optional(),
  limit: z.coerce.number().min(1).max(500).default(300),
});

@Injectable()
export class TasksService {
  constructor(
    private prisma: PrismaService,
    private events: EventsService,
    private audit: AuditService,
    private workflow: WorkflowService,
    private orchestrator: OrchestratorService,
    private jobs: JobsService,
    private access: AccessService,
  ) {}

  /** `purpose` is set by the platform only (e.g. a context refresh), never taken from the request body. */
  async create(user: AuthUser, body: unknown, opts: { purpose?: string } = {}) {
    const dto = parse(CreateTaskDto, body);
    await this.access.requireProject(user, dto.projectId, 'member');
    const repos = await this.prisma.repository.findMany({ where: { id: { in: dto.repositoryIds }, projectId: dto.projectId, archivedAt: null } });
    if (repos.length !== dto.repositoryIds.length) throw new BadRequestException('Repository tidak termasuk project ini.');
    if (dto.dependsOn.length) {
      const deps = await this.prisma.task.count({ where: { id: { in: dto.dependsOn }, projectId: dto.projectId } });
      if (deps !== dto.dependsOn.length) throw new BadRequestException('Dependency harus task pada project yang sama.');
    }
    const task = await this.prisma.$transaction(async (tx) => {
      const t = await tx.task.create({
        data: {
          projectId: dto.projectId,
          title: dto.title,
          description: dto.description,
          type: dto.type ?? 'FEATURE',
          priority: dto.priority ?? 'normal',
          designRequested: dto.designRequested,
          pinnedAgentId: dto.pinnedAgentId,
          pinnedModelId: dto.pinnedModelId,
          allowModelOverride: dto.allowModelOverride,
          requiredSkillIds: dto.requiredSkillIds,
          requiredMcpIds: dto.requiredMcpIds,
          parentId: dto.parentId,
          purpose: opts.purpose ?? null,
          createdById: user.id,
          triage: Prisma.JsonNull,
          repositories: { create: dto.repositoryIds.map((repositoryId) => ({ repositoryId })) },
          dependsOn: { create: dto.dependsOn.map((dependsOnId) => ({ dependsOnId })) },
        },
      });
      // remember which fields the human set explicitly so triage never overrides them
      await tx.task.update({ where: { id: t.id }, data: { triage: { explicit: { type: !!dto.type, priority: !!dto.priority }, pending: true } as Prisma.InputJsonValue } });
      await this.events.emit({ type: 'task.created', projectId: t.projectId, taskId: t.id, payload: { number: t.number, title: t.title, type: t.type } }, tx);
      await this.audit.log({ actorType: 'user', actorId: user.id, action: 'task.create', targetType: 'task', targetId: t.id, projectId: t.projectId, details: { title: t.title } }, tx);
      await this.jobs.enqueue({ kind: 'triage', taskId: t.id, projectId: t.projectId, role: 'orchestrator', idempotencyKey: `triage:${t.id}`, priority: (dto.priority ?? 'normal') as Priority }, tx);
      return t;
    });
    return this.summary(task.id);
  }

  async list(user: AuthUser, query: unknown) {
    const dto = parse(ListTasksDto, query);
    const ids = await this.access.projectIds(user);
    const where: Prisma.TaskWhereInput = {};
    if (ids !== 'all') where.projectId = { in: ids };
    if (dto.projectId) {
      if (ids !== 'all' && !ids.includes(dto.projectId)) throw new NotFoundException('Project tidak ditemukan.');
      where.projectId = dto.projectId;
    }
    if (!dto.includeArchived) where.archivedAt = null;
    if (dto.type) where.type = dto.type;
    if (dto.column) where.column = dto.column;
    if (dto.priority) where.priority = dto.priority;
    if (dto.repositoryId) where.repositories = { some: { repositoryId: dto.repositoryId } };
    if (dto.q) where.OR = [{ title: { contains: dto.q, mode: 'insensitive' } }, { description: { contains: dto.q, mode: 'insensitive' } }, ...(/^\d+$/.test(dto.q.replace(/^TASK-/i, '')) ? [{ number: Number(dto.q.replace(/^TASK-/i, '')) }] : [])];
    if (dto.blocker === 'question') where.column = 'NEED_RESPONSE';
    if (dto.blocker === 'quota') where.execState = 'waiting_quota';
    if (dto.blocker === 'dependency') where.substatus = 'waiting_dependency';
    if (dto.blocker === 'failed') where.execState = 'failed';
    if (dto.agentId || dto.modelId) {
      const runs = await this.prisma.taskRun.findMany({ where: { ...(dto.agentId ? { agentId: dto.agentId } : {}), ...(dto.modelId ? { modelId: dto.modelId } : {}) }, select: { taskId: true }, distinct: ['taskId'] });
      where.id = { in: runs.map((r) => r.taskId) };
    }
    const tasks = await this.prisma.task.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }],
      take: dto.limit,
      include: { project: { select: { key: true, name: true } }, repositories: { include: { repository: { select: { id: true, name: true } } } }, dependsOn: { select: { dependsOnId: true } } },
    });
    const taskIds = tasks.map((t) => t.id);
    const [openQ, lastRuns, mrs] = await Promise.all([
      this.prisma.question.groupBy({ by: ['taskId'], where: { taskId: { in: taskIds }, status: 'open' }, _count: true }),
      this.prisma.taskRun.findMany({ where: { taskId: { in: taskIds } }, orderBy: { createdAt: 'desc' }, distinct: ['taskId'], select: { taskId: true, agentId: true, modelId: true, status: true, role: true, simulated: true } }),
      this.prisma.mergeRequest.findMany({ where: { taskId: { in: taskIds } }, select: { taskId: true, url: true, status: true, ciStatus: true } }),
    ]);
    const qMap = new Map(openQ.map((q) => [q.taskId, q._count]));
    const rMap = new Map(lastRuns.map((r) => [r.taskId, r]));
    const mMap = new Map(mrs.map((m) => [m.taskId, m]));
    return tasks.map((t) => ({
      ...this.serializeTask(t),
      project: t.project,
      repositories: t.repositories.map((r) => r.repository),
      dependsOn: t.dependsOn.map((d) => d.dependsOnId),
      openQuestions: qMap.get(t.id) ?? 0,
      lastRun: rMap.get(t.id) ?? null,
      mergeRequest: mMap.get(t.id) ?? null,
    }));
  }

  serializeTask<T extends { latestFencingToken?: bigint }>(t: T) {
    const { latestFencingToken, ...rest } = t as T & { latestFencingToken?: bigint };
    return { ...rest, key: `TASK-${(t as unknown as { number: number }).number}`, latestFencingToken: latestFencingToken?.toString() };
  }

  async summary(taskId: string) {
    const t = await this.prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    return this.serializeTask(t);
  }

  async detail(user: AuthUser, taskId: string) {
    const task = await this.access.requireTask(user, taskId, 'viewer');
    const [project, repos, deps, dependents, children, links, plans, questions, approvals, revisions, runs, reports, tests, reviews, findings, artifacts, mrs, checkpoints, comments, manifests] = await Promise.all([
      this.prisma.project.findUnique({ where: { id: task.projectId }, select: { id: true, key: true, name: true, settings: true } }),
      this.prisma.taskRepository.findMany({ where: { taskId }, include: { repository: true } }),
      this.prisma.taskDependency.findMany({ where: { taskId }, include: { dependsOn: { select: { id: true, number: true, title: true, column: true } } } }),
      this.prisma.taskDependency.findMany({ where: { dependsOnId: taskId }, include: { task: { select: { id: true, number: true, title: true, column: true } } } }),
      this.prisma.task.findMany({ where: { parentId: taskId }, select: { id: true, number: true, title: true, column: true, execState: true } }),
      this.prisma.taskLink.findMany({ where: { OR: [{ taskId }, { linkedId: taskId }] } }),
      this.prisma.plan.findMany({ where: { taskId }, orderBy: { version: 'desc' } }),
      this.prisma.question.findMany({ where: { taskId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.approval.findMany({ where: { taskId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.revision.findMany({ where: { taskId }, orderBy: { number: 'desc' } }),
      this.prisma.taskRun.findMany({ where: { taskId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.completionReport.findMany({ where: { taskId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.testResult.findMany({ where: { taskId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.review.findMany({ where: { taskId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.finding.findMany({ where: { taskId }, orderBy: [{ blocking: 'desc' }, { createdAt: 'desc' }] }),
      this.prisma.artifact.findMany({ where: { taskId }, include: { versions: { orderBy: { version: 'desc' } } }, orderBy: { createdAt: 'desc' } }),
      this.prisma.mergeRequest.findMany({ where: { taskId } }),
      this.prisma.checkpoint.findMany({ where: { taskId }, orderBy: { seq: 'desc' }, take: 20 }),
      this.prisma.comment.findMany({ where: { taskId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.sessionManifest.findMany({ where: { runId: { in: (await this.prisma.taskRun.findMany({ where: { taskId }, select: { id: true } })).map((r) => r.id) } } }),
    ]);
    const fileChanges = reports.length ? await this.prisma.fileChange.findMany({ where: { reportId: { in: reports.map((r) => r.id) } } }) : [];
    const gate = await this.prisma.$transaction((tx) => this.workflow.gateContext(tx, task, 'human'));
    const users = await this.prisma.user.findMany({ select: { id: true, name: true } });
    const userName = new Map(users.map((u) => [u.id, u.name]));
    return {
      task: this.serializeTask(task),
      project,
      repositories: repos.map((r) => r.repository),
      dependencies: deps.map((d) => d.dependsOn),
      dependents: dependents.map((d) => d.task),
      children,
      links,
      plans,
      questions: questions.map((q) => ({ ...q, responderName: q.responderId ? userName.get(q.responderId) : null })),
      approvals: approvals.map((a) => ({ ...a, decidedByName: userName.get(a.decidedById) })),
      revisions,
      runs: runs.map((r) => ({ ...r, fencingToken: r.fencingToken.toString() })),
      reports: reports.map((r) => ({ ...r, fileChanges: fileChanges.filter((f) => f.reportId === r.id) })),
      tests,
      reviews,
      findings,
      artifacts,
      mergeRequests: mrs,
      checkpoints,
      comments: comments.map((c) => ({ ...c, authorName: c.authorId ? userName.get(c.authorId) : c.authorKind })),
      manifests,
      gate,
      allowedTargets: humanDropTargets(gate),
    };
  }

  async transition(user: AuthUser, taskId: string, body: unknown) {
    const dto = parse(z.object({ to: z.string(), expectedVersion: z.number().int().optional() }), body);
    await this.access.requireTask(user, taskId, 'member');
    await this.workflow.transition(taskId, dto.to as Column, { type: 'user', id: user.id }, { expectedVersion: dto.expectedVersion, reason: 'manual_drag' });
    await this.orchestrator.advance(taskId);
    return this.summary(taskId);
  }

  async cancel(user: AuthUser, taskId: string, reason?: string) {
    const task = await this.access.requireTask(user, taskId, 'member');
    await this.prisma.$transaction(async (tx) => {
      await this.jobs.cancelForTask(taskId, tx);
      await tx.taskRun.updateMany({ where: { taskId, status: { in: ['leased', 'running'] } }, data: { status: 'stop_requested' } });
      await tx.question.updateMany({ where: { taskId, status: 'open' }, data: { status: 'canceled' } });
      await tx.task.update({ where: { id: taskId }, data: { canceledAt: new Date(), execState: 'canceled', substatus: 'archived', version: { increment: 1 } } });
      await this.events.emit({ type: 'task.canceled', projectId: task.projectId, taskId, payload: { reason } }, tx);
      await this.audit.log({ actorType: 'user', actorId: user.id, action: 'task.cancel', targetType: 'task', targetId: taskId, projectId: task.projectId, details: { reason } }, tx);
      await tx.$executeRaw`SELECT pg_notify('hw_control', ${taskId})`;
    });
    return this.summary(taskId);
  }

  async retry(user: AuthUser, taskId: string) {
    const task = await this.access.requireTask(user, taskId, 'member');
    await this.prisma.$transaction(async (tx) => {
      await tx.task.update({ where: { id: taskId }, data: { execState: 'idle', substatus: task.substatus === 'mr_creation_failed' ? 'finalizing' : task.substatus, version: { increment: 1 } } });
      await tx.job.updateMany({ where: { taskId, status: { in: ['failed', 'dead'] } }, data: { status: 'canceled' } });
      await this.audit.log({ actorType: 'user', actorId: user.id, action: 'task.retry', targetType: 'task', targetId: taskId, projectId: task.projectId }, tx);
    });
    await this.orchestrator.advance(taskId);
    return this.summary(taskId);
  }

  async comment(user: AuthUser, taskId: string, body: string) {
    const task = await this.access.requireTask(user, taskId, 'member');
    if (!body?.trim()) throw new BadRequestException('Komentar kosong.');
    const c = await this.prisma.comment.create({ data: { taskId, authorId: user.id, body: body.slice(0, 10000) } });
    await this.events.emit({ type: 'task.comment', projectId: task.projectId, taskId, payload: { commentId: c.id, author: user.name } });
    return c;
  }

  async addDependency(user: AuthUser, taskId: string, dependsOnId: string) {
    const task = await this.access.requireTask(user, taskId, 'member');
    if (taskId === dependsOnId) throw new BadRequestException('Task tidak dapat bergantung pada dirinya sendiri.');
    const dep = await this.prisma.task.findUnique({ where: { id: dependsOnId } });
    if (!dep || dep.projectId !== task.projectId) throw new BadRequestException('Dependency harus pada project yang sama.');
    // reject cycles: walk from dependsOn following its own dependencies
    const seen = new Set<string>();
    const stack = [dependsOnId];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === taskId) throw new BadRequestException('Dependency membentuk siklus (DAG ditolak).');
      if (seen.has(cur)) continue;
      seen.add(cur);
      const next = await this.prisma.taskDependency.findMany({ where: { taskId: cur }, select: { dependsOnId: true } });
      stack.push(...next.map((n) => n.dependsOnId));
    }
    await this.prisma.taskDependency.upsert({ where: { taskId_dependsOnId: { taskId, dependsOnId } }, update: {}, create: { taskId, dependsOnId } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'task.dependency.add', targetType: 'task', targetId: taskId, projectId: task.projectId, details: { dependsOnId } });
    await this.orchestrator.advance(taskId);
    return { ok: true };
  }

  async removeDependency(user: AuthUser, taskId: string, dependsOnId: string) {
    const task = await this.access.requireTask(user, taskId, 'member');
    await this.prisma.taskDependency.deleteMany({ where: { taskId, dependsOnId } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'task.dependency.remove', targetType: 'task', targetId: taskId, projectId: task.projectId, details: { dependsOnId } });
    await this.orchestrator.advance(taskId);
    return { ok: true };
  }

  async waiveTest(user: AuthUser, taskId: string, testId: string, reason: string) {
    const task = await this.access.requireTask(user, taskId, 'owner');
    if (!reason?.trim()) throw new BadRequestException('Alasan waiver wajib diisi.');
    const t = await this.prisma.testResult.findUnique({ where: { id: testId } });
    if (!t || t.taskId !== taskId) throw new NotFoundException('Test result tidak ditemukan.');
    await this.prisma.testResult.update({ where: { id: testId }, data: { status: 'waived', waivedById: user.id, waiverReason: reason } });
    await this.prisma.approval.create({ data: { taskId, targetType: 'waiver', targetId: testId, decision: 'approved', decidedById: user.id, comment: reason } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'test.waive', targetType: 'test_result', targetId: testId, projectId: task.projectId, details: { reason } });
    return { ok: true };
  }

  async waiveFinding(user: AuthUser, taskId: string, findingId: string, reason: string) {
    const task = await this.access.requireTask(user, taskId, 'owner');
    const f = await this.prisma.finding.findUnique({ where: { id: findingId } });
    if (!f || f.taskId !== taskId) throw new NotFoundException('Finding tidak ditemukan.');
    if (f.source === 'secret_scan') throw new BadRequestException('Finding secret scan tidak dapat di-waive; hapus secret dari perubahan.');
    await this.prisma.finding.update({ where: { id: findingId }, data: { status: 'waived' } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'finding.waive', targetType: 'finding', targetId: findingId, projectId: task.projectId, details: { reason } });
    return { ok: true };
  }

  async stopRun(user: AuthUser, runId: string, mode: 'stop' | 'pause') {
    const run = await this.prisma.taskRun.findUnique({ where: { id: runId } });
    if (!run) throw new NotFoundException('Run tidak ditemukan.');
    const task = await this.access.requireTask(user, run.taskId, 'member');
    if (!['leased', 'running'].includes(run.status)) throw new BadRequestException('Run tidak sedang berjalan.');
    await this.prisma.taskRun.update({ where: { id: runId }, data: { status: mode === 'pause' ? 'pause_requested' : 'stop_requested' } });
    await this.prisma.$executeRaw`SELECT pg_notify('hw_control', ${run.taskId})`;
    await this.audit.log({ actorType: 'user', actorId: user.id, action: `run.${mode}`, targetType: 'run', targetId: runId, projectId: task.projectId });
    return { ok: true };
  }

  async resume(user: AuthUser, taskId: string) {
    const task = await this.access.requireTask(user, taskId, 'member');
    if (task.execState !== 'paused') throw new BadRequestException('Task tidak dalam status paused.');
    await this.workflow.patch(taskId, { execState: 'idle', substatus: null });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'task.resume', targetType: 'task', targetId: taskId, projectId: task.projectId });
    await this.orchestrator.advance(taskId);
    return this.summary(taskId);
  }

  isTaskType(t: string): t is TaskType {
    return (TASK_TYPES as readonly string[]).includes(t);
  }
}
