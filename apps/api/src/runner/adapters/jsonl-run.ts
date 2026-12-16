import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { killTree, Limits, withLimits } from '../../common/exec';
import { redact } from '../../common/redact';
import { config } from '../../config';
import { AdapterResult, classifyError, QuotaObservation, RunningSession } from './types';

export interface LineParser {
  /** One JSON object from stdout; mutates the result and emits events. */
  line(o: any): void;
  /** After the process exited and before generic exit-code handling. */
  finish?(code: number | null): void;
}

export function emptyResult(sessionRef: string | null, costKind: AdapterResult['costKind']): AdapterResult {
  return { exitCode: null, sessionRef, structuredOutput: null, finalText: '', usage: null, costUsd: null, costKind, errorClass: null, error: null, retryAt: null, quota: [], degraded: [] };
}

/**
 * Spawn a headless CLI that prints one JSON object per line. Shared by the Antigravity, Grok and OpenCode adapters:
 * resource limits, the prompt on stdin, a redacted raw log, timeout, stop and exit-code classification.
 */
export function runJsonl(spec: {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  sessionDir: string;
  timeoutMs: number;
  limits?: Limits;
  result: AdapterResult;
  parser: LineParser;
}): RunningSession {
  const { result } = spec;
  const [cmd, finalArgs] = withLimits(spec.bin, spec.args, spec.limits);
  const child = spawn(cmd, finalArgs, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  child.stdin.on('error', () => undefined);
  child.stdin.end(spec.stdin);
  const rawLog = fs.createWriteStream(path.join(spec.sessionDir, 'agent-stream.jsonl'), { flags: 'a' });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr = (stderr + d.toString()).slice(-8000)));
  let stopReason: string | null = null;

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    rawLog.write(redact(line) + '\n');
    if (!line.startsWith('{')) return;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }
    try {
      spec.parser.line(o);
    } catch (e) {
      result.degraded.push(`parse_error:${(e as Error).message.slice(0, 80)}`);
    }
  });

  const timer = setTimeout(() => {
    stopReason = 'timeout';
    killTree(child);
  }, spec.timeoutMs);

  const done = new Promise<AdapterResult>((resolve) => {
    child.on('close', (code) => {
      clearTimeout(timer);
      rawLog.end();
      result.exitCode = code;
      spec.parser.finish?.(code);
      if (stopReason === 'timeout') {
        result.errorClass = 'timeout';
        result.error = `Agent melebihi batas waktu ${Math.round(spec.timeoutMs / 60000)} menit.`;
      } else if (stopReason) {
        result.errorClass = result.errorClass ?? 'stopped';
        result.error = result.error ?? `Dihentikan: ${stopReason}`;
      } else if (code !== 0 && !result.error) {
        result.error = redact(stderr.trim()).slice(0, 2000) || `exit code ${code}`;
        result.errorClass = classifyError(result.error);
      }
      if (result.errorClass === 'quota' && !result.quota.some((q) => q.source === 'reactive')) result.quota.push(reactiveQuota(result.error ?? ''));
      if (result.errorClass === 'quota' && !result.retryAt) result.retryAt = result.quota.find((q) => q.source === 'reactive')?.resetAt ?? null;
      resolve(result);
    });
    child.on('error', (err) => {
      result.error = String(err);
      result.errorClass = 'crash';
    });
  });

  return {
    pid: child.pid ?? null,
    done,
    stop: async (reason: string) => {
      stopReason = reason;
      killTree(child);
    },
  };
}

/**
 * A quota error without telemetry: block the pool, and when the provider gives no reset time try again after an
 * hour (the pool turns Unknown, a lenient pool lets one run verify) instead of blocking until an admin clears it.
 */
export function reactiveQuota(msg: string): QuotaObservation {
  const resetAt = parseRetry(msg) ?? new Date(Date.now() + 60 * 60_000);
  return { key: 'reactive', label: 'Quota error (dicoba lagi otomatis)', usedPct: 100, resetAt, source: 'reactive', confidence: 'low', raw: redact(msg).slice(0, 300) };
}

export function parseRetry(msg: string): Date | null {
  const m = msg.match(/(?:try again|retry) (?:in|after) (\d+)\s*(second|minute|hour|day)s?/i);
  if (!m) return null;
  const mult = { second: 1, minute: 60, hour: 3600, day: 86400 }[m[2].toLowerCase() as 'second'] ?? 60;
  return new Date(Date.now() + Number(m[1]) * mult * 1000);
}

/** The JSON object an agent ended with: the whole text, a fenced block, or the last balanced {...}. */
export function extractJson(text: string): Record<string, unknown> | null {
  const t = (text ?? '').trim();
  if (!t) return null;
  const tryParse = (s: string) => {
    try {
      const v = JSON.parse(s);
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const whole = tryParse(t);
  if (whole) return whole;
  const fences = [...t.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)];
  for (let i = fences.length - 1; i >= 0; i--) {
    const v = tryParse(fences[i][1].trim());
    if (v) return v;
  }
  // the parseable object that ends last; on a tie the outermost one
  let best: { start: number; end: number; value: Record<string, unknown> } | null = null;
  for (let start = t.indexOf('{'); start >= 0; start = t.indexOf('{', start + 1)) {
    const end = matchingBrace(t, start);
    if (end < 0 || (best && (end < best.end || (end === best.end && start > best.start)))) continue;
    const v = tryParse(t.slice(start, end + 1));
    if (v) best = { start, end, value: v };
  }
  return best?.value ?? null;
}

/** Index of the `}` closing the `{` at `start`, ignoring braces inside JSON strings; -1 when unbalanced. */
function matchingBrace(t: string, start: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

/** For runtimes without a native output schema: the contract goes into the prompt and the answer is parsed. */
export function schemaInstruction(schema: Record<string, unknown>): string {
  return [
    '',
    '## Output format',
    'When you are done, end your final message with ONE valid JSON object and nothing after it (no code fence around it). It must satisfy this JSON Schema:',
    '```json',
    JSON.stringify(schema, null, 2),
    '```',
  ].join('\n');
}

/**
 * Vendor session state (conversations) shared by every session home of one runtime, so a run can resume a
 * conversation that an earlier run (with its own isolated home) started.
 */
export function sharedStateDir(runtime: string, ...sub: string[]): string {
  const dir = path.join(config.dataDir, 'agent-state', runtime, ...sub);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); // conversations hold repository content
  return dir;
}

/** Symlink `target` at `link` if the target exists and the link does not. */
export function linkIfExists(target: string, link: string) {
  if (!fs.existsSync(target)) return;
  try {
    fs.lstatSync(link);
    return;
  } catch {
    /* missing: create it */
  }
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link);
}

export function fullPrompt(systemPrompt: string, prompt: string) {
  return systemPrompt ? `${systemPrompt}\n\n---\n\n${prompt}` : prompt;
}

/** First string parameter that looks like a file path. */
export function pathParam(params: Record<string, unknown> | undefined): string | null {
  if (!params) return null;
  for (const [k, v] of Object.entries(params)) if (typeof v === 'string' && /path|file|target|dir/i.test(k)) return v;
  return null;
}

/** Commands no adapter may run, whatever a repository allows. */
export const DENIED_COMMANDS = ['git push', 'git remote', 'sudo', 'curl', 'wget', 'docker', 'rm -rf /'];
