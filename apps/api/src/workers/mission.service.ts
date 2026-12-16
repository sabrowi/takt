import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { QuotaService } from '../quota/quota.service';
import { QUOTA_STATUS_LABELS } from '@takt/shared';

type Scope = string[] | 'all';

const scopeWhere = (ids: Scope): Prisma.TaskWhereInput => (ids === 'all' ? {} : { projectId: { in: ids } });

/** Read models for Overview, Mission Control, Workers and the Network View (PRD §10). */
@Injectable()
export class MissionService {
  constructor(private prisma: PrismaService, private quota: QuotaService) {}

  async activeRuns(ids: Scope) {
    const runs = await this.prisma.taskRun.findMany({ where: { status: { in: ['leased', 'running', 'stop_requested', 'pause_requested'] } }, orderBy: { createdAt: 'asc' } });
    const tasks = await this.prisma.task.findMany({ where: { id: { in: runs.map((r) => r.taskId) }, ...scopeWhere(ids) }, include: { project: { select: { key: true, name: true } } } });
    const byId = new Map(tasks.map((t) => [t.id, t]));
    return runs
      .filter((r) => byId.has(r.taskId))
      .map((r) => {
        const t = byId.get(r.taskId)!;
        return {
          runId: r.id,
          taskId: t.id,
          taskKey: `TASK-${t.number}`,
          title: t.title,
          projectId: t.projectId,
          projectKey: t.project.key,
          column: t.column,
          role: r.role,
          agentId: r.agentId,
          modelId: r.modelId,
          workerId: r.workerId,
          status: r.status,
          phase: t.phase ?? r.phase,
          progressDone: r.progressDone ?? t.progressDone,
          progressTotal: r.progressTotal ?? t.progressTotal,
          startedAt: r.startedAt,
          simulated: r.simulated,
          degraded: r.degraded,
        };
      });
  }

  /** Filter for tables that only carry taskId (no relation): restrict to tasks in scope. */
  private async taskIdFilter(ids: Scope): Promise<{ taskId?: { in: string[] } }> {
    if (ids === 'all') return {};
    const tasks = await this.prisma.task.findMany({ where: { projectId: { in: ids } }, select: { id: true } });
    return { taskId: { in: tasks.map((t) => t.id) } };
  }

  async snapshot(ids: Scope) {
    const where = scopeWhere(ids);
    const byTask = await this.taskIdFilter(ids);
    const [columns, needResponse, failed, waitingQuota, agents, workers, runs, pools, orchConfig] = await Promise.all([
      this.prisma.task.groupBy({ by: ['column'], where: { ...where, canceledAt: null }, _count: true }),
      this.prisma.question.count({ where: { status: 'open', ...byTask } }),
      this.prisma.task.count({ where: { ...where, execState: 'failed', canceledAt: null } }),
      this.prisma.task.count({ where: { ...where, execState: 'waiting_quota' } }),
      this.prisma.agent.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.worker.findMany({ where: { OR: [{ status: 'online' }, { lastHeartbeatAt: { gt: new Date(Date.now() - 3600_000) } }] }, orderBy: { lastHeartbeatAt: 'desc' }, take: 20 }),
      this.activeRuns(ids),
      this.quota.overview(),
      this.prisma.roleConfig.findUnique({ where: { scopeKey_role: { scopeKey: 'global', role: 'orchestrator' } } }),
    ]);
    const poolStatus = new Map(pools.map((p) => [p.id, p]));
    const agentById = new Map(agents.map((a) => [a.id, a]));
    const orchChain = (((orchConfig?.fallback as Array<{ agentId: string; modelId?: string | null }>) ?? [])).map((f) => {
      const a = agentById.get(f.agentId);
      return { agentId: f.agentId, agentName: a?.name ?? f.agentId, runtime: a?.runtime ?? null, modelId: f.modelId ?? null, enabled: a?.enabled ?? false, health: a?.health ?? 'unknown' };
    });
    const activeOrch = orchChain.find((c) => c.enabled && c.health !== 'offline' && c.health !== 'not_installed');
    const orchestrator = {
      mode: !activeOrch ? 'heuristic' : activeOrch.runtime === 'hermes' ? 'hermes' : 'agent',
      active: activeOrch ?? null,
      chain: orchChain,
    };
    return {
      at: new Date().toISOString(),
      orchestrator,
      columns: Object.fromEntries(columns.map((c) => [c.column, c._count])),
      needResponse,
      failed,
      waitingQuota,
      activeRuns: runs,
      agents: agents.map((a) => {
        const pool = a.quotaPoolId ? poolStatus.get(a.quotaPoolId) : undefined;
        const mine = runs.filter((r) => r.agentId === a.id);
        return {
          id: a.id,
          name: a.name,
          runtime: a.runtime,
          enabled: a.enabled,
          health: a.health,
          roles: a.roles,
          maxConcurrency: a.maxConcurrency,
          activeRuns: mine.length,
          activity: mine[0] ? { taskKey: mine[0].taskKey, phase: mine[0].phase, role: mine[0].role } : null,
          quotaPoolId: a.quotaPoolId,
          quotaStatus: pool?.state.status ?? null,
          quotaLabel: pool ? QUOTA_STATUS_LABELS[pool.state.status] : null,
          quotaReason: pool?.state.reason ?? null,
        };
      }),
      workers: workers.map((w) => ({ ...w, stale: Date.now() - w.lastHeartbeatAt.getTime() > 60_000 })),
      quota: pools.map((p) => {
        const resets = p.buckets.map((b) => b.resetAt).filter((d): d is Date => !!d && d.getTime() > Date.now()).sort((a, b) => a.getTime() - b.getTime());
        return { id: p.id, name: p.name, provider: p.account.provider, status: p.state.status, label: QUOTA_STATUS_LABELS[p.state.status], reason: p.state.reason, maxUsedPct: p.state.maxUsedPct, nextResetAt: resets[0] ?? null };
      }),
    };
  }

  async overview(ids: Scope) {
    const where = scopeWhere(ids);
    const byTask = await this.taskIdFilter(ids);
    const since = new Date(Date.now() - 7 * 86400_000);
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const [snap, projects, completed, recentDone, cost7d, costToday, runs7d, inbox] = await Promise.all([
      this.snapshot(ids),
      this.prisma.project.findMany({ where: ids === 'all' ? { archivedAt: null } : { id: { in: ids }, archivedAt: null }, select: { id: true, key: true, name: true, _count: { select: { repositories: true } } } }),
      this.prisma.task.count({ where: { ...where, completedAt: { gte: since } } }),
      this.prisma.task.findMany({ where: { ...where, completedAt: { not: null } }, orderBy: { completedAt: 'desc' }, take: 8, select: { id: true, number: true, title: true, type: true, completedAt: true, projectId: true } }),
      this.prisma.taskRun.aggregate({ where: { createdAt: { gte: since }, ...byTask }, _sum: { costUsd: true } }),
      this.prisma.taskRun.aggregate({ where: { createdAt: { gte: dayStart }, ...byTask }, _sum: { costUsd: true } }),
      this.prisma.taskRun.groupBy({ by: ['status'], where: { createdAt: { gte: since }, ...byTask }, _count: true }),
      this.prisma.question.findMany({ where: { status: 'open', ...byTask }, orderBy: { createdAt: 'asc' }, take: 6 }),
    ]);
    const qTasks = new Map((await this.prisma.task.findMany({ where: { id: { in: inbox.map((q) => q.taskId) } }, select: { id: true, number: true, title: true } })).map((t) => [t.id, t]));
    const perProject = await this.prisma.task.groupBy({ by: ['projectId', 'column'], where: { ...where, canceledAt: null }, _count: true });
    return {
      ...snap,
      projects: projects.map(({ _count, ...p }) => ({ ...p, repos: _count.repositories, columns: Object.fromEntries(perProject.filter((x) => x.projectId === p.id).map((x) => [x.column, x._count])) })),
      completed7d: completed,
      recentDone: recentDone.map((t) => ({ ...t, key: `TASK-${t.number}` })),
      costUsd7d: cost7d._sum?.costUsd ?? 0,
      costUsdToday: costToday._sum?.costUsd ?? 0,
      runs7d: Object.fromEntries(runs7d.map((r) => [r.status, r._count])),
      inbox: inbox.map((q) => ({ id: q.id, kind: q.kind, title: q.title, taskId: q.taskId, taskKey: `TASK-${qTasks.get(q.taskId)?.number}`, taskTitle: qTasks.get(q.taskId)?.title ?? '', createdAt: q.createdAt })),
    };
  }

  /** Graph for the Network View: Takt orchestrator → agents → active tasks → repositories; MCP servers attached to sessions. */
  async network(ids: Scope) {
    const snap = await this.snapshot(ids);
    const nodes: Array<{ id: string; type: string; label: string; status?: string; data?: Record<string, unknown> }> = [];
    const edges: Array<{ id: string; source: string; target: string; label?: string; animated?: boolean; kind: string }> = [];
    nodes.push({ id: 'orchestrator', type: 'orchestrator', label: 'Takt (orchestrator)', status: 'online', data: { triageMode: snap.orchestrator.mode, triageAgent: snap.orchestrator.active?.agentName ?? null } });
    for (const a of snap.agents.filter((x) => x.enabled && x.runtime !== 'hermes')) {
      nodes.push({ id: `agent:${a.id}`, type: 'agent', label: a.name, status: a.activeRuns ? 'busy' : a.health === 'ok' ? 'idle' : a.health, data: { runtime: a.runtime, quota: a.quotaStatus } });
      edges.push({ id: `e-o-${a.id}`, source: 'orchestrator', target: `agent:${a.id}`, kind: 'manages' });
    }
    for (const w of snap.workers) nodes.push({ id: `worker:${w.id}`, type: 'worker', label: w.name, status: w.stale ? 'offline' : w.status, data: { slots: w.slots, activeRuns: w.activeRuns } });
    const taskIds = snap.activeRuns.map((r) => r.taskId);
    const repos = await this.prisma.taskRepository.findMany({ where: { taskId: { in: taskIds } }, include: { repository: { select: { id: true, name: true } } } });
    for (const r of snap.activeRuns) {
      nodes.push({ id: `task:${r.taskId}`, type: 'task', label: `${r.taskKey} ${r.title}`.slice(0, 60), status: r.status, data: { phase: r.phase, role: r.role } });
      edges.push({ id: `e-a-${r.runId}`, source: `agent:${r.agentId}`, target: `task:${r.taskId}`, label: r.role, animated: true, kind: 'works_on' });
      if (r.workerId) edges.push({ id: `e-w-${r.runId}`, source: `worker:${r.workerId}`, target: `agent:${r.agentId}`, kind: 'hosts' });
      for (const tr of repos.filter((x) => x.taskId === r.taskId)) {
        if (!nodes.some((n) => n.id === `repo:${tr.repository.id}`)) nodes.push({ id: `repo:${tr.repository.id}`, type: 'repository', label: tr.repository.name });
        edges.push({ id: `e-r-${r.runId}-${tr.repository.id}`, source: `task:${r.taskId}`, target: `repo:${tr.repository.id}`, kind: 'touches' });
      }
      const manifest = await this.prisma.sessionManifest.findUnique({ where: { runId: r.runId } });
      for (const m of ((manifest?.mcp ?? []) as Array<{ serverId?: string; slug?: string; name?: string }>)) {
        const label = m.slug ?? m.name ?? m.serverId ?? 'mcp';
        const id = `mcp:${m.serverId ?? label}`;
        if (!nodes.some((n) => n.id === id)) nodes.push({ id, type: 'mcp', label });
        edges.push({ id: `e-m-${r.runId}-${id}`, source: `task:${r.taskId}`, target: id, kind: 'uses' });
      }
    }
    const deps = await this.prisma.taskDependency.findMany({ where: { OR: [{ taskId: { in: taskIds } }, { dependsOnId: { in: taskIds } }] } });
    for (const d of deps) if (taskIds.includes(d.taskId) && taskIds.includes(d.dependsOnId)) edges.push({ id: `dep-${d.taskId}-${d.dependsOnId}`, source: `task:${d.dependsOnId}`, target: `task:${d.taskId}`, kind: 'blocks' });
    return { nodes, edges, at: snap.at };
  }

  async audit(ids: Scope, q: { projectId?: string; action?: string; actorType?: string; limit?: number; before?: string }) {
    const where: Prisma.AuditLogWhereInput = {};
    if (ids !== 'all') where.projectId = { in: ids };
    if (q.projectId) where.projectId = ids === 'all' || ids.includes(q.projectId) ? q.projectId : '__none__';
    if (q.action) where.action = { contains: q.action };
    if (q.actorType) where.actorType = q.actorType;
    if (q.before) where.at = { lt: new Date(q.before) };
    return this.prisma.auditLog.findMany({ where, orderBy: { at: 'desc' }, take: Math.min(500, q.limit ?? 100) });
  }
}
