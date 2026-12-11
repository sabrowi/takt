import * as fs from 'fs';
import * as path from 'path';
import { run, scrubbedEnv } from './exec';

export class GitError extends Error {
  constructor(message: string, public stderr: string) {
    super(message);
  }
}

const gitEnv = (extra: Record<string, string> = {}) =>
  scrubbedEnv({
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Hermes Workspace Agent',
    GIT_AUTHOR_EMAIL: 'agent@hermes-workspace.local',
    GIT_COMMITTER_NAME: 'Hermes Workspace Agent',
    GIT_COMMITTER_EMAIL: 'agent@hermes-workspace.local',
    ...extra,
  });

export async function git(cwd: string, args: string[], opts: { env?: Record<string, string>; allowFail?: boolean; timeoutMs?: number; input?: string } = {}) {
  const r = await run('git', args, { cwd, env: gitEnv(opts.env), timeoutMs: opts.timeoutMs ?? 120_000, input: opts.input });
  if (r.code !== 0 && !opts.allowFail) {
    throw new GitError(`git ${args.join(' ')} failed (${r.code}): ${r.stderr.trim().slice(0, 500)}`, r.stderr);
  }
  return r;
}

export async function gitOut(cwd: string, args: string[], env?: Record<string, string>) {
  return (await git(cwd, args, { env })).stdout.trim();
}

export async function isGitRepo(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  const r = await git(dir, ['rev-parse', '--is-inside-work-tree'], { allowFail: true });
  return r.code === 0 && r.stdout.trim() === 'true';
}

export interface NameStatus {
  status: 'A' | 'M' | 'D' | 'R' | 'C';
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
}

/** File changes between two commits, including renames/copies (A/M/D/R/C). */
export async function diffNameStatus(cwd: string, base: string, head: string): Promise<NameStatus[]> {
  const ns = await gitOut(cwd, ['diff', '--name-status', '-M', '-C', `${base}..${head}`]);
  const num = await gitOut(cwd, ['diff', '--numstat', '-M', '-C', `${base}..${head}`]);
  const stats = new Map<string, { a: number; d: number }>();
  for (const line of num.split('\n').filter(Boolean)) {
    const [a, d, ...rest] = line.split('\t');
    let p = rest.join('\t');
    const m = p.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
    if (m) p = `${m[1]}${m[3]}${m[4]}`.replace(/\/\//g, '/');
    else if (p.includes(' => ')) p = p.split(' => ')[1];
    stats.set(p, { a: a === '-' ? 0 : Number(a), d: d === '-' ? 0 : Number(d) });
  }
  return ns
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const parts = line.split('\t');
      const code = parts[0][0] as NameStatus['status'];
      const pth = code === 'R' || code === 'C' ? parts[2] : parts[1];
      const st = stats.get(pth) ?? { a: 0, d: 0 };
      return { status: code, path: pth, oldPath: code === 'R' || code === 'C' ? parts[1] : undefined, additions: st.a, deletions: st.d };
    });
}

export async function headSha(cwd: string, ref = 'HEAD') {
  return gitOut(cwd, ['rev-parse', ref]);
}

export function ensureDir(p: string) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

export function slugify(s: string, max = 32) {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
      .slice(0, max)
      .replace(/-$/, '') || 'task'
  );
}

export function relativeTo(base: string, p: string) {
  return path.relative(base, p) || '.';
}
