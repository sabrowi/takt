import { Injectable } from '@nestjs/common';
import { Prisma, Repository, Revision, Task } from '@prisma/client';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PrismaService } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { diffNameStatus, git, gitOut, headSha, NameStatus } from '../common/git';
import { runShell, scrubbedEnv } from '../common/exec';
import { redact, scanForSecrets } from '../common/redact';
import { isProtected } from '../common/paths';
import { config } from '../config';

export interface GitFacts {
  baseSha: string;
  headSha: string;
  commits: Array<{ sha: string; subject: string }>;
  files: NameStatus[];
  changedFiles: number;
  additions: number;
  deletions: number;
  diffArtifactVersionId: string | null;
  diffStat: string;
}

/**
 * Source of facts (PRD §8): the developer writes the narrative; the backend derives diff, file changes
 * and commits from git (pinned base → frozen head) and the runner records real exit codes/logs.
 */
@Injectable()
export class ReportService {
  constructor(private prisma: PrismaService, private events: EventsService, private artifacts: ArtifactsService) {}

  /** Soft checkpoint that never touches the agent's index or branch: temp index → commit object → private ref. */
  async checkpoint(task: Task, runId: string | null, revision: Revision | null, wsPath: string, isGit: boolean, reason: string, steps: { done?: string[]; remaining?: string[] } = {}) {
    const seq = ((await this.prisma.checkpoint.aggregate({ where: { taskId: task.id }, _max: { seq: true } }))._max.seq ?? 0) + 1;
    let head: string | null = null;
    let ref: string | null = null;
    let diffStat: Record<string, unknown> = {};
    let untracked: string[] = [];
    if (isGit) {
      const tmpIndex = path.join(os.tmpdir(), `hw-index-${task.number}-${seq}-${process.pid}`);
      const env = { GIT_INDEX_FILE: tmpIndex };
      try {
        await git(wsPath, ['read-tree', 'HEAD'], { env });
        await git(wsPath, ['add', '-A'], { env });
        const tree = await gitOut(wsPath, ['write-tree'], env);
        const parent = await headSha(wsPath);
        head = (await git(wsPath, ['commit-tree', tree, '-p', parent, '-m', `hw checkpoint ${seq} (${reason})`])).stdout.trim();
        ref = `refs/hw/checkpoints/TASK-${task.number}/${seq}`;
        await git(wsPath, ['update-ref', ref, head]);
        const stat = await gitOut(wsPath, ['diff', '--shortstat', parent, head]);
        diffStat = { shortstat: stat, files: (await gitOut(wsPath, ['diff', '--name-only', parent, head])).split('\n').filter(Boolean).slice(0, 200) };
        untracked = (await gitOut(wsPath, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean).slice(0, 200);
      } finally {
        fs.rmSync(tmpIndex, { force: true });
      }
    }
    const tests = revision ? await this.prisma.testResult.findMany({ where: { revisionId: revision.id } }) : [];
    const approved = task.approvedDesignVersionId ? [{ versionId: task.approvedDesignVersionId, hash: task.approvedDesignHash }] : [];
    const cp = await this.prisma.checkpoint.create({
      data: {
        taskId: task.id,
        runId,
        revisionId: revision?.id,
        seq,
        reason,
        baseSha: revision?.baseSha ?? null,
        headSha: head,
        gitRef: ref,
        diffStat: diffStat as Prisma.InputJsonValue,
        untracked,
        stepsDone: (steps.done ?? []) as Prisma.InputJsonValue,
        stepsRemaining: (steps.remaining ?? []) as Prisma.InputJsonValue,
        testSummary: Object.fromEntries(tests.map((t) => [t.name, t.status])) as Prisma.InputJsonValue,
        approvedArtifacts: approved as Prisma.InputJsonValue,
      },
    });
    await this.events.emit({ type: 'checkpoint.saved', projectId: task.projectId, taskId: task.id, runId, payload: { seq, reason, headSha: head, files: (diffStat.files as string[] | undefined)?.length ?? 0 } });
    return cp;
  }

  /** Restore the newest checkpoint into a fresh worktree (handover/crash recovery when the branch lacks it). */
  async restoreCheckpoint(wsPath: string, checkpointHead: string) {
    // apply the checkpoint tree onto the working directory without moving the branch
    await git(wsPath, ['read-tree', '-u', '--reset', checkpointHead]);
    await git(wsPath, ['reset', '--mixed', 'HEAD'], { allowFail: true });
  }

  /** Freeze the worktree into a commit for review. Returns protected-path violations, if any. */
  async freeze(task: Task, revision: Revision, wsPath: string, repo: Repository) {
    await git(wsPath, ['add', '-A']);
    const staged = (await gitOut(wsPath, ['diff', '--cached', '--name-only'])).split('\n').filter(Boolean);
    const violations = staged.filter((f) => isProtected(f, repo.protectedPaths));
    if (staged.length) {
      await git(wsPath, ['commit', '-m', `TASK-${task.number}: ${task.title} (revision ${revision.number})`, '-m', `Hermes-Workspace-Task: ${task.id}`]);
    }
    const head = await headSha(wsPath);
    await this.prisma.revision.update({ where: { id: revision.id }, data: { headSha: head, frozenAt: new Date(), status: 'frozen' } });
    return { headSha: head, staged, violations };
  }

  async gitFacts(task: Task, wsPath: string, base: string, head: string, stage: string): Promise<GitFacts> {
    const files = base === head ? [] : await diffNameStatus(wsPath, base, head);
    const commitsRaw = base === head ? '' : await gitOut(wsPath, ['log', '--format=%H%x09%s', `${base}..${head}`]);
    const commits = commitsRaw.split('\n').filter(Boolean).map((l) => ({ sha: l.split('\t')[0], subject: l.split('\t').slice(1).join('\t') }));
    const diff = base === head ? '' : (await git(wsPath, ['diff', '-M', '-C', `${base}..${head}`], { timeoutMs: 60_000 })).stdout;
    const diffStat = base === head ? '' : await gitOut(wsPath, ['diff', '--stat', `${base}..${head}`]);
    let diffArtifactVersionId: string | null = null;
    if (diff) {
      const { version } = await this.artifacts.storeContent({ projectId: task.projectId, taskId: task.id, stage, name: `diff-${head.slice(0, 10)}.diff`, kind: 'diff', content: diff, createdByType: 'system', metadata: { base, head } });
      diffArtifactVersionId = version.id;
    }
    return {
      baseSha: base,
      headSha: head,
      commits,
      files,
      changedFiles: files.length,
      additions: files.reduce((s, f) => s + f.additions, 0),
      deletions: files.reduce((s, f) => s + f.deletions, 0),
      diffArtifactVersionId,
      diffStat,
    };
  }

  /** Run repository commands and store real exit codes + logs. Missing commands are recorded as not_run. */
  async runCommands(task: Task, revision: Revision, repo: Repository, cwd: string, source: 'runner' | 'reviewer', headShaValue: string | null) {
    const cmds = (repo.commands ?? {}) as Record<string, string | undefined>;
    const limits = (repo.resourceLimits ?? {}) as { cpuPercent?: number; memoryMb?: number; timeoutMin?: number };
    const results = [];
    const order = ['install', 'build', 'lint', 'test'] as const;
    const configured = order.filter((k) => cmds[k]?.trim());
    if (!configured.length) {
      const r = await this.prisma.testResult.create({ data: { taskId: task.id, revisionId: revision.id, name: 'test', status: 'not_run', source, headSha: headShaValue, command: null } });
      await this.events.emit({ type: 'test.result', projectId: task.projectId, taskId: task.id, payload: { name: 'test', status: 'not_run', source } });
      return [r];
    }
    let installFailed = false;
    for (const name of configured) {
      const command = cmds[name]!;
      if (installFailed && name !== 'install') {
        results.push(await this.prisma.testResult.create({ data: { taskId: task.id, revisionId: revision.id, name, command, status: 'not_run', source, headSha: headShaValue } }));
        continue;
      }
      await this.events.emit({ type: 'agent.command.running', projectId: task.projectId, taskId: task.id, payload: { command, phase: name, source: 'platform' } });
      const res = await runShell(command, cwd, { timeoutMs: (limits.timeoutMin ?? 15) * 60_000, env: scrubbedEnv({ CI: '1', HW_TASK: `TASK-${task.number}` }), limits });
      const status = res.timedOut ? 'error' : res.code === 0 ? 'passed' : 'failed';
      const log = redact(`$ ${command}\n# exit ${res.code} in ${res.durationMs} ms${res.timedOut ? ' (timeout)' : ''}\n\n${res.stdout}\n${res.stderr}`).slice(-400_000);
      const { version } = await this.artifacts.storeContent({ projectId: task.projectId, taskId: task.id, stage: source === 'reviewer' ? 'REVIEW' : 'IN_PROGRESS', name: `${name}-r${revision.number}-${source}.log`, kind: 'test_log', content: log, createdByType: 'system' });
      const r = await this.prisma.testResult.create({ data: { taskId: task.id, revisionId: revision.id, name, command, status, exitCode: res.code, durationMs: res.durationMs, logArtifactId: version.id, source, headSha: headShaValue } });
      await this.events.emit({ type: 'test.result', projectId: task.projectId, taskId: task.id, payload: { name, status, exitCode: res.code, durationMs: res.durationMs, source } });
      results.push(r);
      if (name === 'install' && status !== 'passed') installFailed = true;
    }
    return results;
  }

  /** Secret scan on added lines of the diff → blocking findings (cannot be waived). */
  async secretFindings(diffVersionId: string | null) {
    if (!diffVersionId) return [];
    const text = fs.readFileSync(path.join(config.dirs.artifacts, (await this.prisma.artifactVersion.findUniqueOrThrow({ where: { id: diffVersionId } })).objectKey), 'utf8');
    // scan the raw diff stored before redaction is not available; detect redaction markers too
    const hits: Array<{ file: string; line: number; pattern: string }> = [];
    let file = '';
    let newLine = 0;
    for (const l of text.split('\n')) {
      if (l.startsWith('+++ b/')) file = l.slice(6);
      else if (l.startsWith('@@')) newLine = Number(l.match(/\+(\d+)/)?.[1] ?? 0) - 1;
      else if (l.startsWith('+') && !l.startsWith('+++')) {
        newLine++;
        if (/\[REDACTED:(?!credential)[a-z_]+\]/.test(l) || scanForSecrets(l.slice(1)).length) hits.push({ file, line: newLine, pattern: l.match(/\[REDACTED:([a-z_]+)\]/)?.[1] ?? 'secret' });
      } else if (!l.startsWith('-')) newLine++;
    }
    return hits;
  }
}
