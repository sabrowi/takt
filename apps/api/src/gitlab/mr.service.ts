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
import { GitHubClient } from './github.client';
import { forgeOf, repoGitEnv } from './forge';
import { git, headSha } from '../common/git';

export class FencedError extends Error {}

/**
 * MR/PR flow (PRD §8): after review approval → push branch → reconcile/create the GitLab MR or GitHub PR
 * idempotently by repo + source branch + task. Done only once it is recorded. API failure keeps the task in
 * Review with `mr_creation_failed`; retries are safe because we always reconcile before creating.
 * Repositories without a connection never get here: the workflow finishes them with the branch kept locally.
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

    const forge = forgeOf(repo);
    if (forge.kind === 'none') throw new GitLabError(`MR/PR belum dikonfigurasi: ${forge.reason}.`, 0, false);
    const token = await this.creds.reveal(repo.credentialRefId!);
    const env = await repoGitEnv(this.creds, repo);

    await assertFenced();
    await git(wt.path, ['push', '--force-with-lease', 'origin', `${rev.branch}:${rev.branch}`], { env, timeoutMs: 180_000 });
    await this.audit.log({ actorType: 'system', action: 'git.push', targetType: 'repository', targetId: repo.id, projectId: task.projectId, details: { branch: rev.branch, sha: rev.headSha } });

    const title = `TASK-${task.number}: ${task.title}`;
    const description = async () => {
      const report = await this.prisma.completionReport.findUnique({ where: { revisionId: rev.id } });
      const tests = await this.prisma.testResult.findMany({ where: { revisionId: rev.id } });
      return this.describe(task, rev, report, tests, review, repo.mrTemplate);
    };
    let mr: { iid: number; web_url: string };
    let reused: boolean;
    await assertFenced();
    if (forge.kind === 'github') {
      const gh = new GitHubClient(forge.apiUrl, token);
      let pr = (await gh.findOpenPrs(forge.owner, forge.repo, rev.branch))[0];
      reused = !!pr;
      if (!pr) {
        pr = await gh.createPr(forge.owner, forge.repo, { title, head: rev.branch, base: repo.targetBranch, body: await description(), maintainer_can_modify: true });
        // a label is a convenience: a token without issues:write still gets its PR
        await gh.addLabels(forge.owner, forge.repo, pr.number, ['takt']).catch((e) => this.log.warn(`label PR #${pr!.number}: ${(e as Error).message}`));
      }
      mr = { iid: pr.number, web_url: pr.html_url };
    } else {
      const client = new GitLabClient(forge.baseUrl, token);
      const found = (await client.findOpenMrs(forge.projectPath, rev.branch))[0];
      reused = !!found;
      mr =
        found ??
        (await client.createMr(forge.projectPath, {
          source_branch: rev.branch,
          target_branch: repo.targetBranch,
          title,
          description: await description(),
          remove_source_branch: false,
          labels: 'takt',
        }));
    }
    await this.prisma.mergeRequest.upsert({
      where: { idempotencyKey: key },
      update: { revisionId: rev.id, iid: mr.iid, url: mr.web_url, headSha: rev.headSha, status: 'open', targetBranch: repo.targetBranch },
      create: { idempotencyKey: key, taskId: task.id, repositoryId: repo.id, revisionId: rev.id, sourceBranch: rev.branch, targetBranch: repo.targetBranch, iid: mr.iid, url: mr.web_url, headSha: rev.headSha, status: 'open' },
    });
    await this.workflow.patch(task.id, { substatus: null, phase: null, execState: 'idle' });
    await this.events.emit({ type: 'mr.created', projectId: task.projectId, taskId: task.id, payload: { url: mr.web_url, iid: mr.iid, reused, branch: rev.branch, forge: forge.kind } });
    await this.audit.log({ actorType: 'system', action: reused ? 'mr.reconciled' : 'mr.create', targetType: 'merge_request', targetId: String(mr.iid), projectId: task.projectId, details: { url: mr.web_url, branch: rev.branch } });
    await this.notifications.notifyProject(undefined, task.projectId, { kind: 'mr', taskId: task.id, title: `${forge.kind === 'github' ? 'PR' : 'MR'} siap: TASK-${task.number}`, body: mr.web_url, dedupeKey: `mr:${key}:${rev.number}` });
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
      `Takt TASK-${task.number} · revision ${rev.number} · base ${rev.baseSha?.slice(0, 10)} → head ${rev.headSha?.slice(0, 10)}`,
      `Merge ke protected branch tetap membutuhkan approval manusia.`,
    ].join('\n');
    return template ? `${template}\n\n${body}` : body;
  }
}
