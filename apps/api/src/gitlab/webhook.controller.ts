import { Body, Controller, ForbiddenException, Headers, HttpCode, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { timingSafeEqual } from 'crypto';
import { Public } from '../auth/decorators';
import { PrismaService } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { AuditService } from '../audit/audit.service';
import { config } from '../config';
import { sha256 } from '../common/crypto';
import { JobsService } from '../queue/jobs.service';

/** GitLab webhooks (MR + pipeline). Authenticated by secret token, deduplicated by delivery id. */
@Controller('webhooks')
export class WebhookController {
  constructor(private prisma: PrismaService, private events: EventsService, private audit: AuditService, private jobs: JobsService) {}

  @Public()
  @Post('gitlab')
  @HttpCode(200)
  async gitlab(@Headers('x-gitlab-token') token: string | undefined, @Headers('x-gitlab-event') event: string | undefined, @Headers('x-gitlab-event-uuid') uuid: string | undefined, @Body() body: any) {
    const secret = config.gitlabWebhookSecret;
    if (!secret || !token || token.length !== secret.length || !timingSafeEqual(Buffer.from(token), Buffer.from(secret))) throw new ForbiddenException('invalid webhook token');
    const deliveryId = uuid ?? sha256(JSON.stringify(body));
    try {
      await this.prisma.webhookDelivery.create({ data: { source: 'gitlab', deliveryId, event: event ?? 'unknown', payload: body as Prisma.InputJsonValue } });
    } catch {
      return { ok: true, duplicate: true }; // unique violation → already processed
    }
    const attrs = body?.object_attributes ?? {};
    let mr = null as Awaited<ReturnType<typeof this.prisma.mergeRequest.findFirst>>;
    if (body?.object_kind === 'merge_request') {
      mr = await this.resolveMr(body?.project?.path_with_namespace, attrs.iid, attrs.source_branch);
      if (mr) {
        const status = attrs.state === 'merged' ? 'merged' : attrs.state === 'closed' ? 'closed' : 'open';
        await this.prisma.mergeRequest.update({ where: { id: mr.id }, data: { status, lastWebhookAt: new Date() } });
        await this.emitMr(mr.taskId, { iid: mr.iid, status });
      }
    } else if (body?.object_kind === 'pipeline') {
      const iid = body?.merge_request?.iid;
      const branch = body?.merge_request?.source_branch ?? (typeof attrs.ref === 'string' && !attrs.ref.startsWith('refs/') ? attrs.ref : undefined);
      mr = await this.resolveMr(body?.project?.path_with_namespace, iid, branch);
      if (mr) {
        const ci = attrs.status === 'success' ? 'ci_passed' : attrs.status === 'failed' ? 'ci_failed' : 'ci_running';
        await this.prisma.mergeRequest.update({ where: { id: mr.id }, data: { ciStatus: ci, lastWebhookAt: new Date() } });
        await this.emitMr(mr.taskId, { iid: mr.iid, ciStatus: ci });
        if (ci === 'ci_failed') await this.ciRevision(mr.taskId, mr.headSha ?? attrs.sha, attrs.id);
      }
    }
    await this.prisma.webhookDelivery.update({ where: { deliveryId }, data: { processed: true } });
    await this.audit.log({ actorType: 'webhook', action: `gitlab.${body?.object_kind ?? 'event'}`, targetType: 'merge_request', targetId: mr?.id, details: { deliveryId, state: attrs.state, status: attrs.status } });
    return { ok: true, matched: !!mr };
  }

  /**
   * An MR iid is only unique inside one GitLab project, so match on project path + iid, and on the source branch
   * (unique per task) when the event carries it. Never match on iid alone.
   */
  private async resolveMr(projectPath: string | undefined, iid: number | undefined, sourceBranch: string | undefined) {
    if (!iid && !sourceBranch) return null;
    const candidates = await this.prisma.mergeRequest.findMany({ where: { ...(iid ? { iid } : {}), ...(sourceBranch ? { sourceBranch } : {}) }, orderBy: { createdAt: 'desc' } });
    const repos = await this.prisma.repository.findMany({ where: { id: { in: [...new Set(candidates.map((m) => m.repositoryId))] } }, select: { id: true, gitlab: true } });
    const pathOf = new Map(repos.map((r) => [r.id, (r.gitlab as { projectPath?: string } | null)?.projectPath]));
    const match = candidates.filter((m) => !projectPath || pathOf.get(m.repositoryId) === projectPath);
    if (match.length > 1 && (!sourceBranch || !projectPath)) return null; // ambiguous: do not guess
    return match[0] ?? null;
  }

  private async emitMr(taskId: string, payload: Record<string, unknown>) {
    const t = await this.prisma.task.findUnique({ where: { id: taskId } });
    await this.events.emit({ type: 'mr.updated', projectId: t?.projectId, taskId, payload });
  }

  /** CI failure spawns one linked BUG_FIX revision task per failing head SHA. */
  private async ciRevision(taskId: string, sha: string, pipelineId: number) {
    const t = await this.prisma.task.findUnique({ where: { id: taskId }, include: { repositories: true } });
    if (!t) return;
    // one revision task per failing head sha, whichever CI child it was recorded on
    const links = await this.prisma.taskLink.findMany({ where: { linkedId: taskId, kind: 'ci_revision' } });
    if (links.length && (await this.prisma.task.count({ where: { id: { in: links.map((l) => l.taskId) }, description: { contains: sha } } }))) return;
    const child = await this.prisma.task.create({
      data: {
        projectId: t.projectId,
        title: `CI gagal: ${t.title}`,
        description: `Pipeline ${pipelineId} gagal untuk TASK-${t.number} (head ${sha}). Perbaiki penyebab kegagalan CI.`,
        type: 'BUG_FIX',
        priority: 'high',
        triage: { explicit: { type: true, priority: true }, pending: true } as Prisma.InputJsonValue,
        repositories: { create: t.repositories.map((r) => ({ repositoryId: r.repositoryId })) },
      },
    });
    await this.prisma.taskLink.create({ data: { taskId: child.id, linkedId: taskId, kind: 'ci_revision' } });
    await this.events.emit({ type: 'task.created', projectId: t.projectId, taskId: child.id, payload: { number: child.number, title: child.title, reason: 'ci_failed' } });
    await this.jobs.enqueue({ kind: 'triage', taskId: child.id, projectId: t.projectId, role: 'orchestrator', idempotencyKey: `triage:${child.id}` });
  }
}
