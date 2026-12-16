import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, Task } from '@prisma/client';
import { canTransition, Column, GateContext, PlanStatus, ReviewState, requiresMr, TaskType, WORKFLOWS } from '@takt/shared';
import { PrismaService, Tx } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { AuditService } from '../audit/audit.service';
import { forgeOf } from '../gitlab/forge';

export interface ProjectSettings {
  autoStart: boolean;
  planApprovalMode: 'manual' | 'auto';
  designMode: 'auto' | 'always' | 'manual' | 'disabled';
  questionReview: 'skip' | 'required';
  requireTests: boolean;
  maxRevisions: number;
  maxConcurrency: number;
  perTaskBudgetUsd: number | null;
  notifyOn: string[];
}

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  autoStart: true,
  planApprovalMode: 'manual',
  designMode: 'auto',
  questionReview: 'skip',
  requireTests: false,
  maxRevisions: 3,
  maxConcurrency: 3,
  perTaskBudgetUsd: null,
  notifyOn: ['question', 'failure', 'review', 'mr', 'quota'],
};

export function projectSettings(raw: unknown): ProjectSettings {
  return { ...DEFAULT_PROJECT_SETTINGS, ...((raw as Partial<ProjectSettings>) ?? {}) };
}

export interface Actor {
  type: 'user' | 'system' | 'orchestrator' | 'hermes' | 'agent' | 'webhook';
  id?: string | null;
}

export interface TransitionOptions {
  expectedVersion?: number;
  reason?: string;
  substatus?: string | null;
  returnStage?: Column | null;
  execState?: string;
}

/**
 * Workflow Engine (PRD §2): deterministic state machine. Every column change goes through
 * `transition`, which locks the task row, evaluates the shared gate rules, applies optimistic
 * concurrency, and records an event + audit entry in the same transaction.
 */
@Injectable()
export class WorkflowService {
  constructor(private prisma: PrismaService, private events: EventsService, private audit: AuditService) {}

  async lockTask(tx: Tx, taskId: string): Promise<Task> {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`;
    const task = await tx.task.findUnique({ where: { id: taskId } });
    if (!task) throw new NotFoundException('Task tidak ditemukan.');
    return task;
  }

  designRequired(task: Pick<Task, 'uiRelated' | 'designRequested' | 'complexity' | 'type'>, settings: ProjectSettings): boolean {
    if (!WORKFLOWS[task.type as TaskType].writesRepo) return false;
    switch (settings.designMode) {
      case 'disabled':
        return false;
      case 'manual':
        return task.designRequested;
      case 'always':
        return task.designRequested || task.uiRelated;
      case 'auto':
      default:
        return task.designRequested || (task.uiRelated && task.complexity !== 'simple');
    }
  }

  async gateContext(tx: Tx, task: Task, actor: 'human' | 'system'): Promise<GateContext> {
    const project = await tx.project.findUniqueOrThrow({ where: { id: task.projectId } });
    const settings = projectSettings(project.settings);
    const deps = await tx.taskDependency.findMany({ where: { taskId: task.id }, include: { dependsOn: { select: { column: true } } } });
    const plan = await tx.plan.findFirst({ where: { taskId: task.id, status: { not: 'superseded' } }, orderBy: { version: 'desc' } });
    const approvedPlan = await tx.plan.findFirst({ where: { taskId: task.id, status: 'approved' } });
    const revision = task.currentRevisionId ? await tx.revision.findUnique({ where: { id: task.currentRevisionId } }) : null;
    const report = revision ? await tx.completionReport.findUnique({ where: { revisionId: revision.id } }) : null;
    const review = revision ? await tx.review.findFirst({ where: { revisionId: revision.id, status: { not: 'invalidated' } }, orderBy: { createdAt: 'desc' } }) : null;
    const openBlocking = await tx.question.count({ where: { taskId: task.id, status: 'open', blocking: true } });
    const repos = await tx.taskRepository.findMany({ where: { taskId: task.id }, include: { repository: true } });
    const children = await tx.task.findMany({ where: { parentId: task.id }, select: { column: true, canceledAt: true } });

    let designApproved = false;
    if (task.approvedDesignVersionId) {
      const v = await tx.artifactVersion.findUnique({ where: { id: task.approvedDesignVersionId } });
      designApproved = !!v && v.approvalStatus === 'approved' && v.checksum === task.approvedDesignHash;
    }

    const gitFacts = (report?.gitFacts ?? {}) as { changedFiles?: number };
    const workspaceIsGit = repos.some((r) => r.repository.kind !== 'local_dir');
    const isParent = children.length > 0;
    // without a GitLab/GitHub connection there is nothing to open: the reviewed branch stays on the server
    const forgeReady = !!repos[0] && forgeOf(repos[0].repository).kind !== 'none';
    const needsMr = isParent || !forgeReady
      ? false
      : report
        ? requiresMr(task.type as TaskType, { repoChanged: (gitFacts.changedFiles ?? 0) > 0, workspaceIsGit })
        : WORKFLOWS[task.type as TaskType].mr === 'always' && workspaceIsGit;
    let mrRecorded = false;
    if (needsMr && revision) {
      const mr = await tx.mergeRequest.findFirst({ where: { taskId: task.id, revisionId: revision.id, url: { not: null } } });
      mrRecorded = !!mr;
    }

    return {
      type: task.type as TaskType,
      column: task.column as Column,
      returnStage: (task.returnStage as Column) ?? null,
      actor,
      depsSatisfied: deps.every((d) => d.dependsOn.column === 'DONE'),
      planStatus: (plan?.status as PlanStatus) ?? 'none',
      lightRevisionWithApprovedPlan: revision?.kind === 'light' && !!approvedPlan,
      designRequired: this.designRequired(task, settings),
      designApproved,
      hasCompletionReport: !!report,
      reviewState: ((review?.status === 'pending' ? 'pending' : review?.status) as ReviewState) ?? 'none',
      reviewSkippedByPolicy: task.type === 'QUESTION' && settings.questionReview !== 'required',
      requiresMr: needsMr,
      mrRecorded: isParent ? children.every((c) => c.column === 'DONE' || c.canceledAt) : mrRecorded,
      openBlockingQuestions: openBlocking,
      isCanceled: !!task.canceledAt,
    };
  }

  /** Validate and apply a column transition. Throws 409/422 with a human-readable reason when denied. */
  async transition(taskId: string, to: Column, actor: Actor, opts: TransitionOptions = {}, outerTx?: Tx) {
    const exec = async (tx: Tx) => {
      const task = await this.lockTask(tx, taskId);
      if (opts.expectedVersion !== undefined && opts.expectedVersion !== task.version) {
        throw new ConflictException({ code: 'version_conflict', message: 'Task telah berubah. Muat ulang lalu coba lagi.', version: task.version });
      }
      const ctx = await this.gateContext(tx, task, actor.type === 'user' ? 'human' : 'system');
      const gate = canTransition(ctx, to);
      if (!gate.ok) {
        await this.events.emit({ type: 'task.transition_rejected', projectId: task.projectId, taskId, payload: { from: task.column, to, code: gate.code, reason: gate.reason, actor: actor.type } }, tx);
        throw new UnprocessableEntityException({ code: gate.code, message: gate.reason });
      }
      const data: Prisma.TaskUpdateInput = { column: to, version: { increment: 1 } };
      if (to === 'NEED_RESPONSE') data.returnStage = opts.returnStage ?? (task.column as Column);
      else if (task.column === 'NEED_RESPONSE') data.returnStage = null;
      if (opts.substatus !== undefined) data.substatus = opts.substatus;
      if (opts.execState) data.execState = opts.execState;
      if (to === 'DONE') {
        data.completedAt = new Date();
        data.execState = 'idle';
        data.substatus = null;
      }
      const updated = await tx.task.update({ where: { id: taskId }, data });
      await this.events.emit(
        { type: to === 'DONE' ? 'task.completed' : 'task.transitioned', projectId: task.projectId, taskId, payload: { from: task.column, to, reason: opts.reason, actor: actor.type, substatus: updated.substatus, returnStage: updated.returnStage } },
        tx,
      );
      await this.audit.log({ actorType: actor.type, actorId: actor.id, action: 'task.transition', targetType: 'task', targetId: taskId, projectId: task.projectId, details: { from: task.column, to, reason: opts.reason } }, tx);
      return updated;
    };
    return outerTx ? exec(outerTx) : this.prisma.$transaction(exec, { timeout: 20_000 });
  }

  /** Update non-column fields with an event (exec state, substatus, phase/progress). */
  async patch(taskId: string, data: Prisma.TaskUpdateInput, tx?: Tx, eventPayload?: Record<string, unknown>) {
    const db = tx ?? this.prisma;
    const t = await db.task.update({ where: { id: taskId }, data: { ...data, version: { increment: 1 } } });
    await this.events.emit({ type: 'task.updated', projectId: t.projectId, taskId, payload: { execState: t.execState, substatus: t.substatus, phase: t.phase, progressDone: t.progressDone, progressTotal: t.progressTotal, ...eventPayload } }, tx);
    return t;
  }
}
