import { Body, Controller, ForbiddenException, Headers, HttpCode, Post, Req, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { createHmac, timingSafeEqual } from 'crypto';
import { Public } from '../auth/decorators';
import { PrismaService } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { AuditService } from '../audit/audit.service';
import { config } from '../config';
import { sha256 } from '../common/crypto';
import { JobsService } from '../queue/jobs.service';

/** `X-Hub-Signature-256` check: HMAC-SHA256 of the exact request bytes with the shared secret. */
export function verifyGithubSignature(raw: Buffer | undefined, header: string | undefined, secret: string): boolean {
  if (!secret || !raw || !header || !header.startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`);
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** GitHub workflow_run → CI status; null for outcomes that say nothing about the change (cancelled, skipped). */
export function githubCiStatus(run: { status?: string; conclusion?: string | null }): 'ci_running' | 'ci_passed' | 'ci_failed' | null {
  if (run.status !== 'completed') return 'ci_running';
  if (run.conclusion === 'success') return 'ci_passed';
  if (['failure', 'timed_out', 'startup_failure'].includes(run.conclusion ?? '')) return 'ci_failed';
  return null;
}

/**
 * GitLab (MR + pipeline) and GitHub (pull_request + workflow_run) webhooks. Authenticated by secret token or
 * HMAC signature, deduplicated by delivery id.
 */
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
      mr = await this.resolveMr('gitlab', body?.project?.path_with_namespace, attrs.iid, attrs.source_branch);
      if (mr) {
        const status = attrs.state === 'merged' ? 'merged' : attrs.state === 'closed' ? 'closed' : 'open';
        await this.prisma.mergeRequest.update({ where: { id: mr.id }, data: { status, lastWebhookAt: new Date() } });
        await this.emitMr(mr.taskId, { iid: mr.iid, status });
      }
    } else if (body?.object_kind === 'pipeline') {
      const iid = body?.merge_request?.iid;
      const branch = body?.merge_request?.source_branch ?? (typeof attrs.ref === 'string' && !attrs.ref.startsWith('refs/') ? attrs.ref : undefined);
      mr = await this.resolveMr('gitlab', body?.project?.path_with_namespace, iid, branch);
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

  @Public()
  @Post('github')
  @HttpCode(200)
  async github(@Req() req: RawBodyRequest<Request>, @Headers('x-hub-signature-256') signature: string | undefined, @Headers('x-github-event') event: string | undefined, @Headers('x-github-delivery') delivery: string | undefined, @Body() body: any) {
    if (!verifyGithubSignature(req.rawBody, signature, config.githubWebhookSecret)) throw new ForbiddenException('invalid webhook signature');
    if (event === 'ping') return { ok: true, ping: true };
    const deliveryId = `github:${delivery ?? sha256(req.rawBody?.toString('utf8') ?? JSON.stringify(body))}`;
    try {
      await this.prisma.webhookDelivery.create({ data: { source: 'github', deliveryId, event: event ?? 'unknown', payload: body as Prisma.InputJsonValue } });
    } catch {
      return { ok: true, duplicate: true };
    }
    const fullName: string | undefined = body?.repository?.full_name;
    let mr = null as Awaited<ReturnType<typeof this.prisma.mergeRequest.findFirst>>;
    if (event === 'pull_request') {
      const pr = body?.pull_request ?? {};
      mr = await this.resolveMr('github', fullName, pr.number, pr.head?.ref);
      if (mr) {
        const status = pr.merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open';
        await this.prisma.mergeRequest.update({ where: { id: mr.id }, data: { status, lastWebhookAt: new Date() } });
        await this.emitMr(mr.taskId, { iid: mr.iid, status, forge: 'github' });
      }
    } else if (event === 'workflow_run') {
      const run = body?.workflow_run ?? {};
      mr = await this.resolveMr('github', fullName, run.pull_requests?.[0]?.number, run.head_branch);
      const ci = githubCiStatus(run);
      // a run for an older commit says nothing about the head that was reviewed
      if (mr && ci && (!mr.headSha || !run.head_sha || mr.headSha === run.head_sha)) {
        await this.prisma.mergeRequest.update({ where: { id: mr.id }, data: { ciStatus: ci, lastWebhookAt: new Date() } });
        await this.emitMr(mr.taskId, { iid: mr.iid, ciStatus: ci, forge: 'github' });
        if (ci === 'ci_failed') await this.ciRevision(mr.taskId, mr.headSha ?? run.head_sha, run.id);
      }
    }
    await this.prisma.webhookDelivery.update({ where: { deliveryId }, data: { processed: true } });
    await this.audit.log({ actorType: 'webhook', action: `github.${event ?? 'event'}`, targetType: 'merge_request', targetId: mr?.id, details: { deliveryId, action: body?.action } });
    return { ok: true, matched: !!mr };
  }

  /**
   * An MR iid / PR number is only unique inside one project, so match on project path + number, and on the source
   * branch (unique per task) when the event carries it. Never match on the number alone.
   */
  private async resolveMr(forge: 'gitlab' | 'github', projectPath: string | undefined, iid: number | undefined, sourceBranch: string | undefined) {
    if (!iid && !sourceBranch) return null;
    const candidates = await this.prisma.mergeRequest.findMany({ where: { ...(iid ? { iid } : {}), ...(sourceBranch ? { sourceBranch } : {}) }, orderBy: { createdAt: 'desc' } });
    const repos = await this.prisma.repository.findMany({ where: { id: { in: [...new Set(candidates.map((m) => m.repositoryId))] } }, select: { id: true, gitlab: true, github: true } });
    const pathOf = new Map(
      repos.map((r) => {
        const gh = (r.github ?? {}) as { owner?: string; repo?: string };
        const gl = (r.gitlab ?? {}) as { projectPath?: string };
        return [r.id, forge === 'github' ? (gh.owner && gh.repo ? `${gh.owner}/${gh.repo}`.toLowerCase() : undefined) : gl.projectPath];
      }),
    );
    const want = forge === 'github' ? projectPath?.toLowerCase() : projectPath;
    // the repository must be connected to this platform; the path check narrows it to the right project
    const match = candidates.filter((m) => pathOf.get(m.repositoryId) !== undefined && (!want || pathOf.get(m.repositoryId) === want));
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
