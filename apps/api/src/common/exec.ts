import { spawn, SpawnOptions, ChildProcess } from 'child_process';
import * as fs from 'fs';

export interface ExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

/** Environment variables passed through to child processes; everything else is dropped (deny-by-default). */
const ENV_ALLOW = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TZ', 'USER', 'SHELL', 'TMPDIR', 'NVM_DIR', 'NODE_OPTIONS'];

export function scrubbedEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_ALLOW) if (process.env[k]) env[k] = process.env[k];
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return env;
}

let systemdRunAvailable: boolean | null = null;
function hasSystemdRun(): boolean {
  if (systemdRunAvailable === null) {
    systemdRunAvailable = fs.existsSync('/usr/bin/systemd-run') && process.getuid?.() === 0 && process.env.HW_DISABLE_CGROUP_LIMITS !== 'true';
  }
  return systemdRunAvailable;
}

export interface Limits {
  cpuPercent?: number;
  memoryMb?: number;
}

/** Wrap a command in a transient systemd scope to cap CPU/RAM when available. */
export function withLimits(cmd: string, args: string[], limits?: Limits): [string, string[]] {
  if (!limits || (!limits.cpuPercent && !limits.memoryMb) || !hasSystemdRun()) return [cmd, args];
  const props: string[] = ['--scope', '--quiet', '--collect'];
  if (limits.memoryMb) props.push('-p', `MemoryMax=${limits.memoryMb}M`);
  if (limits.cpuPercent) props.push('-p', `CPUQuota=${limits.cpuPercent}%`);
  return ['systemd-run', [...props, '--', cmd, ...args]];
}

export function run(
  cmd: string,
  args: string[],
  opts: SpawnOptions & { timeoutMs?: number; input?: string; maxBuffer?: number; limits?: Limits } = {},
): Promise<ExecResult> {
  const started = Date.now();
  const [c, a] = withLimits(cmd, args, opts.limits);
  return new Promise((resolve) => {
    const child = spawn(c, a, { ...opts, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const max = opts.maxBuffer ?? 20 * 1024 * 1024;
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, opts.timeoutMs)
      : null;
    child.stdout?.on('data', (d) => {
      if (stdout.length < max) stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      if (stderr.length < max) stderr += d.toString();
    });
    child.on('error', (err) => {
      stderr += String(err);
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, durationMs: Date.now() - started, timedOut });
    });
  });
}

export function killTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM') {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
  setTimeout(() => {
    try {
      if (child.exitCode === null) process.kill(-child.pid!, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* gone */
      }
    }
  }, 5000).unref();
}

/** Run a shell command line (repo test/build commands) inside a directory. */
export function runShell(line: string, cwd: string, opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; limits?: Limits } = {}) {
  return run('bash', ['-lc', line], { cwd, timeoutMs: opts.timeoutMs ?? 15 * 60_000, env: opts.env ?? scrubbedEnv(), detached: true, limits: opts.limits });
}
