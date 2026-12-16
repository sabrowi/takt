import { Injectable, Logger } from '@nestjs/common';
import { Agent, CompletionReport, Job, Lease, Prisma, Repository, Revision, Task, TaskRun, TestResult } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { AgentRole, CompletionNarrative, PlanContent, ReviewOutput, WORKFLOWS, TaskType } from '@takt/shared';
import { PrismaService } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { AuditService } from '../audit/audit.service';
import { WorkflowService, projectSettings } from '../workflow/workflow.service';
import { OrchestratorService } from '../workflow/orchestrator.service';
import { QuestionsService } from '../workflow/questions.service';
import { NotificationsService } from '../workflow/notifications.service';
import { AgentsService } from '../agents/agents.service';
import { QuotaService } from '../quota/quota.service';
import { ManifestService } from '../registry/manifest.service';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { DataSourcesService } from '../datasources/datasources.service';
import { AuthService } from '../auth/auth.service';
import { TriageService } from '../workflow/triage.service';
import { MrService } from '../gitlab/mr.service';
import { WorkspaceService, PreparedWorkspace } from './workspace.service';
import { ReportService } from './report.service';
import { AdapterResult, AdapterStartOptions, AgentEvent, MaterializedMcp, RunningSession } from './adapters/types';
import { COMPLETION_SCHEMA, DESIGN_SCHEMA, PLAN_SCHEMA, REVIEW_SCHEMA, SYSTEM_BASE, answerPrompt, contextRefreshPrompt, designPrompt, implementPrompt, planPrompt, reviewPrompt } from './prompts';
import { CONTEXT_REFRESH, CONTEXT_SCHEMA, refreshNarrative } from '../projects/context-refresh';
import { ContextRefreshService } from '../projects/context-refresh.service';
import { stableHash } from '../common/crypto';
import { redact } from '../common/redact';
import { config } from '../config';
import { ensureDir } from '../common/git';

export interface LeaseContext {
  job: Job;
  lease: Lease;
  run: TaskRun | null;
  agent: Agent | null;
  modelId: string | null;
  workerId: string;
  assertFenced: () => Promise<void>;
  /** Called by the runner once the workspace is known so the lease records it (single-writer index). */
  bindWorkspace: (workspaceId: string, mode: 'read' | 'write') => Promise<void>;
}

const DEFAULT_ALLOWED = ['git status', 'git diff', 'git log', 'git show', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'pwd'];
const DEV_ALLOWED = ['npm test', 'npm run', 'pnpm test', 'pnpm run', 'yarn test', 'node', 'npx tsc', 'pytest', 'python -m pytest', 'go test', 'cargo test', 'mkdir', 'touch', 'cp', 'mv'];

const repoLine = (r: Repository) => `${r.name} (${r.kind}) · stack: ${r.stack.join(', ') || '-'} · target: ${r.targetBranch}`;

export class SuspendedError extends Error {}

/**
 * Runner: executes a leased job with the chosen adapter in an isolated workspace, streams normalized
 * events, checkpoints, collects facts, and hands control back to the orchestrator.
 */
@Injectable()
export class RunnerService {
  private log = new Logger('Runner');
  private sessions = new Map<string, RunningSession>(); // runId → session
  private stopReasons = new Map<string, string>();

  constructor(
    private prisma: PrismaService,
    private events: EventsService,
    private audit: AuditService,
    private workflow: WorkflowService,
    private orchestrator: OrchestratorService,
    private questions: QuestionsService,
    private notifications: NotificationsService,
    private agents: AgentsService,
    private quota: QuotaService,
    private manifests: ManifestService,
    private artifacts: ArtifactsService,
    private data: DataSourcesService,
    private auth: AuthService,
    private triageSvc: TriageService,
    private mr: MrService,
    private workspaces: WorkspaceService,
    private reports: ReportService,
    private contextRefresh: ContextRefreshService,
  ) {}

  activeRunIds() {
    return [...this.sessions.keys()];
  }

  /** Stop a running session (user stop/pause, revoke, fencing loss, question). */
  async stop(runId: string, reason: string) {
    this.stopReasons.set(runId, reason);
    const s = this.sessions.get(runId);
    if (s) await s.stop(reason);
  }

  async execute(ctx: LeaseContext): Promise<void> {
    const { job } = ctx;
    switch (job.kind) {
      case 'triage':
        return this.triage(ctx);
      case 'create_mr':
        return this.createMr(ctx);
      case 'plan':
      case 'design':
      case 'implement':
      case 'answer':
      case 'review':
        return this.agentJob(ctx);
      default:
        throw new Error(`Unknown job kind ${job.kind}`);
    }
  }

  // ───────────────────────────── triage (pluggable orchestrator) ─────────────────────────────

  private async triage(ctx: LeaseContext) {
    const task = await this.prisma.task.findUniqueOrThrow({ where: { id: ctx.job.taskId! }, include: { repositories: { include: { repository: true } } } });
    const explicit = ((task.triage as { explicit?: { type: boolean; priority: boolean } } | null)?.explicit ?? { type: false, priority: false }) as { type: boolean; priority: boolean };
    await this.events.emit({ type: 'agent.started', projectId: task.projectId, taskId: task.id, workerId: ctx.workerId, payload: { role: 'orchestrator', agentId: 'takt', phase: 'triage' } });
    const res = await this.triageSvc.triage(
      { id: task.id, number: task.number, projectId: task.projectId, title: task.title, description: task.description, type: task.type, priority: task.priority, repositories: task.repositories.map((r) => r.repository.name) },
      explicit,
    );
    await ctx.assertFenced();
    await this.prisma.task.update({
      where: { id: task.id },
      data: {
        type: res.type,
        priority: res.priority,
        uiRelated: task.uiRelated || res.uiRelated,
        complexity: res.complexity,
        triage: { ...res, explicit } as unknown as Prisma.InputJsonValue,
        version: { increment: 1 },
      },
    });
    const sourceLabel = res.agentId ? `${res.agentId}${res.modelId ? `/${res.modelId}` : ''}` : res.source;
    await this.events.emit({
      type: 'task.updated',
      projectId: task.projectId,
      taskId: task.id,
      payload: { triage: { type: res.type, priority: res.priority, complexity: res.complexity, uiRelated: res.uiRelated, source: res.source, agentId: res.agentId ?? null, modelId: res.modelId ?? null, rationale: res.rationale } },
    });
    await this.prisma.comment.create({
      data: {
        taskId: task.id,
        authorKind: 'orchestrator',
        body: `Triage (${sourceLabel}${res.durationMs ? `, ${res.durationMs} ms` : ''}): ${res.type} · ${res.priority} · ${res.complexity}${res.uiRelated ? ' · UI' : ''}. ${res.rationale}`,
      },
    });
    await this.audit.log({
      actorType: 'orchestrator',
      actorId: res.agentId ?? 'takt',
      action: 'task.triage',
      targetType: 'task',
      targetId: task.id,
      projectId: task.projectId,
      details: { type: res.type, priority: res.priority, complexity: res.complexity, source: res.source, agentId: res.agentId ?? null, modelId: res.modelId ?? null },
    });
    await this.events.emit({ type: 'agent.completed', projectId: task.projectId, taskId: task.id, workerId: ctx.workerId, payload: { role: 'orchestrator', agentId: res.agentId ?? 'takt', model: res.modelId ?? null, source: res.source, phase: 'triage' } });
  }

  // ───────────────────────────── MR (outbox) ─────────────────────────────

  private async createMr(ctx: LeaseContext) {
    try {
      const r = await this.mr.createForJob(ctx.job, ctx.assertFenced);
      this.log.log(`MR ${r.reused ? 'reconciled' : 'created'}: ${r.url}`);
    } catch (e) {
      // a 4xx from GitLab/GitHub (bad token, missing permission) will not fix itself by retrying
      const final = ctx.job.attempts + 1 >= ctx.job.maxAttempts || (e as { retryable?: boolean }).retryable === false || /belum dikonfigurasi|konflik|review harus diulang/.test((e as Error).message);
      await this.mr.markFailed(ctx.job, (e as Error).message, final);
      if (/konflik|review harus diulang/.test((e as Error).message)) {
        await this.rejectRevision(await this.prisma.task.findUniqueOrThrow({ where: { id: ctx.job.taskId! } }), (e as Error).message, 'scope');
        return;
      }
      throw Object.assign(e as Error, { final });
    }
  }

  // ───────────────────────────── agent jobs ─────────────────────────────

  private async agentJob(ctx: LeaseContext) {
    const { job, agent, run } = ctx;
    if (!agent || !run) throw new Error('Agent job tanpa agent/run.');
    const adapter = this.agents.adapterFor(agent)!;
    const role = job.role as AgentRole;
    let task = await this.prisma.task.findUniqueOrThrow({ where: { id: job.taskId! } });
    const project = await this.prisma.project.findUniqueOrThrow({ where: { id: task.projectId } });
    const repos = (await this.prisma.taskRepository.findMany({ where: { taskId: task.id }, include: { repository: true } })).map((r) => r.repository).filter((r) => !r.archivedAt);
    const revision = job.revisionId ? await this.prisma.revision.findUnique({ where: { id: job.revisionId } }) : task.currentRevisionId ? await this.prisma.revision.findUnique({ where: { id: task.currentRevisionId } }) : null;
    const sessionDir = ensureDir(path.join(config.dirs.sessions, run.id));
    const repo = repos[0] ?? null;

    // 1) workspace
    let ws: PreparedWorkspace | null = null;
    let cwd: string;
    // read-only checkouts of the task's other repositories, beside the working directory (plan / answer only)
    const otherRepos: PreparedWorkspace[] = [];
    if (job.kind === 'design') {
      cwd = ensureDir(path.join(config.dirs.designWork, `TASK-${task.number}`, `d${(job.payload as { designVersion?: number }).designVersion ?? 1}`));
      const w = await this.prisma.workspace.upsert({ where: { path: cwd }, update: { status: 'active' }, create: { projectId: task.projectId, taskId: task.id, kind: 'artifact', path: cwd } });
      await ctx.bindWorkspace(w.id, 'write');
    } else if (!repo) {
      cwd = ensureDir(path.join(sessionDir, 'scratch'));
      const w = await this.prisma.workspace.upsert({ where: { path: cwd }, update: {}, create: { projectId: task.projectId, taskId: task.id, kind: 'artifact', path: cwd } });
      await ctx.bindWorkspace(w.id, 'read');
    } else if (job.kind === 'implement') {
      if (repo.kind === 'local_dir' && !(await this.localDirPermitted(task))) {
        await this.prisma.$transaction(async (tx) => {
          const t = await this.workflow.lockTask(tx, task.id);
          await this.questions.ask(tx, t, { kind: 'approval_command', title: `Izinkan agent mengubah file di ${repo.localPath}?`, body: 'Workspace ini bukan repository Git, sehingga tidak ada MR. Snapshot backup akan dibuat sebelum perubahan.', options: ['Approve', 'Reject'], recommended: 'Approve', targetType: 'command', targetId: `write:${repo.localPath}`, requestingRole: role });
        });
        throw new SuspendedError('waiting for local_dir write permission');
      }
      ws = await this.workspaces.prepareTaskWorktree(task, repo, revision!);
      cwd = ws.path;
      await ctx.bindWorkspace(ws.workspaceId, 'write');
    } else if (job.kind === 'review') {
      const head = revision?.headSha ?? null;
      const rws = await this.workspaces.prepareDetached(task, repo, head, `review-r${revision?.number ?? 1}`);
      ws = rws;
      cwd = rws.path;
      if (rws.workspaceId) await ctx.bindWorkspace(rws.workspaceId, 'write');
    } else {
      const rws = await this.workspaces.prepareDetached(task, repo, task.branchName && revision?.headSha ? revision.headSha : null, job.kind);
      ws = rws;
      cwd = rws.path;
      if (rws.workspaceId) await ctx.bindWorkspace(rws.workspaceId, 'read');
      // a cross-repo plan (repoBreakdown) or answer must see the code of every repository, not only the first one
      for (const other of repos.slice(1)) otherRepos.push(await this.workspaces.prepareDetached(task, other, null, job.kind));
    }
    await ctx.assertFenced();

    // 2) capabilities → immutable manifest → materialize
    const resolved = await this.manifests.resolve(task, role, agent, repos.map((r) => r.id));
    if (!resolved.ok) throw Object.assign(new Error(`Mandatory capability tidak tersedia: ${resolved.missing.join('; ')}`), { capability: true });
    const baseTools = ['get_task_context', 'request_human_input', 'publish_artifact', 'save_checkpoint', 'report_completion'];
    // the reviewer of a data request may re-run read-only queries to check the analyst's numbers
    const reviewsData = role === 'reviewer' && job.kind === 'review' && !!revision && (await this.prisma.completionReport.count({ where: { revisionId: revision.id, kind: 'data' } })) > 0;
    const tools = role === 'data_analyst' ? ['*'] : reviewsData ? [...baseTools, 'query_data_source'] : baseTools;
    const token = this.auth.signSessionToken({ runId: run.id, taskId: task.id, projectId: task.projectId, role, agentId: agent.id, tools });
    const internal: MaterializedMcp = {
      name: 'takt-workspace',
      transport: 'stdio',
      command: process.execPath,
      args: [path.join(__dirname, '..', 'mcp', 'takt-mcp.js')],
      env: { HW_API_URL: config.publicApiUrl, HW_SESSION_TOKEN: token, HW_SESSION_ROLE: role, HW_SESSION_DATA_TOOLS: reviewsData ? 'query' : '' },
      tools: ['*'],
    };
    const mat = await this.manifests.materialize(sessionDir, resolved, internal);
    const skillsPrep = adapter.prepareSkills(path.join(sessionDir, 'prep'), []); // capability probe only
    const caps = (agent.capabilities ?? {}) as { skillFormat?: string };
    const skillsMode = mat.skills.length ? (caps.skillFormat === 'native' ? 'native' : 'prompt_injection') : 'none';
    const degraded: string[] = [];
    if (skillsMode === 'prompt_injection') degraded.push('skills:prompt_injection');
    void skillsPrep;
    const contextDocs = (await this.prisma.contextDoc.findMany({ where: { projectId: task.projectId } })).filter((d) => d.content.trim());
    const manifest = await this.manifests.snapshot(run.id, resolved, {
      config: { project: projectSettings(project.settings), repository: repo ? { id: repo.id, commands: repo.commands, protectedPaths: repo.protectedPaths, allowedCommands: repo.allowedCommands } : null, model: ctx.modelId, role },
      contextFiles: contextDocs.map((d) => `${d.name}@v${d.version}`),
      adapterModes: { skills: skillsMode, mcp: mat.mcp.map((m) => m.name), runtime: agent.runtime },
    });
    await this.prisma.taskRun.update({ where: { id: run.id }, data: { manifestId: manifest.id, degraded: degraded as unknown as Prisma.InputJsonValue } });

    // 3) prompt
    const answers = (await this.prisma.question.findMany({ where: { taskId: task.id, status: 'answered', kind: { in: ['clarification', 'scope_change'] } }, orderBy: { answeredAt: 'asc' } })).map((q) => ({ question: q.title, answer: q.answer }));
    const plan = (await this.prisma.plan.findFirst({ where: { taskId: task.id, status: 'approved' }, orderBy: { version: 'desc' } }))?.content as unknown as PlanContent | null;
    const common = {
      taskKey: `TASK-${task.number}`,
      title: task.title,
      description: task.description,
      type: task.type,
      repoSummary: repo
        ? [
            `${repoLine(repo)}${otherRepos.length ? ' — working directory' : ''}`,
            ...otherRepos.map((o) => `${repoLine(o.repo)} — read-only checkout at ${o.path}`),
          ].join('\n')
        : '',
      contextDocs: contextDocs.map((d) => ({ name: d.name, content: d.content })),
      answers,
      skillsAddendum: skillsMode === 'prompt_injection' ? mat.skills.map((s) => `### ${s.slug}\n${s.body.slice(0, 6000)}`).join('\n\n') : mat.skills.length ? `Skills tersedia: ${mat.skills.map((s) => s.slug).join(', ')}` : '',
    };
    const readOnly = !(job.kind === 'implement' || job.kind === 'design');
    const allowedCommands = [...DEFAULT_ALLOWED, ...(readOnly ? [] : DEV_ALLOWED), ...(repo?.allowedCommands ?? [])];
    let prompt = '';
    let schema: Record<string, unknown> = COMPLETION_SCHEMA;
    let designPath: string | null = null;
    if (task.approvedDesignVersionId && (job.kind === 'implement' || job.kind === 'review')) {
      const { abs } = await this.artifacts.filePath(task.approvedDesignVersionId);
      designPath = path.dirname(abs);
    }
    const structuredContext: Record<string, unknown> = { acceptanceCriteria: plan?.acceptanceCriteria ?? [] };
    let resumeRef: string | null = null;
    let reviewData: { report: CompletionReport | null; tests: TestResult[] } | null = null;

    switch (job.kind) {
      case 'plan':
        prompt = planPrompt({ ...common, feedback: (job.payload as { feedback?: string }).feedback ?? null, repos: repos.map((r) => r.name) });
        schema = PLAN_SCHEMA;
        break;
      case 'design':
        prompt = designPrompt({ ...common, plan, feedback: (job.payload as { feedback?: string }).feedback ?? null });
        schema = DESIGN_SCHEMA;
        break;
      case 'implement': {
        const openFindings = revision ? await this.prisma.finding.findMany({ where: { taskId: task.id, status: 'open', revisionId: { not: revision.id } } }) : [];
        const cp = await this.prisma.checkpoint.findFirst({ where: { taskId: task.id, revisionId: revision?.id }, orderBy: { seq: 'desc' } });
        const prevRun = await this.prisma.taskRun.findFirst({ where: { taskId: task.id, revisionId: revision?.id, role: 'developer', status: { in: ['suspended', 'stopped', 'failed', 'lost'] }, id: { not: run.id } }, orderBy: { createdAt: 'desc' } });
        // native resume only for the same runtime after a human answer; otherwise portable checkpoint handover
        if (prevRun?.sessionRef && prevRun.agentId === agent.id && prevRun.status === 'suspended' && (agent.capabilities as { resume?: string }).resume === 'native') resumeRef = prevRun.sessionRef;
        if (cp?.headSha && ws?.isGit) {
          const handover = prevRun && prevRun.agentId !== agent.id;
          await this.ensureCheckpointApplied(ws.path, cp.headSha);
          if (handover) await this.events.emit({ type: 'agent.handover', projectId: task.projectId, taskId: task.id, runId: run.id, payload: { from: prevRun!.agentId, to: agent.id, checkpointSeq: cp.seq, reason: prevRun!.errorClass ?? prevRun!.status } });
        }
        prompt = implementPrompt({
          ...common,
          plan,
          designPath,
          revision: revision?.number ?? 1,
          findings: openFindings.map((f) => `- [${f.severity}${f.blocking ? ', blocking' : ''}] ${f.file ?? ''}${f.line ? `:${f.line}` : ''} ${f.title}: ${f.evidence}${f.suggestedFix ? ` → ${f.suggestedFix}` : ''}`).join('\n'),
          checkpoint: cp ? `Checkpoint #${cp.seq} (${cp.reason}) diterapkan ke worktree. Langkah selesai: ${JSON.stringify(cp.stepsDone)}. Sisa: ${JSON.stringify(cp.stepsRemaining)}. File berubah: ${JSON.stringify((cp.diffStat as { files?: string[] }).files ?? [])}` : '',
          protectedPaths: repo?.protectedPaths ?? [],
          allowedCommands,
          commands: (repo?.commands ?? {}) as Record<string, string>,
        });
        if (resumeRef) prompt = `Jawaban manusia atas pertanyaan Anda:\n${answers.map((a) => `- ${a.question}: ${JSON.stringify(a.answer)}`).join('\n')}\n\nLanjutkan pekerjaan dan kembalikan completion JSON.`;
        break;
      }
      case 'answer':
        if (task.purpose === CONTEXT_REFRESH) {
          const docs = await this.prisma.contextDoc.findMany({ where: { projectId: task.projectId }, orderBy: { name: 'asc' }, select: { name: true, version: true, content: true } });
          prompt = contextRefreshPrompt({ ...common, docs: docs.map((d) => ({ name: d.name, version: d.version, empty: !d.content.trim() })) });
          schema = CONTEXT_SCHEMA;
        } else prompt = answerPrompt({ ...common, role, plan });
        break;
      case 'review': {
        const report = revision ? await this.prisma.completionReport.findUnique({ where: { revisionId: revision.id } }) : null;
        const tests = revision ? await this.prisma.testResult.findMany({ where: { revisionId: revision.id } }) : [];
        reviewData = { report, tests };
        const facts = (report?.gitFacts ?? {}) as { diffStat?: string; diffArtifactVersionId?: string; files?: Array<{ path: string }> };
        const diff = facts.diffArtifactVersionId ? (await this.artifacts.readText(facts.diffArtifactVersionId, 120_000)) : '';
        structuredContext.testResults = tests.map((t) => ({ name: t.name, status: t.status }));
        structuredContext.changedFiles = (facts.files ?? []).map((f) => f.path);
        prompt = reviewPrompt({
          ...common,
          plan,
          acceptanceCriteria: plan?.acceptanceCriteria ?? [],
          diffStat: facts.diffStat ?? '',
          diff,
          tests: tests.map((t) => `- ${t.name} (${t.source}): ${t.status}${t.exitCode != null ? ` exit ${t.exitCode}` : ''}${t.command ? ` \`${t.command}\`` : ''}`).join('\n'),
          narrative: JSON.stringify(report?.narrative ?? {}, null, 2).slice(0, 20000),
          reportKind: report?.kind ?? 'code',
          designPath,
          dataEvidence: report?.kind === 'data' && report.runId ? await this.data.evidenceForRun(report.runId) : '',
          dataSources: report?.kind === 'data' ? (await this.prisma.dataSource.findMany({ where: { projectId: task.projectId, enabled: true }, select: { name: true } })).map((d) => d.name) : [],
        });
        schema = REVIEW_SCHEMA;
        break;
      }
    }

    // 4) run the agent
    await this.prisma.taskRun.update({ where: { id: run.id }, data: { status: 'running', startedAt: new Date(), phase: job.kind } });
    await this.workflow.patch(task.id, { execState: 'running', phase: `${job.kind} · ${agent.name}${ctx.modelId ? ` (${ctx.modelId})` : ''}`, progressDone: null, progressTotal: null });
    await this.events.emit({ type: 'agent.started', projectId: task.projectId, taskId: task.id, runId: run.id, workerId: ctx.workerId, payload: { role, agentId: agent.id, model: ctx.modelId, kind: job.kind, simulated: agent.runtime === 'simulator', resume: !!resumeRef, skills: mat.skills.map((s) => s.slug), mcp: mat.mcp.map((m) => m.name) } });

    const isFirstAttempt = (await this.prisma.taskRun.count({ where: { taskId: task.id, role, revisionId: revision?.id ?? undefined } })) <= 1;
    const opts: AdapterStartOptions & { structuredContext?: Record<string, unknown> } = {
      runId: run.id,
      role,
      modelId: ctx.modelId,
      cwd,
      prompt,
      systemPrompt: SYSTEM_BASE,
      readOnly,
      allowedCommands,
      sessionDir,
      mcp: mat.mcp,
      skills: mat.skills,
      outputSchema: schema,
      resumeSessionRef: resumeRef,
      addDirs: [...(designPath ? [designPath] : []), ...otherRepos.map((o) => o.path)],
      timeoutMs: ((repo?.resourceLimits as { timeoutMin?: number })?.timeoutMin ?? 30) * 60_000,
      limits: repo?.resourceLimits as { cpuPercent?: number; memoryMb?: number },
      structuredContext,
      hooks: {
        isFirstAttempt,
        revisionNumber: revision?.number ?? 1,
        taskKey: `TASK-${task.number}`,
        taskTitle: task.title,
        taskDescription: task.description,
        requestHumanInput: async (q) => {
          const created = await this.prisma.$transaction(async (tx) => {
            const t = await this.workflow.lockTask(tx, task.id);
            const qq = await this.questions.ask(tx, t, { kind: 'clarification', title: q.title, body: q.body, options: q.options, recommended: q.recommended, requestingRole: role, runId: run.id });
            await this.events.emit({ type: 'agent.question', projectId: task.projectId, taskId: task.id, runId: run.id, payload: { questionId: qq.id, title: q.title } }, tx);
            return qq;
          });
          return { questionId: created.id };
        },
        exportData: async (q: { dataSourceName: string; sql: string; format: 'csv' | 'json' | 'xlsx' }) => {
          const ds = await this.data.byName(task.projectId, q.dataSourceName);
          return this.data.exportQuery(ds, q.sql, q.format, { taskId: task.id, projectId: task.projectId, runId: run.id, actor: { type: 'agent', id: agent.id } });
        },
      } as AdapterStartOptions['hooks'] & { exportData: unknown },
    };

    let lastProgress = 0;
    const onEvent = (e: AgentEvent) => void this.onAgentEvent(task, run, agent, ctx, e, (p) => (lastProgress = p));
    const session = resumeRef ? adapter.resume({ ...opts, resumeSessionRef: resumeRef }, onEvent) : adapter.start(opts, onEvent);
    this.sessions.set(run.id, session);
    let result: AdapterResult;
    const softCheckpointTimer = ws?.isGit && job.kind === 'implement' ? setInterval(() => void this.reports.checkpoint(task, run.id, revision, ws!.path, true, 'periodic').catch(() => undefined), 5 * 60_000) : null;
    try {
      result = await session.done;
    } finally {
      this.sessions.delete(run.id);
      if (softCheckpointTimer) clearInterval(softCheckpointTimer);
    }
    void lastProgress;
    const stopReason = this.stopReasons.get(run.id);
    this.stopReasons.delete(run.id);
    task = await this.prisma.task.findUniqueOrThrow({ where: { id: task.id } });

    // 5) usage + quota telemetry
    await this.quota.recordUsage({ poolId: agent.quotaPoolId, agentId: agent.id, runId: run.id, taskId: task.id, usage: result.usage, costUsd: result.costUsd, costKind: result.costKind, source: 'direct' });
    if (result.quota.length) await this.quota.observe(agent.quotaPoolId, result.quota, { agentId: agent.id, runId: run.id, taskId: task.id, projectId: task.projectId });
    await this.prisma.agentSession.upsert({ where: { runId: run.id }, update: { vendorSessionId: result.sessionRef, lastActiveAt: new Date() }, create: { runId: run.id, agentId: agent.id, vendorSessionId: result.sessionRef, resumable: (agent.capabilities as { resume?: string }).resume === 'native' } });
    const rawLog = path.join(sessionDir, 'agent-stream.jsonl');
    let logArtifactId: string | null = null;
    if (fs.existsSync(rawLog)) {
      const { version } = await this.artifacts.storeContent({ projectId: task.projectId, taskId: task.id, stage: task.column, name: `run-${run.id.slice(0, 8)}-${role}.jsonl`, kind: 'log', content: fs.readFileSync(rawLog), createdByType: 'system', runId: run.id });
      logArtifactId = version.id;
    }
    await this.prisma.taskRun.update({ where: { id: run.id }, data: { sessionRef: result.sessionRef, usage: (result.usage ?? undefined) as Prisma.InputJsonValue, costUsd: result.costUsd, exitCode: result.exitCode, logArtifactId, degraded: [...new Set([...degraded, ...result.degraded])] as unknown as Prisma.InputJsonValue } });

    // 6) suspended for a human question → checkpoint, release slot, wait
    const openQ = await this.prisma.question.count({ where: { taskId: task.id, runId: run.id, status: 'open' } });
    if (result.suspendedForQuestion || openQ > 0 || stopReason === 'question') {
      if (ws?.isGit && job.kind === 'implement') await this.reports.checkpoint(task, run.id, revision, ws.path, true, 'suspend', this.stepsFrom(result));
      await this.finishRun(run.id, 'suspended', null);
      await this.events.emit({ type: 'agent.stopped', projectId: task.projectId, taskId: task.id, runId: run.id, payload: { reason: 'waiting_for_human', resumable: !!result.sessionRef } });
      throw new SuspendedError('suspended for human input');
    }

    // 7) failures → checkpoint and let the scheduler decide (retry / fallback / pause)
    if (result.errorClass || result.exitCode !== 0 || stopReason) {
      if (ws?.isGit && job.kind === 'implement') await this.reports.checkpoint(task, run.id, revision, ws.path, true, result.errorClass === 'quota' ? 'quota' : 'run_end', this.stepsFrom(result));
      const status = stopReason ? 'stopped' : 'failed';
      await this.finishRun(run.id, status, result.error ?? stopReason ?? 'unknown error', result.errorClass ?? (stopReason ? 'stopped' : 'unknown'));
      await this.events.emit({ type: stopReason ? 'agent.stopped' : 'agent.failed', projectId: task.projectId, taskId: task.id, runId: run.id, payload: { errorClass: result.errorClass, error: result.error?.slice(0, 500), reason: stopReason } });
      throw Object.assign(new Error(result.error ?? stopReason ?? 'agent failed'), { errorClass: result.errorClass ?? (stopReason ? 'stopped' : 'unknown'), retryAt: result.retryAt, stopReason });
    }

    // 8) success → persist outputs per job kind
    await ctx.assertFenced();
    const out = (result.structuredOutput ?? (run.output as { narrativeDraft?: unknown } | null)?.narrativeDraft ?? null) as Record<string, unknown> | null;
    if (!out) {
      await this.finishRun(run.id, 'failed', 'Agent tidak mengembalikan structured output.', 'policy');
      throw Object.assign(new Error('Agent tidak mengembalikan structured output yang valid.'), { errorClass: 'policy' });
    }
    await this.prisma.taskRun.update({ where: { id: run.id }, data: { output: redactJson(out) as Prisma.InputJsonValue } });
    switch (job.kind) {
      case 'plan':
        await this.savePlan(task, run, out as unknown as PlanContent, (job.payload as { planVersion?: number }).planVersion ?? 1);
        break;
      case 'design':
        await this.saveDesign(task, run, cwd, out as { summary: string; entryFile?: string });
        break;
      case 'implement':
        await this.completeImplementation(task, revision!, run, agent, ctx, ws!, out as unknown as CompletionNarrative);
        break;
      case 'answer':
        if (task.purpose === CONTEXT_REFRESH) {
          const parsed = await this.contextRefresh.saveFromRun(task, run.id, out);
          if (!parsed) {
            await this.finishRun(run.id, 'failed', 'Agent tidak mengembalikan daftar dokumen context (docs).', 'policy');
            throw Object.assign(new Error('Agent tidak mengembalikan daftar dokumen context (docs).'), { errorClass: 'policy' });
          }
          await this.completeAnswer(task, run, agent, ctx, refreshNarrative(parsed) as CompletionNarrative, role);
        } else await this.completeAnswer(task, run, agent, ctx, out as unknown as CompletionNarrative, role);
        break;
      case 'review':
        await this.completeReview(task, revision!, run, agent, ctx, ws, out as unknown as ReviewOutput, reviewData!);
        break;
    }
    await this.finishRun(run.id, 'succeeded', null);
    await this.events.emit({ type: 'agent.completed', projectId: task.projectId, taskId: task.id, runId: run.id, payload: { role, agentId: agent.id, kind: job.kind, costUsd: result.costUsd, usage: result.usage } });
  }

  private stepsFrom(result: AdapterResult) {
    const o = (result.structuredOutput ?? {}) as { stepsDone?: string[]; stepsRemaining?: string[] };
    return { done: o.stepsDone ?? [], remaining: o.stepsRemaining ?? [] };
  }

  async finishRun(runId: string, status: string, error: string | null, errorClass?: string) {
    await this.prisma.taskRun.update({ where: { id: runId }, data: { status, endedAt: new Date(), error: error ? redact(error).slice(0, 4000) : null, errorClass: errorClass ?? null } });
  }

  private async localDirPermitted(task: Task) {
    return (await this.prisma.approval.count({ where: { taskId: task.id, targetType: 'command', decision: 'approved', targetId: { startsWith: 'write:' } } })) > 0;
  }

  private async ensureCheckpointApplied(wsPath: string, cpHead: string) {
    // if the worktree is clean but the checkpoint has changes (fresh worker / handover), restore them
    const { gitOut } = await import('../common/git');
    const dirty = (await gitOut(wsPath, ['status', '--porcelain'])).length > 0;
    const head = await gitOut(wsPath, ['rev-parse', 'HEAD']);
    const cpParent = await gitOut(wsPath, ['rev-parse', `${cpHead}^`]).catch(() => '');
    if (!dirty && cpParent === head) await this.reports.restoreCheckpoint(wsPath, cpHead);
  }

  private lastPersist = new Map<string, number>();

  private async onAgentEvent(task: Task, run: TaskRun, agent: Agent, ctx: LeaseContext, e: AgentEvent, setProgress: (n: number) => void) {
    const map: Record<string, string> = {
      started: 'agent.started',
      message: 'agent.message',
      'file.reading': 'agent.file.reading',
      'file.editing': 'agent.file.editing',
      'command.running': 'agent.command.running',
      'command.finished': 'agent.command.finished',
      tool: 'agent.tool',
      usage: 'agent.usage',
      quota: 'quota.observed',
      unknown: 'agent.activity.unknown',
    };
    if (e.kind === 'thinking') {
      // activity only; reasoning content is private and never persisted
      const last = this.lastPersist.get(run.id) ?? 0;
      if (Date.now() - last < 5000) return;
      this.lastPersist.set(run.id, Date.now());
      await this.events.emit({ type: 'agent.activity.unknown', projectId: task.projectId, taskId: task.id, runId: run.id, workerId: ctx.workerId, payload: { agentId: agent.id, activity: 'thinking' } });
      return;
    }
    if (e.kind === 'progress') {
      const done = Number(e.data.done ?? 0);
      const total = Number(e.data.total ?? 0);
      setProgress(done);
      await this.prisma.taskRun.update({ where: { id: run.id }, data: { progressDone: done, progressTotal: total } });
      await this.prisma.task.update({ where: { id: task.id }, data: { progressDone: done, progressTotal: total } });
      await this.events.emit({ type: 'task.updated', projectId: task.projectId, taskId: task.id, runId: run.id, payload: { progressDone: done, progressTotal: total, current: e.data.current ?? null } });
      return;
    }
    if (e.kind === 'quota') return; // persisted after the run via QuotaService.observe
    if (e.kind === 'started' && e.data.sessionRef) await this.prisma.taskRun.update({ where: { id: run.id }, data: { sessionRef: String(e.data.sessionRef) } });
    await this.events.emit({ type: map[e.kind] ?? 'agent.activity.unknown', projectId: task.projectId, taskId: task.id, runId: run.id, workerId: ctx.workerId, payload: { ...e.data, agentId: agent.id } });
  }

  // ───────────────────────────── outputs ─────────────────────────────

  private async savePlan(task: Task, run: TaskRun, content: PlanContent, version: number) {
    const project = await this.prisma.project.findUniqueOrThrow({ where: { id: task.projectId } });
    const settings = projectSettings(project.settings);
    const plan = normalizePlan(content);
    const blocking = plan.questions.filter((q) => q.blocking);
    await this.prisma.$transaction(async (tx) => {
      const t = await this.workflow.lockTask(tx, task.id);
      const status = blocking.length ? 'draft' : settings.planApprovalMode === 'auto' ? 'approved' : 'pending_approval';
      const p = await tx.plan.upsert({
        where: { taskId_version: { taskId: task.id, version } },
        update: {},
        create: { taskId: task.id, version, status, content: plan as unknown as Prisma.InputJsonValue, createdByRunId: run.id, approvedAt: status === 'approved' ? new Date() : null },
      });
      if (status === 'approved') await tx.plan.updateMany({ where: { taskId: task.id, status: 'approved', id: { not: p.id } }, data: { status: 'superseded' } });
      if (plan.uiRelated && !t.uiRelated) await tx.task.update({ where: { id: task.id }, data: { uiRelated: true } });
      await this.events.emit({ type: 'plan.created', projectId: task.projectId, taskId: task.id, runId: run.id, payload: { planId: p.id, version, status, steps: plan.steps.length, criteria: plan.acceptanceCriteria.length, questions: plan.questions.length } }, tx);
      await this.workflow.patch(task.id, { execState: 'idle', phase: null }, tx);
      const fresh = await tx.task.findUniqueOrThrow({ where: { id: task.id } });
      for (const q of blocking) {
        await this.questions.ask(tx, fresh, { kind: 'clarification', title: q.question.slice(0, 300), options: q.options ?? [], recommended: q.recommended, requestingRole: 'planner', runId: run.id });
      }
      if (!blocking.length && status === 'pending_approval') {
        await this.questions.ask(tx, fresh, { kind: 'approval_plan', title: `Setujui plan v${version}: ${task.title}`.slice(0, 300), body: plan.objective, options: ['Approve', 'Request revision', 'Reject'], recommended: 'Approve', allowFreeText: true, requestingRole: 'planner', targetType: 'plan', targetId: p.id, targetHash: stableHash(p.content) });
      }
    });
  }

  private async saveDesign(task: Task, run: TaskRun, dir: string, out: { summary: string; entryFile?: string }) {
    const entry = out.entryFile && fs.existsSync(path.join(dir, out.entryFile)) ? out.entryFile : 'index.html';
    if (!fs.existsSync(path.join(dir, entry))) throw Object.assign(new Error('Designer tidak menghasilkan index.html.'), { errorClass: 'policy' });
    const { version } = await this.artifacts.storeBundle({ projectId: task.projectId, taskId: task.id, stage: 'design', name: 'prototype', kind: 'html_bundle', dir, entryFile: entry, createdByType: 'agent', createdById: run.agentId, runId: run.id, metadata: { summary: out.summary }, approvalStatus: 'pending' });
    const shots = await this.screenshots(task, version.id, dir, entry);
    await this.prisma.$transaction(async (tx) => {
      const t = await this.workflow.lockTask(tx, task.id);
      await this.workflow.patch(task.id, { execState: 'idle', phase: null, substatus: 'awaiting_design_approval' }, tx);
      await this.questions.ask(tx, t, {
        kind: 'approval_design',
        title: `Setujui desain v${version.version}: ${task.title}`.slice(0, 300),
        body: out.summary,
        options: ['Approve', 'Request revision', 'Reject'],
        recommended: 'Approve',
        attachments: [{ artifactVersionId: version.id, kind: 'html_bundle' }, ...shots.map((s) => ({ artifactVersionId: s, kind: 'image' }))],
        requestingRole: 'designer',
        runId: run.id,
        targetType: 'artifact_version',
        targetId: version.id,
        targetHash: version.checksum,
      });
    });
  }

  /** Desktop + mobile screenshots of the prototype in an isolated headless browser (no network). */
  private async screenshots(task: Task, versionId: string, dir: string, entry: string): Promise<string[]> {
    try {
      const { chromium } = await import('playwright-core');
      const exe = process.env.HW_CHROMIUM_PATH;
      const browser = await chromium.launch({ headless: true, executablePath: exe || undefined, args: ['--no-sandbox'] });
      const out: string[] = [];
      try {
        for (const [label, viewport] of [['desktop', { width: 1366, height: 860 }], ['mobile', { width: 390, height: 844 }]] as const) {
          const ctx = await browser.newContext({ viewport, offline: true, javaScriptEnabled: true });
          const page = await ctx.newPage();
          await page.route('**/*', (r) => (r.request().url().startsWith('file://') ? r.continue() : r.abort()));
          await page.goto(`file://${path.join(dir, entry)}`, { waitUntil: 'load', timeout: 15000 });
          const buf = await page.screenshot({ fullPage: true });
          const { version } = await this.artifacts.storeContent({ projectId: task.projectId, taskId: task.id, stage: 'design', name: `prototype-${label}.png`, kind: 'image', content: buf, createdByType: 'system', metadata: { prototypeVersionId: versionId, viewport } });
          out.push(version.id);
          await ctx.close();
        }
      } finally {
        await browser.close();
      }
      return out;
    } catch (e) {
      this.log.warn(`screenshot skipped: ${(e as Error).message}`);
      return [];
    }
  }

  private async completeImplementation(task: Task, revision: Revision, run: TaskRun, agent: Agent, ctx: LeaseContext, ws: PreparedWorkspace, narrative: CompletionNarrative) {
    await this.workflow.patch(task.id, { phase: 'collecting facts (git, tests)' });
    let facts: Record<string, unknown> = {};
    let fileChanges: Array<{ path: string; oldPath?: string; status: string; additions: number; deletions: number }> = [];
    let headShaValue: string | null = null;
    const repo = ws.repo;
    if (ws.isGit) {
      await this.reports.checkpoint(task, run.id, revision, ws.path, true, 'run_end', { done: narrative.stepsDone ?? [], remaining: narrative.stepsRemaining ?? [] });
      await ctx.assertFenced();
      const frozen = await this.reports.freeze(task, revision, ws.path, repo);
      headShaValue = frozen.headSha;
      const rev = await this.prisma.revision.findUniqueOrThrow({ where: { id: revision.id } });
      const gf = await this.reports.gitFacts(task, ws.path, rev.baseSha!, frozen.headSha, 'IN_PROGRESS');
      facts = { ...gf, files: gf.files };
      fileChanges = gf.files;
      await this.reports.runCommands(task, rev, repo, ws.path, 'runner', frozen.headSha);
      for (const v of frozen.violations) {
        await this.prisma.finding.create({ data: { taskId: task.id, revisionId: revision.id, reviewId: 'policy', severity: 'critical', file: v, title: 'Perubahan pada protected path', evidence: `File ${v} termasuk protected paths repository.`, blocking: true, source: 'policy' } });
      }
      for (const h of await this.reports.secretFindings(gf.diffArtifactVersionId)) {
        await this.prisma.finding.create({ data: { taskId: task.id, revisionId: revision.id, reviewId: 'secret_scan', severity: 'critical', file: h.file, line: h.line, title: `Potensi secret (${h.pattern}) di perubahan`, evidence: 'Secret scanner mendeteksi pola kredensial pada baris yang ditambahkan.', suggestedFix: 'Hapus secret dan gunakan credential reference.', blocking: true, source: 'secret_scan' } });
      }
    } else {
      facts = { workspace: 'local_dir', snapshot: true, changedFiles: 1 };
      await this.reports.runCommands(task, revision, repo, ws.path, 'runner', null);
    }
    await ctx.assertFenced();
    const kind = WORKFLOWS[task.type as TaskType].writesRepo ? ((facts.changedFiles as number) > 0 || !ws.isGit ? 'code' : 'documentation') : 'answer';
    await this.prisma.$transaction(async (tx) => {
      const report = await tx.completionReport.upsert({
        where: { revisionId: revision.id },
        update: { narrative: redactJson(narrative) as unknown as Prisma.InputJsonValue, gitFacts: facts as Prisma.InputJsonValue, runId: run.id, agentId: agent.id, modelId: ctx.modelId, durationMs: run.startedAt ? Date.now() - run.startedAt.getTime() : null, usage: (run.usage ?? undefined) as Prisma.InputJsonValue, kind },
        create: { taskId: task.id, revisionId: revision.id, runId: run.id, kind, narrative: redactJson(narrative) as unknown as Prisma.InputJsonValue, gitFacts: facts as Prisma.InputJsonValue, diffArtifactId: (facts.diffArtifactVersionId as string) ?? null, agentId: agent.id, modelId: ctx.modelId, durationMs: run.startedAt ? Date.now() - run.startedAt.getTime() : null },
      });
      await tx.fileChange.deleteMany({ where: { reportId: report.id } });
      if (fileChanges.length) await tx.fileChange.createMany({ data: fileChanges.map((f) => ({ reportId: report.id, path: f.path, oldPath: f.oldPath, status: f.status, additions: f.additions, deletions: f.deletions })) });
      // findings from earlier revisions are linked to this revision for verification by the reviewer
      await tx.finding.updateMany({ where: { taskId: task.id, status: 'open', revisionId: { not: revision.id }, source: 'reviewer' }, data: { linkedRevisionId: revision.id } });
      await this.workflow.patch(task.id, { execState: 'idle', phase: null, substatus: null }, tx);
    });
    void headShaValue;
  }

  private async completeAnswer(task: Task, run: TaskRun, agent: Agent, ctx: LeaseContext, narrative: CompletionNarrative, role: string) {
    const revision = await this.orchestrator.ensureRevision(this.prisma, task);
    const kind = role === 'data_analyst' ? 'data' : role === 'reviewer' ? 'review' : task.type === 'INVESTIGATION' ? 'investigation' : 'answer';
    const md = [`# ${task.title}`, '', narrative.answer ?? narrative.summary, '', ...(narrative.references?.length ? ['## Referensi', ...narrative.references.map((r) => `- ${r.file}${r.line ? `:${r.line}` : ''} ${r.note ?? ''}`)] : [])].join('\n');
    const { version } = await this.artifacts.storeContent({ projectId: task.projectId, taskId: task.id, stage: 'IN_PROGRESS', name: `${kind}-report.md`, kind: 'markdown', content: md, createdByType: 'agent', createdById: agent.id, runId: run.id });
    await this.prisma.$transaction(async (tx) => {
      await tx.completionReport.upsert({
        where: { revisionId: revision.id },
        update: { narrative: redactJson(narrative) as unknown as Prisma.InputJsonValue, runId: run.id, agentId: agent.id, modelId: ctx.modelId, kind, gitFacts: { changedFiles: 0, reportArtifactVersionId: version.id } as Prisma.InputJsonValue },
        create: { taskId: task.id, revisionId: revision.id, runId: run.id, kind, narrative: redactJson(narrative) as unknown as Prisma.InputJsonValue, gitFacts: { changedFiles: 0, reportArtifactVersionId: version.id } as Prisma.InputJsonValue, agentId: agent.id, modelId: ctx.modelId },
      });
      await this.workflow.patch(task.id, { execState: 'idle', phase: null }, tx);
    });
  }

  /** Deterministic review gate (PRD §8): AC met, tests pass/waived, no open blocking findings, security checks, frozen head unchanged. */
  private async completeReview(task: Task, revision: Revision, run: TaskRun, agent: Agent, ctx: LeaseContext, ws: PreparedWorkspace | null, out: ReviewOutput, data: { report: { kind: string; gitFacts: Prisma.JsonValue } | null; tests: Array<{ status: string; name: string }> }) {
    const project = await this.prisma.project.findUniqueOrThrow({ where: { id: task.projectId } });
    const settings = projectSettings(project.settings);
    const reviewer = await this.prisma.review.create({
      data: { taskId: task.id, revisionId: revision.id, runId: run.id, agentId: agent.id, modelId: ctx.modelId, headSha: revision.headSha, verdict: out.verdict, status: 'pending', summary: String(out.summary ?? '').slice(0, 4000), acResults: (out.acceptanceCriteria ?? []) as unknown as Prisma.InputJsonValue, score: typeof out.score === 'number' ? out.score : null },
    });
    await this.events.emit({ type: 'review.started', projectId: task.projectId, taskId: task.id, runId: run.id, payload: { reviewId: reviewer.id, agentId: agent.id } });
    for (const f of out.findings ?? []) {
      await this.prisma.finding.create({ data: { taskId: task.id, revisionId: revision.id, reviewId: reviewer.id, severity: f.severity ?? 'minor', file: f.file ?? null, line: typeof f.line === 'number' ? Math.round(f.line) : null, title: String(f.title ?? 'Finding').slice(0, 300), evidence: String(f.evidence ?? '').slice(0, 4000), suggestedFix: f.suggestedFix ? String(f.suggestedFix).slice(0, 2000) : null, blocking: !!f.blocking, source: 'reviewer' } });
    }
    // earlier findings linked to this revision are resolved when the reviewer did not re-raise them as blocking
    if (out.verdict === 'approve') await this.prisma.finding.updateMany({ where: { taskId: task.id, status: 'open', source: 'reviewer', linkedRevisionId: revision.id }, data: { status: 'resolved' } });

    // independent verification in the isolated review checkout
    let tests = data.tests;
    if (ws && data.report?.kind === 'code') {
      const repo = ws.repo;
      if ((repo.commands as Record<string, string>)?.test) {
        await this.reports.runCommands(task, revision, repo, ws.path, 'reviewer', revision.headSha);
        tests = await this.prisma.testResult.findMany({ where: { revisionId: revision.id, source: 'reviewer' } });
      }
    }
    const currentRev = await this.prisma.revision.findUniqueOrThrow({ where: { id: revision.id } });
    const plan = await this.prisma.plan.findFirst({ where: { taskId: task.id, status: 'approved' }, orderBy: { version: 'desc' } });
    const criteria = ((plan?.content as unknown as PlanContent | null)?.acceptanceCriteria ?? []) as string[];
    const acResults = out.acceptanceCriteria ?? [];
    const acMet = criteria.length ? criteria.every((c) => acResults.some((r) => r.met && (r.criterion === c || r.criterion.includes(c.slice(0, 30)) || c.includes(r.criterion.slice(0, 30))))) || (acResults.length >= criteria.length && acResults.every((r) => r.met)) : acResults.every((r) => r.met);
    const testsOk = tests.every((t) => t.status === 'passed' || t.status === 'waived' || (t.status === 'not_run' && !settings.requireTests));
    const blockingOpen = await this.prisma.finding.count({ where: { taskId: task.id, status: 'open', blocking: true, OR: [{ revisionId: revision.id }, { linkedRevisionId: revision.id }] } });
    const secretsOpen = await this.prisma.finding.count({ where: { taskId: task.id, revisionId: revision.id, source: 'secret_scan', status: 'open' } });
    const headUnchanged = currentRev.headSha === revision.headSha;
    const gate = { acceptanceCriteriaMet: acMet, testsOk, blockingFindingsOpen: blockingOpen, securityChecksPassed: secretsOpen === 0, headUnchanged, reviewerVerdict: out.verdict, aiScoreAdvisoryOnly: true };
    const approved = out.verdict === 'approve' && acMet && testsOk && blockingOpen === 0 && secretsOpen === 0 && headUnchanged;
    await this.prisma.review.update({ where: { id: reviewer.id }, data: { status: approved ? 'approved' : 'rejected', gate: gate as Prisma.InputJsonValue } });
    await this.prisma.revision.update({ where: { id: revision.id }, data: { status: approved ? 'approved' : 'rejected' } });
    await this.events.emit({ type: approved ? 'review.approved' : 'review.rejected', projectId: task.projectId, taskId: task.id, runId: run.id, payload: { reviewId: reviewer.id, gate } });
    await this.notifications.notifyProject(undefined, task.projectId, { kind: 'review', taskId: task.id, title: `Review ${approved ? 'approved' : 'rejected'}: TASK-${task.number}`, body: reviewer.summary.slice(0, 200), dedupeKey: `review:${reviewer.id}` });
    if (!approved) {
      const reasons = [!acMet && 'acceptance criteria belum terpenuhi', !testsOk && 'test gagal', blockingOpen && `${blockingOpen} blocking finding`, secretsOpen && 'secret terdeteksi', !headUnchanged && 'head berubah setelah freeze'].filter(Boolean).join(', ');
      await this.rejectRevision(task, `Review ditolak: ${reasons || out.summary}`, out.revisionKind === 'scope' ? 'scope' : 'light');
    } else {
      await this.workflow.patch(task.id, { execState: 'idle', phase: null });
    }
  }

  /** Rejection → back to Backlog as revision_required, keeping branch/checkpoints/plan/history; escalate after max revisions. */
  async rejectRevision(task: Task, feedback: string, kind: 'light' | 'scope') {
    const project = await this.prisma.project.findUniqueOrThrow({ where: { id: task.projectId } });
    const settings = projectSettings(project.settings);
    await this.prisma.$transaction(async (tx) => {
      const t = await this.workflow.lockTask(tx, task.id);
      const current = t.currentRevisionId ? await tx.revision.findUnique({ where: { id: t.currentRevisionId } }) : null;
      if (current) await tx.revision.update({ where: { id: current.id }, data: { status: 'rejected', feedback } });
      if (t.revisionCount + 1 > settings.maxRevisions) {
        await tx.task.update({ where: { id: t.id }, data: { substatus: 'escalated' } });
        await this.questions.ask(tx, t, { kind: 'escalation', title: `Batas ${settings.maxRevisions} revisi tercapai: TASK-${t.number}`, body: feedback, options: ['Approve another revision', 'Cancel task'], recommended: 'Approve another revision', requestingRole: 'reviewer' });
        return;
      }
      const next = await tx.revision.create({ data: { taskId: t.id, number: (current?.number ?? 0) + 1, kind, status: 'open', branch: current?.branch, baseSha: current?.baseSha } });
      if (kind === 'scope') await tx.plan.updateMany({ where: { taskId: t.id, status: 'approved' }, data: { status: 'superseded', feedback } });
      await tx.task.update({ where: { id: t.id }, data: { currentRevisionId: next.id, revisionCount: { increment: 1 } } });
      if (t.column !== 'BACKLOG' && t.column !== 'NEED_RESPONSE') await this.workflow.transition(t.id, 'BACKLOG', { type: 'system' }, { reason: 'review_rejected', substatus: 'revision_required', execState: 'idle' }, tx);
      else await tx.task.update({ where: { id: t.id }, data: { substatus: 'revision_required', execState: 'idle' } });
      await tx.comment.create({ data: { taskId: t.id, authorKind: 'orchestrator', body: `Revisi ${next.number} (${kind}): ${feedback}` } });
    });
  }
}

function normalizePlan(p: Partial<PlanContent>): PlanContent {
  const arr = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)).slice(0, 50) : []);
  return {
    objective: String(p.objective ?? ''),
    scope: arr(p.scope),
    nonGoals: arr(p.nonGoals),
    affectedFiles: arr(p.affectedFiles),
    dependencies: arr(p.dependencies),
    steps: arr(p.steps),
    risks: arr(p.risks),
    acceptanceCriteria: arr(p.acceptanceCriteria),
    testStrategy: String(p.testStrategy ?? ''),
    deploymentNotes: String(p.deploymentNotes ?? ''),
    questions: Array.isArray(p.questions) ? p.questions.filter((q) => q && q.question).map((q) => ({ question: String(q.question), options: arr(q.options), recommended: q.recommended ? String(q.recommended) : undefined, blocking: !!q.blocking })) : [],
    uiRelated: !!p.uiRelated,
    ...((p as { repoBreakdown?: unknown }).repoBreakdown ? { repoBreakdown: (p as { repoBreakdown: unknown }).repoBreakdown } : {}),
  } as PlanContent;
}

function redactJson<T>(v: T): T {
  return JSON.parse(redact(JSON.stringify(v)));
}
