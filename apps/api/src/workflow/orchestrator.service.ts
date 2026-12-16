import { Injectable, Logger } from '@nestjs/common';
import { Prisma, Task } from '@prisma/client';
import { Column, PlanContent, Priority, TaskType, WORKFLOWS } from '@takt/shared';
import { PrismaService, Tx } from '../prisma.service';
import { JobsService } from '../queue/jobs.service';
import { EventsService } from '../events/events.service';
import { AuditService } from '../audit/audit.service';
import { projectSettings, WorkflowService } from './workflow.service';
import { QuestionsService } from './questions.service';
import { NotificationsService } from './notifications.service';
import { forgeOf } from '../gitlab/forge';
import { CONTEXT_REFRESH } from '../projects/context-refresh';

const WORK_KIND: Record<string, string> = { developer: 'implement', researcher: 'answer', data_analyst: 'answer', reviewer: 'answer' };

/**
 * Deterministic coordinator that decides the next step for a task after any event
 * (triage, plan, approval, run end, review, MR). Optional triage LLM informs *how* (classification),
 * this service decides *whether* a step may happen; all moves still go through WorkflowService gates.
 * Safe to call repeatedly: every enqueue is idempotent and runs under the task row lock.
 */
@Injectable()
export class OrchestratorService {
  private log = new Logger('Orchestrator');

  constructor(
    private prisma: PrismaService,
    private workflow: WorkflowService,
    private jobs: JobsService,
    private events: EventsService,
    private audit: AuditService,
    private questions: QuestionsService,
    private notifications: NotificationsService,
  ) {}

  /**
   * A reviewed change in a repository without a GitLab/GitHub connection is not pushed anywhere: say where the
   * branch is so a human can merge it.
   */
  private async announceLocalBranch(tx: Tx, task: Task, rev: { id: string; branch: string | null }) {
    const link = await tx.taskRepository.findFirst({ where: { taskId: task.id }, include: { repository: true } });
    const repo = link?.repository;
    if (!repo || repo.kind === 'local_dir' || !rev.branch) return;
    const forge = forgeOf(repo);
    if (forge.kind !== 'none') return;
    const report = await tx.completionReport.findUnique({ where: { revisionId: rev.id } });
    if (!((report?.gitFacts as { changedFiles?: number } | null)?.changedFiles ?? 0)) return;
    const where = repo.kind === 'remote_git' ? `clone server ${repo.localPath} (belum di-push)` : repo.localPath;
    await this.events.emit({ type: 'branch.ready', projectId: task.projectId, taskId: task.id, payload: { branch: rev.branch, repository: repo.name, path: repo.localPath, reason: forge.reason } }, tx);
    await this.notifications.notifyProject(tx, task.projectId, { kind: 'mr', taskId: task.id, title: `Branch siap di-merge: TASK-${task.number}`, body: `${rev.branch} di ${where}. Tanpa MR/PR karena ${forge.reason}.`, dedupeKey: `branch:${task.id}:${rev.id}` });
  }

  async advance(taskId: string): Promise<void> {
    const followups = new Set<string>();
    try {
      await this.prisma.$transaction(
        async (tx) => {
          for (let i = 0; i < 6; i++) {
            const task = await this.workflow.lockTask(tx, taskId);
            const moved = await this.step(tx, task, followups);
            if (!moved) break;
          }
        },
        { timeout: 30_000 },
      );
    } catch (e) {
      this.log.warn(`advance(${taskId}) stopped: ${(e as Error).message}`);
    }
    for (const id of followups) if (id !== taskId) await this.advance(id);
  }

  async ensureRevision(tx: Tx, task: Task) {
    if (task.currentRevisionId) return tx.revision.findUniqueOrThrow({ where: { id: task.currentRevisionId } });
    const rev = await tx.revision.create({ data: { taskId: task.id, number: 1, kind: 'initial', status: 'open' } });
    await tx.task.update({ where: { id: task.id }, data: { currentRevisionId: rev.id } });
    return rev;
  }

  private priority(task: Task): Priority {
    return (task.priority as Priority) ?? 'normal';
  }

  private async step(tx: Tx, task: Task, followups: Set<string>): Promise<boolean> {
    if (task.canceledAt || task.archivedAt) return false;
    if (task.column === 'DONE') {
      const dependents = await tx.taskDependency.findMany({ where: { dependsOnId: task.id } });
      dependents.forEach((d) => followups.add(d.taskId));
      if (task.parentId) followups.add(task.parentId);
      return false;
    }
    const project = await tx.project.findUniqueOrThrow({ where: { id: task.projectId } });
    const settings = projectSettings(project.settings);
    const wf = WORKFLOWS[task.type as TaskType];
    const ctx = await this.workflow.gateContext(tx, task, 'system');
    const live = await this.jobs.liveJobFor(task.id, undefined, tx);
    const sys = { type: 'system' as const };

    switch (task.column as Column) {
      case 'NEED_RESPONSE': {
        if (ctx.openBlockingQuestions === 0 && task.returnStage) {
          await this.workflow.transition(task.id, task.returnStage as Column, sys, { reason: 'questions_answered', substatus: null }, tx);
          return true;
        }
        return false;
      }

      case 'BACKLOG': {
        if (!task.triage) {
          if (!live) {
            await this.jobs.enqueue({ kind: 'triage', taskId: task.id, projectId: task.projectId, role: 'orchestrator', idempotencyKey: `triage:${task.id}`, priority: this.priority(task) }, tx);
          }
          return false;
        }
        if (live || ['queued', 'leased', 'running'].includes(task.execState)) return false;
        if (!ctx.depsSatisfied) {
          if (task.substatus !== 'waiting_dependency') await this.workflow.patch(task.id, { substatus: 'waiting_dependency' }, tx);
          return false;
        }
        const isRevision = task.substatus === 'revision_required';
        // a context refresh was asked for by a click in the Context tab: it starts without waiting for autoStart
        if (!settings.autoStart && !isRevision && task.purpose !== CONTEXT_REFRESH) return false;
        if (task.substatus === 'escalated') return false;
        await this.ensureRevision(tx, task);
        const fresh = await tx.task.findUniqueOrThrow({ where: { id: task.id } });
        const c2 = await this.workflow.gateContext(tx, fresh, 'system');
        const repoCount = await tx.taskRepository.count({ where: { taskId: task.id } });
        let target: Column;
        if (wf.plan === 'skip') target = 'IN_PROGRESS';
        else if (c2.lightRevisionWithApprovedPlan) target = 'IN_PROGRESS';
        else if (wf.plan === 'required') target = 'PLAN';
        else target = task.complexity === 'complex' || c2.designRequired || (repoCount > 1 && wf.writesRepo) ? 'PLAN' : 'IN_PROGRESS';
        await this.workflow.transition(task.id, target, sys, { reason: isRevision ? 'revision_started' : 'auto_start', substatus: isRevision ? 'revision_required' : null }, tx);
        return true;
      }

      case 'PLAN': {
        if (live) return false;
        const plan = await tx.plan.findFirst({ where: { taskId: task.id, status: { not: 'superseded' } }, orderBy: { version: 'desc' } });
        if (!plan || plan.status === 'rejected' || plan.status === 'draft') {
          const nextVersion = ((await tx.plan.aggregate({ where: { taskId: task.id }, _max: { version: true } }))._max.version ?? 0) + 1;
          if (plan?.status === 'draft') await tx.plan.update({ where: { id: plan.id }, data: { status: 'superseded' } });
          await this.jobs.enqueue(
            { kind: 'plan', taskId: task.id, projectId: task.projectId, role: 'planner', revisionId: task.currentRevisionId, idempotencyKey: `plan:${task.id}:v${nextVersion}`, priority: this.priority(task), payload: { planVersion: nextVersion, feedback: plan?.feedback ?? null } },
            tx,
          );
          await this.workflow.patch(task.id, { execState: 'queued', phase: 'planning' }, tx);
          return false;
        }
        if (plan.status === 'pending_approval') return false;
        // plan approved
        const children = await tx.task.count({ where: { parentId: task.id } });
        const repos = await tx.taskRepository.findMany({ where: { taskId: task.id }, include: { repository: true } });
        if (wf.writesRepo && repos.length > 1 && children === 0) {
          await this.spawnChildren(tx, task, plan.content as unknown as PlanContent, repos.map((r) => r.repository));
          await this.workflow.transition(task.id, 'IN_PROGRESS', sys, { reason: 'children_spawned', substatus: null }, tx);
          return true;
        }
        if (ctx.designRequired && !ctx.designApproved) {
          const pending = await tx.artifactVersion.findFirst({ where: { artifact: { taskId: task.id, kind: 'html_bundle', stage: 'design' }, approvalStatus: 'pending' } });
          if (pending) return false;
          const nextDesign = (await tx.artifactVersion.count({ where: { artifact: { taskId: task.id, stage: 'design' } } })) + 1;
          const lastRejected = await tx.approval.findFirst({ where: { taskId: task.id, targetType: 'artifact_version', decision: { in: ['rejected', 'revision_requested'] } }, orderBy: { createdAt: 'desc' } });
          await this.jobs.enqueue(
            { kind: 'design', taskId: task.id, projectId: task.projectId, role: 'designer', revisionId: task.currentRevisionId, idempotencyKey: `design:${task.id}:d${nextDesign}`, priority: this.priority(task), payload: { designVersion: nextDesign, feedback: lastRejected?.comment ?? null } },
            tx,
          );
          await this.workflow.patch(task.id, { execState: 'queued', phase: 'designing', substatus: 'awaiting_design_approval' }, tx);
          return false;
        }
        if (wf.implement !== 'skip') {
          await this.workflow.transition(task.id, 'IN_PROGRESS', sys, { reason: 'plan_approved', substatus: task.substatus === 'revision_required' ? 'revision_required' : null }, tx);
          return true;
        }
        return false;
      }

      case 'IN_PROGRESS': {
        const children = await tx.task.findMany({ where: { parentId: task.id } });
        if (children.length > 0) {
          const allDone = children.every((c) => c.column === 'DONE' || c.canceledAt);
          if (!allDone) {
            if (task.substatus !== 'waiting_children') await this.workflow.patch(task.id, { substatus: 'waiting_children', phase: `children ${children.filter((c) => c.column === 'DONE').length}/${children.length}` }, tx);
            return false;
          }
          if (!ctx.hasCompletionReport) await this.aggregateChildren(tx, task, children);
          await this.workflow.transition(task.id, 'REVIEW', sys, { reason: 'children_done', substatus: null }, tx);
          return true;
        }
        if (ctx.hasCompletionReport) {
          if (ctx.reviewSkippedByPolicy) {
            await this.workflow.transition(task.id, 'DONE', sys, { reason: 'answer_ready_review_skipped' }, tx);
            return true;
          }
          await this.workflow.transition(task.id, 'REVIEW', sys, { reason: 'report_ready' }, tx);
          return true;
        }
        if (live) return false;
        if (['leased', 'running'].includes(task.execState)) return false;
        const rev = await this.ensureRevision(tx, task);
        const attempt = (await tx.job.count({ where: { taskId: task.id, revisionId: rev.id, kind: { in: ['implement', 'answer'] } } })) + 1;
        await this.jobs.enqueue(
          { kind: WORK_KIND[wf.workRole], taskId: task.id, projectId: task.projectId, role: wf.workRole, revisionId: rev.id, idempotencyKey: `work:${task.id}:r${rev.number}:n${attempt}`, priority: this.priority(task), payload: { attempt } },
          tx,
        );
        await this.workflow.patch(task.id, { execState: 'queued', phase: 'queued for implementation' }, tx);
        return false;
      }

      case 'REVIEW': {
        const rev = task.currentRevisionId ? await tx.revision.findUnique({ where: { id: task.currentRevisionId } }) : null;
        if (!rev) return false;
        const review = await tx.review.findFirst({ where: { revisionId: rev.id, status: { not: 'invalidated' } }, orderBy: { createdAt: 'desc' } });
        if (!review) {
          if (live) return false;
          const n = (await tx.job.count({ where: { taskId: task.id, revisionId: rev.id, kind: 'review' } })) + 1;
          await this.jobs.enqueue({ kind: 'review', taskId: task.id, projectId: task.projectId, role: 'reviewer', revisionId: rev.id, idempotencyKey: `review:${task.id}:r${rev.number}:n${n}`, priority: this.priority(task) }, tx);
          await this.workflow.patch(task.id, { execState: 'queued', phase: 'queued for review' }, tx);
          return false;
        }
        if (review.status === 'pending') return false;
        if (review.status === 'approved') {
          if (ctx.requiresMr && !ctx.mrRecorded) {
            if (live) return false;
            const repoLinks = await tx.taskRepository.findMany({ where: { taskId: task.id }, include: { repository: true } });
            const repo = repoLinks[0]?.repository;
            if (!repo || !rev.branch) return false;
            const n = (await tx.job.count({ where: { taskId: task.id, revisionId: rev.id, kind: 'create_mr' } })) + 1;
            await this.jobs.enqueue(
              { kind: 'create_mr', taskId: task.id, projectId: task.projectId, revisionId: rev.id, idempotencyKey: `create_mr:${repo.id}:${rev.branch}:${task.id}:r${rev.number}:n${n}`, priority: this.priority(task), maxAttempts: 8, payload: { repositoryId: repo.id } },
              tx,
            );
            await this.workflow.patch(task.id, { substatus: 'finalizing', phase: 'creating merge request' }, tx);
            return false;
          }
          if (!ctx.requiresMr && rev.branch) await this.announceLocalBranch(tx, task, rev);
          await this.workflow.transition(task.id, 'DONE', sys, { reason: 'review_approved' }, tx);
          return true;
        }
        return false;
      }
    }
    return false;
  }

  /** Cross-repository split (PRD §4): one child per repo, DAG from the plan, cycles rejected. */
  private async spawnChildren(tx: Tx, parent: Task, plan: PlanContent & { repoBreakdown?: Array<{ repo: string; summary: string; dependsOn?: string[] }> }, repos: Array<{ id: string; name: string }>) {
    const breakdown = plan.repoBreakdown?.length ? plan.repoBreakdown : repos.map((r) => ({ repo: r.name, summary: plan.objective, dependsOn: [] as string[] }));
    const byName = new Map(repos.map((r) => [r.name, r]));
    // cycle detection (Kahn)
    const indeg = new Map<string, number>();
    breakdown.forEach((b) => indeg.set(b.repo, 0));
    breakdown.forEach((b) => (b.dependsOn ?? []).forEach(() => indeg.set(b.repo, (indeg.get(b.repo) ?? 0) + 1)));
    const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([k]) => k);
    let seen = 0;
    while (queue.length) {
      const n = queue.shift()!;
      seen++;
      for (const b of breakdown) if ((b.dependsOn ?? []).includes(n)) {
        indeg.set(b.repo, indeg.get(b.repo)! - 1);
        if (indeg.get(b.repo) === 0) queue.push(b.repo);
      }
    }
    if (seen !== breakdown.length) throw new Error('Dependency antar repository membentuk siklus; perlu keputusan manusia.');
    const created = new Map<string, string>();
    for (const b of breakdown) {
      const repo = byName.get(b.repo);
      if (!repo) continue;
      const child = await tx.task.create({
        data: {
          projectId: parent.projectId,
          parentId: parent.id,
          title: `${parent.title} — ${repo.name}`,
          description: `${b.summary}\n\nParent: TASK-${parent.number}\n\n${parent.description}`,
          type: parent.type,
          priority: parent.priority,
          uiRelated: parent.uiRelated,
          complexity: parent.complexity,
          triage: parent.triage ?? Prisma.JsonNull,
          createdById: parent.createdById,
          repositories: { create: [{ repositoryId: repo.id }] },
        },
      });
      // the parent's approved plan applies to children
      const parentPlan = await tx.plan.findFirst({ where: { taskId: parent.id, status: 'approved' } });
      if (parentPlan) await tx.plan.create({ data: { taskId: child.id, version: 1, status: 'approved', content: parentPlan.content as Prisma.InputJsonValue, approvedById: parentPlan.approvedById, approvedAt: new Date() } });
      if (parent.approvedDesignVersionId) await tx.task.update({ where: { id: child.id }, data: { approvedDesignVersionId: parent.approvedDesignVersionId, approvedDesignHash: parent.approvedDesignHash } });
      await tx.taskLink.create({ data: { taskId: child.id, linkedId: parent.id, kind: 'spawned_from' } });
      created.set(b.repo, child.id);
      await this.events.emit({ type: 'task.created', projectId: parent.projectId, taskId: child.id, payload: { parentId: parent.id, number: child.number, title: child.title } }, tx);
    }
    for (const b of breakdown) for (const dep of b.dependsOn ?? []) {
      const a = created.get(b.repo);
      const d = created.get(dep);
      if (a && d) await tx.taskDependency.create({ data: { taskId: a, dependsOnId: d } });
    }
    await this.audit.log({ actorType: 'orchestrator', action: 'task.split_cross_repo', targetType: 'task', targetId: parent.id, projectId: parent.projectId, details: { children: [...created.entries()] } }, tx);
  }

  private async aggregateChildren(tx: Tx, parent: Task, children: Task[]) {
    const rev = await this.ensureRevision(tx, parent);
    const mrs = await tx.mergeRequest.findMany({ where: { taskId: { in: children.map((c) => c.id) } } });
    await tx.completionReport.create({
      data: {
        taskId: parent.id,
        revisionId: rev.id,
        kind: 'code',
        narrative: {
          summary: `Semua ${children.length} child task selesai.`,
          functionalChanges: children.map((c) => `TASK-${c.number}: ${c.title}`),
          reasons: ['Cross-repository task dipecah per repository.'],
          acceptanceCriteria: [],
          knownLimitations: [],
          deploymentNotes: 'Merge MR sesuai urutan dependency.',
          securityImpact: 'Lihat review masing-masing child task.',
          mergeRequests: mrs.map((m) => ({ url: m.url, branch: m.sourceBranch })),
        } as Prisma.InputJsonValue,
        gitFacts: { children: children.map((c) => c.id), changedFiles: 0 } as Prisma.InputJsonValue,
      },
    });
    // Each child already passed an independent review + MR gate; the parent gate only verifies that.
    const allReviewed = await tx.review.count({ where: { taskId: { in: children.map((c) => c.id) }, status: 'approved' } });
    await tx.review.create({
      data: {
        taskId: parent.id,
        revisionId: rev.id,
        status: allReviewed >= children.filter((c) => !c.canceledAt).length ? 'approved' : 'pending',
        verdict: 'approve',
        summary: `Parent gate: ${allReviewed}/${children.length} child review approved, ${mrs.length} MR tercatat.`,
        gate: { childrenDone: true, childReviewsApproved: allReviewed, mergeRequests: mrs.length } as Prisma.InputJsonValue,
        decidedBy: 'system',
      },
    });
  }
}
