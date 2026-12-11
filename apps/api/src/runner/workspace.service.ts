import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { Repository, Task, Revision } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { config } from '../config';
import { git, gitOut, headSha, isGitRepo, slugify, ensureDir } from '../common/git';
import { credentialEnvForGit } from '../credentials/git-credentials';
import { CredentialsService } from '../credentials/credentials.service';

export interface PreparedWorkspace {
  workspaceId: string;
  path: string;
  branch: string | null;
  baseSha: string | null;
  isGit: boolean;
  repo: Repository;
}

/**
 * Workspace Manager (PRD §4 Git lifecycle): fetch target → pin base SHA → dedicated branch/worktree →
 * implement → checkpoint → freeze commit. The main working directory is never modified and human
 * changes are never discarded; agents only write inside their own worktree.
 */
@Injectable()
export class WorkspaceService {
  private log = new Logger('Workspace');
  constructor(private prisma: PrismaService, private credentials: CredentialsService) {}

  private async gitEnv(repo: Repository) {
    return repo.credentialRefId ? credentialEnvForGit(await this.credentials.reveal(repo.credentialRefId), config.dirs.sessions) : {};
  }

  /** Ensure a source repository exists on this worker (clone remote repos into the data dir). */
  async ensureSource(repo: Repository): Promise<string> {
    if (repo.kind === 'remote_git') {
      if (!(await isGitRepo(repo.localPath))) {
        ensureDir(path.dirname(repo.localPath));
        await git(config.dataDir, ['clone', '--no-checkout', repo.remoteUrl!, repo.localPath], { env: await this.gitEnv(repo), timeoutMs: 10 * 60_000 });
      }
      await git(repo.localPath, ['fetch', '--prune', 'origin'], { env: await this.gitEnv(repo), timeoutMs: 5 * 60_000 });
      return repo.localPath;
    }
    return repo.localPath;
  }

  private targetRef(repo: Repository) {
    return repo.kind === 'remote_git' ? `origin/${repo.targetBranch}` : repo.targetBranch;
  }

  branchName(repo: Repository, task: Task) {
    return repo.branchPattern.replace('{key}', `TASK-${task.number}`).replace('{slug}', slugify(task.title, 28)).replace('{number}', String(task.number));
  }

  /** Writable worktree on a dedicated branch for developer runs; reused across revisions. */
  async prepareTaskWorktree(task: Task, repo: Repository, revision: Revision): Promise<PreparedWorkspace> {
    if (repo.kind === 'local_dir') return this.prepareLocalDir(task, repo);
    const source = await this.ensureSource(repo);
    const wtPath = path.join(config.dirs.worktrees, `TASK-${task.number}`, repo.name);
    const branch = revision.branch ?? task.branchName ?? this.branchName(repo, task);
    let baseSha = revision.baseSha;
    if (!fs.existsSync(path.join(wtPath, '.git'))) {
      if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true });
      ensureDir(path.dirname(wtPath));
      await git(source, ['worktree', 'prune'], { allowFail: true });
      const branchExists = (await git(source, ['rev-parse', '--verify', `refs/heads/${branch}`], { allowFail: true })).code === 0;
      if (branchExists) {
        await git(source, ['worktree', 'add', wtPath, branch]);
      } else {
        baseSha = baseSha ?? (await headSha(source, this.targetRef(repo)));
        await git(source, ['worktree', 'add', '-b', branch, wtPath, baseSha]);
      }
    }
    if (!baseSha) {
      // pin base SHA once per task; later revisions keep the same base unless re-based explicitly
      const prev = await this.prisma.revision.findFirst({ where: { taskId: task.id, baseSha: { not: null } }, orderBy: { number: 'asc' } });
      baseSha = prev?.baseSha ?? (await gitOut(wtPath, ['merge-base', 'HEAD', this.targetRef(repo)]).catch(() => headSha(wtPath)));
    }
    await this.prisma.revision.update({ where: { id: revision.id }, data: { branch, baseSha } });
    if (!task.branchName) await this.prisma.task.update({ where: { id: task.id }, data: { branchName: branch } });
    const ws = await this.prisma.workspace.upsert({
      where: { path: wtPath },
      update: { status: 'active', branch, baseSha },
      create: { projectId: task.projectId, repositoryId: repo.id, taskId: task.id, kind: 'worktree', path: wtPath, branch, baseSha },
    });
    return { workspaceId: ws.id, path: wtPath, branch, baseSha, isGit: true, repo };
  }

  /** Non-Git directory: work happens in place after a snapshot backup (permission is gated upstream). */
  private async prepareLocalDir(task: Task, repo: Repository): Promise<PreparedWorkspace> {
    const snapDir = path.join(config.dirs.snapshots, `TASK-${task.number}`, new Date().toISOString().replace(/[:.]/g, '-'));
    ensureDir(path.dirname(snapDir));
    fs.cpSync(repo.localPath, snapDir, { recursive: true, filter: (src) => !src.includes(`${path.sep}node_modules`) });
    const ws = await this.prisma.workspace.upsert({
      where: { path: repo.localPath },
      update: { status: 'active', taskId: task.id },
      create: { projectId: task.projectId, repositoryId: repo.id, taskId: task.id, kind: 'snapshot', path: repo.localPath },
    });
    return { workspaceId: ws.id, path: repo.localPath, branch: null, baseSha: null, isGit: false, repo };
  }

  /** Read-only detached checkout (reviewer verification / researcher). Disposable. */
  async prepareDetached(task: Task, repo: Repository, ref: string | null, label: string): Promise<PreparedWorkspace> {
    if (repo.kind === 'local_dir') return { workspaceId: '', path: repo.localPath, branch: null, baseSha: null, isGit: false, repo };
    const source = await this.ensureSource(repo);
    const target = ref ?? (await headSha(source, this.targetRef(repo)));
    const wtPath = path.join(config.dirs.worktrees, `TASK-${task.number}`, `${label}-${repo.name}`);
    if (fs.existsSync(wtPath)) {
      await git(source, ['worktree', 'remove', '--force', wtPath], { allowFail: true });
      fs.rmSync(wtPath, { recursive: true, force: true });
    }
    ensureDir(path.dirname(wtPath));
    await git(source, ['worktree', 'prune'], { allowFail: true });
    await git(source, ['worktree', 'add', '--detach', wtPath, target]);
    const ws = await this.prisma.workspace.upsert({
      where: { path: wtPath },
      update: { status: 'active', baseSha: target },
      create: { projectId: task.projectId, repositoryId: repo.id, taskId: task.id, kind: 'worktree', path: wtPath, baseSha: target },
    });
    return { workspaceId: ws.id, path: wtPath, branch: null, baseSha: target, isGit: true, repo };
  }

  async removeWorktree(repo: Repository, wtPath: string) {
    try {
      const source = repo.kind === 'remote_git' ? repo.localPath : repo.localPath;
      await git(source, ['worktree', 'remove', '--force', wtPath], { allowFail: true });
      fs.rmSync(wtPath, { recursive: true, force: true });
      await this.prisma.workspace.updateMany({ where: { path: wtPath }, data: { status: 'cleaned', cleanedAt: new Date() } });
    } catch (e) {
      this.log.warn(`cleanup ${wtPath}: ${(e as Error).message}`);
    }
  }

  /** Has the target branch moved since the pinned base? Used before MR creation (revalidation). */
  async targetMoved(repo: Repository, baseSha: string): Promise<{ moved: boolean; targetSha: string; conflicts: boolean }> {
    const source = await this.ensureSource(repo);
    const targetSha = await headSha(source, this.targetRef(repo));
    if (targetSha === baseSha) return { moved: false, targetSha, conflicts: false };
    return { moved: true, targetSha, conflicts: false };
  }

  async checkMergeConflicts(wtPath: string, targetSha: string): Promise<boolean> {
    const r = await git(wtPath, ['merge-tree', '--write-tree', '--no-messages', 'HEAD', targetSha], { allowFail: true });
    return r.code === 1;
  }
}
