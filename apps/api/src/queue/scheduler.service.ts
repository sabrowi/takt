import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Agent, Job, Lease, Prisma, TaskRun } from '@prisma/client';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AdapterCapabilities, AgentRole } from '@takt/shared';
import { PrismaService } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { PgListener } from '../events/pg-listener';
import { AgentsService } from '../agents/agents.service';
import { QuotaService } from '../quota/quota.service';
import { ManifestService } from '../registry/manifest.service';
import { RunnerService, SuspendedError, LeaseContext } from '../runner/runner.service';
import { OrchestratorService } from '../workflow/orchestrator.service';
import { WorkflowService, projectSettings } from '../workflow/workflow.service';
import { NotificationsService } from '../workflow/notifications.service';
import { ReportService } from '../runner/report.service';
import { config } from '../config';

const AGENT_JOBS = new Set(['plan', 'design', 'implement', 'answer', 'review']);

class FencedError extends Error {}

/**
 * Scheduler & Runner host (PRD §5): eligibility filtering, atomic reservation with lease + heartbeat +
 * fencing token, at-least-once redelivery with idempotency, crash recovery from expired leases.
 * A stale lease can never produce side effects: every side effect calls assertFenced() first.
 */
@Injectable()
export class SchedulerService implements OnModuleDestroy {
  private log = new Logger('Scheduler');
  readonly workerId = `${os.hostname()}-${process.pid}`;
  private running = new Map<string, { lease: Lease; run: TaskRun | null; fenced: boolean }>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;
  private wake = false;

  constructor(
    private prisma: PrismaService,
    private events: EventsService,
    private listener: PgListener,
    private agents: AgentsService,
    private quota: QuotaService,
    private manifests: ManifestService,
    private runner: RunnerService,
    private orchestrator: OrchestratorService,
    private workflow: WorkflowService,
    private notifications: NotificationsService,
    private reports: ReportService,
  ) {}

  async start() {
    await this.registerWorker();
    this.listener.on('hw_jobs', () => this.poke());
    this.listener.on('hw_control', (p) => void this.onControl(p));
    this.timer = setInterval(() => this.poke(), 3000);
    setInterval(() => void this.heartbeatWorker(), config.heartbeatMs).unref();
    setInterval(() => void this.gc(), 10 * 60_000).unref();
    this.poke();
    this.log.log(`worker ${this.workerId} started with ${config.workerSlots} slots`);
  }

  async onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.prisma.worker.update({ where: { id: this.workerId }, data: { status: 'offline' } }).catch(() => undefined);
  }

  private poke() {
    if (this.ticking) {
      this.wake = true;
      return;
    }
    void this.tick();
  }

  private async tick() {
    if (this.stopped) return;
    this.ticking = true;
    try {
      do {
        this.wake = false;
        await this.reclaimExpired();
        if (this.running.size >= config.workerSlots) break;
        const jobs = await this.prisma.job.findMany({ where: { status: 'queued', runAfter: { lte: new Date() } }, orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }], take: 25 });
        for (const job of jobs) {
          if (this.running.size >= config.workerSlots) break;
          const ctx = await this.tryLease(job).catch((e) => {
            this.log.warn(`lease ${job.kind}/${job.id.slice(0, 8)} failed: ${(e as Error).message}`);
            return null;
          });
          if (ctx) void this.runLeased(ctx);
        }
      } while (this.wake && !this.stopped);
    } finally {
      this.ticking = false;
    }
  }

  // ───────────────────────── eligibility + reservation ─────────────────────────

  private async pickAgent(job: Job) {
    const task = await this.prisma.task.findUniqueOrThrow({ where: { id: job.taskId! } });
    const role = job.role as AgentRole;
    const project = await this.prisma.project.findUniqueOrThrow({ where: { id: task.projectId } });
    const settings = projectSettings(project.settings);
    const projectActive = await this.prisma.lease.count({ where: { status: 'active', agentId: { not: null }, taskId: { in: (await this.prisma.task.findMany({ where: { projectId: task.projectId }, select: { id: true } })).map((t) => t.id) } } });
    if (projectActive >= settings.maxConcurrency) return { task, chosen: null, reasons: [{ kind: 'busy', text: `Project concurrency ${settings.maxConcurrency} penuh.` }] };
    if (settings.perTaskBudgetUsd != null) {
      const spent = (await this.prisma.taskRun.aggregate({ where: { taskId: task.id }, _sum: { costUsd: true } }))._sum.costUsd ?? 0;
      if (spent >= settings.perTaskBudgetUsd) return { task, chosen: null, reasons: [{ kind: 'budget', text: `Budget per task $${settings.perTaskBudgetUsd} tercapai ($${spent.toFixed(2)}).` }] };
    }
    const { list, pinnedStrict } = await this.agents.candidates(role, task);
    const reasons: Array<{ kind: string; text: string; retryAt?: Date | null }> = [];
    if (!list.length) reasons.push({ kind: 'unsupported', text: `Tidak ada agent terkonfigurasi untuk role ${role}.` });
    const repoIds = (await this.prisma.taskRepository.findMany({ where: { taskId: task.id } })).map((r) => r.repositoryId);
    // prefer a different agent than the developer for review (independent session; different provider when possible)
    let ordered = list;
    if (role === 'reviewer') {
      const dev = await this.prisma.taskRun.findFirst({ where: { taskId: task.id, role: 'developer', status: 'succeeded' }, orderBy: { createdAt: 'desc' } });
      if (dev) ordered = [...list.filter((c) => c.agent.id !== dev.agentId), ...list.filter((c) => c.agent.id === dev.agentId)];
    }
    for (const c of ordered) {
      const why = this.agents.unsupportedReason(c.agent);
      if (why) {
        reasons.push({ kind: 'unsupported', text: why });
        continue;
      }
      const caps = c.agent.capabilities as unknown as AdapterCapabilities;
      if (caps.roles && !caps.roles.includes(role)) {
        reasons.push({ kind: 'unsupported', text: `${c.agent.name} tidak mendukung role ${role}.` });
        continue;
      }
      if (c.modelId) {
        const m = await this.prisma.model.findUnique({ where: { agentId_modelId: { agentId: c.agent.id, modelId: c.modelId } } });
        if (!m || !m.enabled) {
          reasons.push({ kind: 'unsupported', text: `Model ${c.modelId} tidak tersedia untuk ${c.agent.name}.` });
          continue;
        }
      }
      const active = await this.prisma.lease.count({ where: { agentId: c.agent.id, status: 'active' } });
      if (active >= c.agent.maxConcurrency) {
        reasons.push({ kind: 'busy', text: `${c.agent.name} penuh (${active}/${c.agent.maxConcurrency}).` });
        continue;
      }
      const q = await this.quota.eligible(c.agent.quotaPoolId, task);
      if (!q.ok) {
        reasons.push({ kind: 'quota', text: `${c.agent.name}: ${q.reason}`, retryAt: q.retryAt });
        continue;
      }
      const caps2 = await this.manifests.resolve(task, role, c.agent, repoIds);
      if (!caps2.ok) {
        reasons.push({ kind: 'capability', text: `${c.agent.name}: ${caps2.missing.join('; ')}` });
        continue;
      }
      return { task, chosen: c, reasons };
    }
    if (pinnedStrict) reasons.push({ kind: 'pinned', text: 'Task dipin ke agent/model wajib; tidak ada fallback (override tidak diizinkan).' });
    return { task, chosen: null, reasons };
  }

  private async tryLease(job: Job): Promise<LeaseContext | null> {
    let agent: Agent | null = null;
    let modelId: string | null = null;
    let reserve = 0;
    if (job.taskId) {
      const t = await this.prisma.task.findUnique({ where: { id: job.taskId } });
      if (!t || t.canceledAt) {
        await this.prisma.job.update({ where: { id: job.id }, data: { status: 'canceled' } });
        return null;
      }
      if (AGENT_JOBS.has(job.kind)) {
        const live = await this.prisma.taskRun.count({ where: { taskId: t.id, status: { in: ['leased', 'running'] } } });
        if (live) return null;
        const pick = await this.pickAgent(job);
        if (!pick.chosen) {
          await this.deferNoCandidate(job, pick.task, pick.reasons);
          return null;
        }
        agent = pick.chosen.agent;
        modelId = pick.chosen.modelId;
        reserve = this.quota.reserveEstimate(pick.task.complexity);
      }
    }
    const ttl = config.leaseTtlMs;
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Job" WHERE id = ${job.id} AND status = 'queued' FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return null;
      const fencingToken = await this.prisma.nextFencingToken(tx);
      const lease = await tx.lease.create({ data: { jobId: job.id, taskId: job.taskId, workerId: this.workerId, mode: 'read', agentId: agent?.id ?? null, quotaPoolId: agent?.quotaPoolId ?? null, fencingToken, expiresAt: new Date(Date.now() + ttl), reservedEstimate: agent ? reserve : null } });
      await tx.job.update({ where: { id: job.id }, data: { status: 'leased', attempts: { increment: 1 }, waitReason: null } });
      let run: TaskRun | null = null;
      if (agent && job.taskId) {
        run = await tx.taskRun.create({ data: { taskId: job.taskId, revisionId: job.revisionId, jobId: job.id, role: job.role!, agentId: agent.id, modelId, workerId: this.workerId, status: 'leased', fencingToken, simulated: agent.runtime === 'simulator' } });
        await tx.lease.update({ where: { id: lease.id }, data: { runId: run.id } });
      }
      if (job.taskId) {
        const t = await tx.task.update({ where: { id: job.taskId }, data: { latestFencingToken: fencingToken, execState: agent ? 'leased' : undefined, substatus: agent ? undefined : undefined } });
        await this.events.emit({ type: 'run.leased', projectId: t.projectId, taskId: t.id, runId: run?.id, workerId: this.workerId, payload: { jobId: job.id, kind: job.kind, agentId: agent?.id ?? null, model: modelId, fencingToken: fencingToken.toString(), attempt: job.attempts + 1 } }, tx);
      }
      const entry = { lease, run, fenced: false };
      this.running.set(job.id, entry);
      const assertFenced = async () => {
        const l = await this.prisma.lease.findUnique({ where: { id: lease.id } });
        const t = job.taskId ? await this.prisma.task.findUnique({ where: { id: job.taskId }, select: { latestFencingToken: true, canceledAt: true } }) : null;
        if (!l || l.status !== 'active' || (t && t.latestFencingToken !== fencingToken)) {
          entry.fenced = true;
          throw new FencedError(`Lease ${lease.id.slice(0, 8)} sudah tidak berlaku (fencing token ${fencingToken}).`);
        }
        if (t?.canceledAt) throw Object.assign(new FencedError('Task dibatalkan.'), { taskCanceled: true });
      };
      const bindWorkspace = async (workspaceId: string, mode: 'read' | 'write') => {
        try {
          await this.prisma.lease.update({ where: { id: lease.id }, data: { workspaceId, mode } });
        } catch (e) {
          if ((e as { code?: string }).code === 'P2002') throw Object.assign(new Error('Workspace sedang dipakai writer lain.'), { errorClass: 'busy' });
          throw e;
        }
      };
      return { job: { ...job, attempts: job.attempts + 1 }, lease, run, agent, modelId, workerId: this.workerId, assertFenced, bindWorkspace } as LeaseContext;
    });
  }

  private async deferNoCandidate(job: Job, task: { id: string; projectId: string; column: string; execState: string; substatus: string | null }, reasons: Array<{ kind: string; text: string; retryAt?: Date | null }>) {
    const kinds = new Set(reasons.map((r) => r.kind));
    const text = reasons.map((r) => r.text).join(' · ').slice(0, 1000);
    let runAfter = new Date(Date.now() + 30_000);
    let execState = task.execState;
    let substatus = task.substatus;
    if (kinds.has('quota') && !kinds.has('capability')) {
      const retry = reasons.map((r) => r.retryAt).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0];
      // retry after the earliest reported reset, never aggressive polling
      runAfter = retry && retry.getTime() > Date.now() ? new Date(retry.getTime() + 15_000) : new Date(Date.now() + 120_000);
      execState = 'waiting_quota';
      substatus = task.column === 'BACKLOG' ? 'waiting_quota' : 'paused_quota';
    } else if (kinds.has('capability')) {
      runAfter = new Date(Date.now() + 120_000);
      substatus = 'waiting_capability';
    } else if (kinds.has('budget')) {
      runAfter = new Date(Date.now() + 15 * 60_000);
      substatus = 'paused_quota';
      execState = 'waiting_quota';
    } else if (kinds.size === 1 && kinds.has('busy')) {
      runAfter = new Date(Date.now() + 5000);
    } else {
      runAfter = new Date(Date.now() + 5 * 60_000);
    }
    const changed = job.waitReason !== text;
    await this.prisma.job.update({ where: { id: job.id }, data: { runAfter, waitReason: text } });
    if (task.execState !== execState || task.substatus !== substatus || changed) {
      await this.workflow.patch(task.id, { execState, substatus, phase: text.slice(0, 180) }, undefined, { waitReason: text, runAfter });
    }
  }

  // ───────────────────────── execution ─────────────────────────

  private async runLeased(ctx: LeaseContext) {
    const { job, lease, run } = ctx;
    const entry = this.running.get(job.id)!;
    const hb = setInterval(() => void this.heartbeat(ctx, entry), config.heartbeatMs);
    let outcome: 'done' | 'suspended' | 'retry' | 'failed' | 'canceled' | 'fenced' = 'done';
    try {
      await this.runner.execute(ctx);
    } catch (e) {
      const err = e as Error & { errorClass?: string; retryAt?: Date | null; final?: boolean; stopReason?: string; capability?: boolean; taskCanceled?: boolean };
      if (err.taskCanceled) {
        // the lease is still ours: a cancel ends the job, it is not a lost lease that someone else will redeliver
        outcome = 'canceled';
        await this.prisma.job.update({ where: { id: job.id }, data: { status: 'canceled', lastError: 'Task dibatalkan.' } });
      } else if (e instanceof SuspendedError) outcome = 'suspended';
      else if (e instanceof FencedError || entry.fenced || err.stopReason === 'lease_lost') outcome = 'fenced';
      else outcome = await this.handleFailure(ctx, err);
      if (outcome !== 'suspended' && outcome !== 'fenced') this.log.warn(`${job.kind} ${job.id.slice(0, 8)} → ${outcome}: ${(err.message ?? '').replace(/\s+/g, ' ').slice(-600)}`);
    } finally {
      clearInterval(hb);
      this.running.delete(job.id);
      if (outcome !== 'fenced') {
        await this.prisma.lease.updateMany({ where: { id: lease.id, status: 'active' }, data: { status: 'released', releasedAt: new Date() } });
        if (outcome === 'done' || outcome === 'suspended') await this.prisma.job.update({ where: { id: job.id }, data: { status: 'done', lastError: outcome === 'suspended' ? 'suspended for human input' : null } });
        if (run) {
          const r = await this.prisma.taskRun.findUnique({ where: { id: run.id } });
          if (r && ['leased', 'running'].includes(r.status)) await this.runner.finishRun(run.id, outcome === 'done' ? 'succeeded' : 'failed', outcome === 'done' ? null : 'run ended');
        }
      } else {
        await this.prisma.lease.updateMany({ where: { id: lease.id, status: 'active' }, data: { status: 'fenced', releasedAt: new Date() } });
      }
      if (run) this.cleanupSession(run.id);
      await this.heartbeatWorker();
      if (job.taskId && outcome !== 'fenced') {
        const t = await this.prisma.task.findUnique({ where: { id: job.taskId } });
        if (t && ['leased', 'running', 'retrying'].includes(t.execState) && outcome !== 'retry') await this.workflow.patch(t.id, { execState: outcome === 'failed' ? 'failed' : 'idle' });
        await this.orchestrator.advance(job.taskId);
      }
      this.poke();
    }
  }

  private async handleFailure(ctx: LeaseContext, err: Error & { errorClass?: string; retryAt?: Date | null; final?: boolean; stopReason?: string; capability?: boolean }): Promise<'retry' | 'failed' | 'canceled'> {
    const { job, agent } = ctx;
    const cls = err.capability ? 'capability' : (err.errorClass ?? 'unknown');
    const task = job.taskId ? await this.prisma.task.findUnique({ where: { id: job.taskId } }) : null;
    if (cls === 'stopped') {
      await this.prisma.job.update({ where: { id: job.id }, data: { status: 'canceled', lastError: err.message } });
      if (task && err.stopReason === 'pause') await this.workflow.patch(task.id, { execState: 'paused', phase: 'dijeda oleh user' });
      return 'canceled';
    }
    if (cls === 'quota' || cls === 'rate_limit') {
      // pool is now marked exhausted/limited → the next lease picks an eligible fallback or waits for reset
      if (agent?.quotaPoolId && !(await this.prisma.quotaBucket.count({ where: { poolId: agent.quotaPoolId, OR: [{ usedPct: { gte: 100 } }, { rawClassification: 'rejected' }] } }))) {
        await this.quota.observe(agent.quotaPoolId, [{ key: cls === 'quota' ? 'reactive' : 'rate_limit', label: cls === 'quota' ? 'Quota error (reactive)' : 'Rate limit (reactive)', usedPct: 100, resetAt: err.retryAt ?? new Date(Date.now() + (cls === 'rate_limit' ? 60_000 : 30 * 60_000)), source: 'reactive', confidence: 'medium', status: 'rejected', raw: cls }]);
      }
      await this.prisma.job.update({ where: { id: job.id }, data: { status: 'queued', runAfter: new Date(Date.now() + 2000), lastError: err.message.slice(0, 1000), attempts: { decrement: 1 } } });
      if (task) {
        await this.workflow.patch(task.id, { execState: 'retrying', substatus: task.column === 'BACKLOG' ? 'waiting_quota' : 'paused_quota', phase: `${agent?.name}: ${cls}; mencari fallback` });
        await this.events.emit({ type: 'quota.exhausted', projectId: task.projectId, taskId: task.id, runId: ctx.run?.id, payload: { agentId: agent?.id, poolId: agent?.quotaPoolId, retryAt: err.retryAt } });
      }
      return 'retry';
    }
    if (cls === 'auth') {
      if (agent?.quotaPoolId) {
        const pool = await this.prisma.quotaPool.findUnique({ where: { id: agent.quotaPoolId } });
        if (pool) await this.quota.markAccount(pool.accountId, 'auth_required');
      }
      await this.prisma.job.update({ where: { id: job.id }, data: { status: 'queued', runAfter: new Date(Date.now() + 5000), lastError: err.message.slice(0, 1000) } });
      return 'retry';
    }
    if (cls === 'capability' || cls === 'busy') {
      await this.prisma.job.update({ where: { id: job.id }, data: { status: 'queued', runAfter: new Date(Date.now() + 60_000), lastError: err.message.slice(0, 1000), attempts: { decrement: 1 } } });
      if (task) await this.workflow.patch(task.id, { execState: 'queued', substatus: cls === 'capability' ? 'waiting_capability' : task.substatus, phase: err.message.slice(0, 180) });
      return 'retry';
    }
    const final = err.final || job.attempts >= job.maxAttempts;
    if (final) {
      await this.prisma.job.update({ where: { id: job.id }, data: { status: 'dead', lastError: err.message.slice(0, 2000) } });
      if (task) {
        await this.workflow.patch(task.id, { execState: 'failed', phase: `Gagal setelah ${job.attempts} percobaan: ${err.message.slice(0, 160)}` });
        await this.notifications.notifyProject(undefined, task.projectId, { kind: 'failure', taskId: task.id, title: `Task gagal: TASK-${task.number}`, body: err.message.slice(0, 300), dedupeKey: `fail:${job.id}` });
      }
      return 'failed';
    }
    // exponential backoff + jitter for transient errors
    const delay = Math.min(10 * 60_000, 5000 * 2 ** (job.attempts - 1)) * (0.75 + Math.random() * 0.5);
    await this.prisma.job.update({ where: { id: job.id }, data: { status: 'queued', runAfter: new Date(Date.now() + delay), lastError: err.message.slice(0, 2000) } });
    if (task) await this.workflow.patch(task.id, { execState: 'retrying', phase: `retry ${job.attempts}/${job.maxAttempts} dalam ${Math.round(delay / 1000)}s (${cls})` });
    return 'retry';
  }

  private async heartbeat(ctx: LeaseContext, entry: { fenced: boolean }) {
    const res = await this.prisma.lease.updateMany({ where: { id: ctx.lease.id, status: 'active' }, data: { heartbeatAt: new Date(), expiresAt: new Date(Date.now() + config.leaseTtlMs) } });
    if (res.count === 0) {
      entry.fenced = true;
      if (ctx.run) await this.runner.stop(ctx.run.id, 'lease_lost');
      return;
    }
    if (ctx.run) {
      const r = await this.prisma.taskRun.findUnique({ where: { id: ctx.run.id }, select: { status: true } });
      if (r?.status === 'stop_requested') await this.runner.stop(ctx.run.id, 'stop');
      if (r?.status === 'pause_requested') await this.runner.stop(ctx.run.id, 'pause');
      const openQ = await this.prisma.question.count({ where: { runId: ctx.run.id, status: 'open' } });
      if (openQ > 0) await this.runner.stop(ctx.run.id, 'question');
    }
  }

  private async onControl(payload: string) {
    if (payload.startsWith('question:')) {
      const runId = payload.slice(9);
      if (this.runner.activeRunIds().includes(runId)) await this.runner.stop(runId, 'question');
      return;
    }
    if (payload.startsWith('checkpoint:')) {
      const runId = payload.slice(11);
      const entry = [...this.running.values()].find((e) => e.run?.id === runId);
      if (!entry?.run) return;
      const run = await this.prisma.taskRun.findUniqueOrThrow({ where: { id: runId } });
      const lease = await this.prisma.lease.findUnique({ where: { id: entry.lease.id } });
      const ws = lease?.workspaceId ? await this.prisma.workspace.findUnique({ where: { id: lease.workspaceId } }) : null;
      if (!ws || ws.kind !== 'worktree') return;
      const task = await this.prisma.task.findUniqueOrThrow({ where: { id: run.taskId } });
      const rev = run.revisionId ? await this.prisma.revision.findUnique({ where: { id: run.revisionId } }) : null;
      const steps = ((run.output as { progressSteps?: { stepsDone: string[]; stepsRemaining: string[] } } | null)?.progressSteps) ?? { stepsDone: [], stepsRemaining: [] };
      await this.reports.checkpoint(task, runId, rev, ws.path, true, 'manual', { done: steps.stepsDone, remaining: steps.stepsRemaining });
      return;
    }
    // generic: task id or 'revoke' → honour stop/pause requests for runs on this worker
    for (const e of this.running.values()) {
      if (!e.run) continue;
      const r = await this.prisma.taskRun.findUnique({ where: { id: e.run.id }, select: { status: true } });
      if (r?.status === 'stop_requested') await this.runner.stop(e.run.id, 'stop');
      else if (r?.status === 'pause_requested') await this.runner.stop(e.run.id, 'pause');
    }
  }

  /** Crash recovery: expired leases are fenced; their jobs are redelivered (at-least-once). */
  async reclaimExpired() {
    const expired = await this.prisma.lease.findMany({ where: { status: 'active', expiresAt: { lt: new Date() } }, take: 50 });
    for (const l of expired) {
      const updated = await this.prisma.lease.updateMany({ where: { id: l.id, status: 'active' }, data: { status: 'expired', releasedAt: new Date() } });
      if (!updated.count) continue;
      if (l.runId) await this.prisma.taskRun.updateMany({ where: { id: l.runId, status: { in: ['leased', 'running', 'stop_requested', 'pause_requested'] } }, data: { status: 'lost', endedAt: new Date(), errorClass: 'crash', error: `Lease kedaluwarsa (worker ${l.workerId} tidak mengirim heartbeat).` } });
      await this.prisma.job.updateMany({ where: { id: l.jobId, status: 'leased' }, data: { status: 'queued', runAfter: new Date(), lastError: 'lease expired — redelivered after worker failure' } });
      if (l.taskId) {
        const t = await this.prisma.task.findUnique({ where: { id: l.taskId } });
        if (t) {
          await this.workflow.patch(t.id, { execState: 'retrying', phase: 'recovering after worker failure' });
          await this.events.emit({ type: 'agent.failed', projectId: t.projectId, taskId: t.id, runId: l.runId, workerId: l.workerId, payload: { errorClass: 'crash', recovered: true, reason: 'lease expired' } });
        }
      }
      this.log.warn(`reclaimed expired lease ${l.id.slice(0, 8)} (job ${l.jobId.slice(0, 8)}, worker ${l.workerId})`);
    }
  }

  // ───────────────────────── worker registry + housekeeping ─────────────────────────

  private async registerWorker() {
    const runtimes = (await this.prisma.agent.findMany({ where: { enabled: true } })).map((a) => a.runtime);
    await this.prisma.worker.upsert({
      where: { id: this.workerId },
      update: { status: 'online', startedAt: new Date(), lastHeartbeatAt: new Date(), slots: config.workerSlots, activeRuns: 0 },
      create: { id: this.workerId, name: os.hostname(), host: os.hostname(), slots: config.workerSlots, capabilities: { runtimes, os: `${os.platform()} ${os.release()}`, cpus: os.cpus().length, memGb: Math.round(os.totalmem() / 1e9) } as Prisma.InputJsonValue, version: '0.1.0' },
    });
    await this.events.emit({ type: 'worker.status', workerId: this.workerId, payload: { status: 'online', slots: config.workerSlots } });
  }

  private async heartbeatWorker() {
    await this.prisma.worker.update({ where: { id: this.workerId }, data: { lastHeartbeatAt: new Date(), activeRuns: this.running.size, status: 'online' } }).catch(() => this.registerWorker());
    const stale = await this.prisma.worker.updateMany({ where: { status: 'online', lastHeartbeatAt: { lt: new Date(Date.now() - 60_000) }, id: { not: this.workerId } }, data: { status: 'offline' } });
    if (stale.count) await this.events.emit({ type: 'worker.status', payload: { offline: stale.count } });
    await this.events.emit({ type: 'worker.heartbeat', workerId: this.workerId, payload: { activeRuns: this.running.size, slots: config.workerSlots } });
  }

  /** Remove materialized credentials immediately after a run; keep logs. */
  private cleanupSession(runId: string) {
    const dir = path.join(config.dirs.sessions, runId);
    for (const f of ['claude-mcp.json', 'codex-home', 'hermes-home', 'agy-home', 'grok-home', 'grok-userhome', 'oc-home', 'oc-config', 'opencode.json', 'home', 'skills', 'claude-plugin']) {
      fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    }
  }

  /** Retention: purge old artifacts content and worktrees of finished tasks without active leases. */
  private async gc() {
    try {
      const purged = await (await import('../artifacts/artifacts.service')).ArtifactsService.prototype.purgeExpired.call({ prisma: this.prisma });
      void purged;
    } catch {
      /* optional */
    }
    const ret = ((await this.prisma.setting.findUnique({ where: { key: 'retention' } }))?.value ?? {}) as { worktreeDays?: number };
    const cutoff = new Date(Date.now() - Math.max(1, ret.worktreeDays ?? 7) * 86400_000);
    const done = await this.prisma.task.findMany({ where: { OR: [{ completedAt: { lt: cutoff } }, { canceledAt: { lt: cutoff } }] }, select: { id: true } });
    const wss = await this.prisma.workspace.findMany({ where: { taskId: { in: done.map((d) => d.id) }, status: 'active', kind: 'worktree' } });
    for (const w of wss) {
      const active = await this.prisma.lease.count({ where: { workspaceId: w.id, status: 'active' } });
      if (active || !w.repositoryId) continue;
      const repo = await this.prisma.repository.findUnique({ where: { id: w.repositoryId } });
      if (repo) {
        const { WorkspaceService } = await import('../runner/workspace.service');
        await WorkspaceService.prototype.removeWorktree.call({ prisma: this.prisma, log: this.log }, repo, w.path);
      }
    }
    for (const d of fs.readdirSync(config.dirs.sessions)) {
      const p = path.join(config.dirs.sessions, d);
      try {
        if (fs.statSync(p).isDirectory() && Date.now() - fs.statSync(p).mtimeMs > 3 * 86400_000) fs.rmSync(p, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}
