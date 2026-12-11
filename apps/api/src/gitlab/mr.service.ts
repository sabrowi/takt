import { Injectable, Logger } from '@nestjs/common';
import { Job, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { AuditService } from '../audit/audit.service';
import { WorkflowService } from '../workflow/workflow.service';
import { NotificationsService } from '../workflow/notifications.service';
import { CredentialsService } from '../credentials/credentials.service';
import { WorkspaceService } from '../runner/workspace.service';
import { GitLabClient, GitLabError } from './gitlab.client';
import { git, headSha } from '../common/git';
import { credentialEnvForGit } from '../credentials/git-credentials';
import { config } from '../config';

export class FencedError extends Error {}

/**
 * GitLab flow (PRD §8): after review approval → push branch → reconcile/create MR idempotently by
 * repo + source branch + task. Done only once the MR is recorded. API failure keeps the task in Review
 * with `mr_creation_failed`; retries are safe because we always reconcile before creating.
 */
@Injectable()
export class MrService {
  private log = new Logger('MR');
  constructor(
    private prisma: PrismaService,
    private events: EventsService,
    private audit: AuditService,
    private workflow: WorkflowService,
    private notifications: NotificationsService,
    private creds: CredentialsService,
    private workspaces: WorkspaceService,
  ) {}

  idempotencyKey(repoId: string, branch: string, taskId: string) {
    return `mr:${repoId}:${branch}:${taskId}`;
  }

  async createForJob(job: Job, assertFenced: () => Promise<void>): Promise<{ url: string; iid: number | null; reused: boolean }> {
    const task = await this.prisma.task.findUniqueOrThrow({ where: { id: job.taskId! } });
    const rev = await this.prisma.revision.findUniqueOrThrow({ where: { id: job.revisionId! } });
    const repo = await this.prisma.repository.findUniqueOrThrow({ where: { id: (job.payload as { repositoryId: string }).repositoryId } });
    const review = await this.prisma.review.findFirst({ where: { revisionId: rev.id, status: 'approved' } });
    if (!review) throw new Error('Review belum approved; MR tidak dibuat.');
    if (!rev.branch || !rev.headSha) throw new Error('Revision belum di-freeze.');
    const key = this.idempotencyKey(repo.id, rev.branch, task.id);

    // already recorded for this revision → nothing to do (restart/retry safety)
    const existing = await this.prisma.mergeRequest.findUnique({ where: { idempotencyKey: key } });
    if (existing?.url && existing.revisionId === rev.id && existing.headSha === rev.headSha) return { url: existing.url, iid: existing.iid, reused: true };

    const wt = await this.prisma.workspace.findFirst({ where: { taskId: task.id, repositoryId: repo.id, kind: 'worktree', branch: rev.branch } });
    if (!wt) throw new Error('Worktree task tidak ditemukan.');
    const branchHead = await headSha(wt.path);
    if (branchHead !== rev.headSha) throw new Error(`Branch berubah setelah review (${branchHead.slice(0, 8)} ≠ ${rev.headSha.slice(0, 8)}); review harus diulang.`);

    // target branch moved since base? revalidate for conflicts before opening the MR
    const moved = await this.workspaces.targetMoved(repo, rev.baseSha!);
    if (moved.moved && (await this.workspaces.checkMergeConflicts(wt.path, moved.targetSha))) {
      throw new Error(`Target branch ${repo.targetBranch} berubah dan konflik dengan perubahan task; perlu revisi.`);
    }

    const gl = repo.gitlab as { baseUrl?: string; projectPath?: string };
    const token = repo.credentialRefId ? await this.creds.reveal(repo.credentialRefId) : null;
    const env = token ? credentialEnvForGit(token, config.dirs.sessions) : {};

    await assertFenced();
    await git(wt.path, ['push', '--force-with-lease', 'origin', `${rev.branch}:${rev.branch}`], { env, timeoutMs: 180_000 });
    await this.audit.log({ actorType: 'system', action: 'git.push', targetType: 'repository', targetId: repo.id, projectId: task.projectId, details: { branch: rev.branch, sha: rev.headSha } });

    if (!gl.baseUrl || !gl.projectPath || !token) throw new GitLabError('GitLab belum dikonfigurasi untuk repository ini (baseUrl, projectPath, token).', 0, false);
    const client = new GitLabClient(gl.baseUrl, token);
    await assertFenced();
    let mr = (await client.findOpenMrs(gl.projectPath, rev.branch))[0];
    let reused = !!mr;
    if (!mr) {
      const report = await this.prisma.completionReport.findUnique({ where: { revisionId: rev.id } });
      const tests = await this.prisma.testResult.findMany({ where: { revisionId: rev.id } });
      mr = await client.createMr(gl.projectPath, {
        source_branch: rev.branch,
        target_branch: repo.targetBranch,
        title: `TASK-${task.number}: ${task.title}`,
        description: this.describe(task, rev, report, tests, review, repo.mrTemplate),
        remove_source_branch: false,
        labels: 'hermes-workspace',
      });
      reused = false;
    }
    await this.prisma.mergeRequest.upsert({
      where: { idempotencyKey: key },
      update: { revisionId: rev.id, iid: mr.iid, url: mr.web_url, headSha: rev.headSha, status: 'open', targetBranch: repo.targetBranch },
      create: { idempotencyKey: key, taskId: task.id, repositoryId: repo.id, revisionId: rev.id, sourceBranch: rev.branch, targetBranch: repo.targetBranch, iid: mr.iid, url: mr.web_url, headSha: rev.headSha, status: 'open' },
    });
    await this.workflow.patch(task.id, { substatus: null, phase: null, execState: 'idle' });
    await this.events.emit({ type: 'mr.created', projectId: task.projectId, taskId: task.id, payload: { url: mr.web_url, iid: mr.iid, reused, branch: rev.branch } });
    await this.audit.log({ actorType: 'system', action: reused ? 'mr.reconciled' : 'mr.create', targetType: 'merge_request', targetId: String(mr.iid), projectId: task.projectId, details: { url: mr.web_url, branch: rev.branch } });
    await this.notifications.notifyProject(undefined, task.projectId, { kind: 'mr', taskId: task.id, title: `MR siap: TASK-${task.number}`, body: mr.web_url, dedupeKey: `mr:${key}:${rev.number}` });
    return { url: mr.web_url, iid: mr.iid, reused };
  }

  async markFailed(job: Job, error: string, final: boolean) {
    const task = await this.prisma.task.findUnique({ where: { id: job.taskId! } });
    if (!task) return;
    await this.workflow.patch(task.id, { substatus: 'mr_creation_failed', phase: final ? 'MR gagal (butuh tindakan)' : 'MR gagal, akan dicoba ulang' });
    await this.events.emit({ type: 'mr.creation_failed', projectId: task.projectId, taskId: task.id, payload: { error: error.slice(0, 500), final, attempt: job.attempts } });
    if (final) await this.notifications.notifyProject(undefined, task.projectId, { kind: 'failure', taskId: task.id, title: `Pembuatan MR gagal: TASK-${task.number}`, body: error.slice(0, 300), dedupeKey: `mrfail:${job.id}` });
  }

  private describe(task: { number: number; title: string; id: string }, rev: { number: number; baseSha: string | null; headSha: string | null }, report: { narrative: Prisma.JsonValue } | null, tests: Array<{ name: string; status: string; command: string | null; source: string; exitCode: number | null }>, review: { summary: string; agentId: string | null; modelId: string | null }, template: string | null) {
    const n = (report?.narrative ?? {}) as { summary?: string; functionalChanges?: string[]; deploymentNotes?: string; securityImpact?: string; knownLimitations?: string[] };
    const body = [
      `## Summary`,
      n.summary ?? '-',
      `## Perubahan`,
      ...(n.functionalChanges ?? []).map((c) => `- ${c}`),
      `## Testing`,
      ...(tests.length ? tests.map((t) => `- ${t.name} (${t.source === 'reviewer' ? 'verifikasi reviewer' : 'runner'}): **${t.status}**${t.exitCode != null ? `, exit ${t.exitCode}` : ''}${t.command ? ` (\`${t.command}\`)` : ''}`) : ['- not_run (tidak ada test command)']),
      `## Deployment notes`,
      n.deploymentNotes || '-',
      `## Security impact`,
      n.securityImpact || '-',
      `## Review`,
      `${review.summary} — reviewer: ${review.agentId ?? '-'} ${review.modelId ?? ''}`,
      `## Known limitations`,
      ...((n.knownLimitations ?? []).length ? n.knownLimitations!.map((l) => `- ${l}`) : ['-']),
      '',
      `---`,
      `Hermes Workspace TASK-${task.number} · revision ${rev.number} · base ${rev.baseSha?.slice(0, 10)} → head ${rev.headSha?.slice(0, 10)}`,
      `Merge ke protected branch tetap membutuhkan approval manusia.`,
    ].join('\n');
    return template ? `${template}\n\n${body}` : body;
  }
}
