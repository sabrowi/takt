import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { randomUUID } from 'crypto';
import type { AdapterCapabilities } from '@takt/shared';
import { run, scrubbedEnv, killTree, withLimits } from '../../common/exec';
import { redact } from '../../common/redact';
import {
  AdapterResult,
  AdapterStartOptions,
  AgentAdapter,
  AgentEvent,
  classifyError,
  MaterializedMcp,
  MaterializedSkill,
  ModelListing,
  QuotaObservation,
  RunningSession,
} from './types';
import { CLAUDE_CATALOG } from './model-lists';

/** Quota windows from a stream-json `rate_limit_event` (`rate_limit_info` object). */
export function claudeRateLimitObservations(info: any): QuotaObservation[] {
  const windows = info?.unifiedWindows ?? {};
  const obs: QuotaObservation[] = Object.entries(windows).map(([k, w]: [string, any]) => ({
    key: k,
    label: k === 'five_hour' ? '5-hour window' : k === 'seven_day' ? 'Weekly window' : k,
    usedPct: typeof w.utilization === 'number' ? Math.round(w.utilization * 1000) / 10 : null,
    resetAt: w.resetsAt ? new Date(w.resetsAt * 1000) : null,
    status: w.status,
    source: 'direct',
    confidence: 'high',
  }));
  if (!obs.length && info?.rateLimitType) {
    obs.push({ key: info.rateLimitType, label: info.rateLimitType, usedPct: null, resetAt: info.resetsAt ? new Date(info.resetsAt * 1000) : null, status: info.status, source: 'direct', confidence: 'medium' });
  }
  return obs;
}

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/**
 * Claude Code adapter: headless `claude -p --output-format stream-json`.
 * Native: structured events, resume (--resume), skills (session plugin dir), MCP (--mcp-config --strict-mcp-config),
 * structured output (--json-schema), quota telemetry (rate_limit_event).
 */
export class ClaudeCodeAdapter implements AgentAdapter {
  readonly runtime = 'claude_code';
  constructor(private bin = process.env.HW_CLAUDE_BIN ?? 'claude') {}

  /** Claude Code cannot list models: offer the built-in catalog; each pick is still verified with a real call. */
  async listModels(): Promise<ModelListing> {
    return { models: CLAUDE_CATALOG, source: 'catalog', from: 'katalog bawaan Takt (Claude Code tidak punya perintah daftar model)' };
  }

  async getStatus() {
    const r = await run(this.bin, ['--version'], { timeoutMs: 15_000, env: scrubbedEnv() });
    const version = r.code === 0 ? r.stdout.trim().split(' ')[0] : null;
    return { installed: r.code === 0, version, healthy: r.code === 0, detail: r.code === 0 ? undefined : r.stderr.slice(0, 200) };
  }

  async discoverCapabilities(): Promise<AdapterCapabilities> {
    const st = await this.getStatus();
    return {
      runtime: this.runtime,
      version: st.version,
      installed: st.installed,
      validated: st.installed,
      nativeStructuredEvents: true,
      nonInteractive: true,
      resume: 'native',
      toolApproval: 'allowlist',
      skillFormat: 'native',
      mcpTransports: ['stdio', 'http'],
      quotaVisibility: 'direct',
      structuredOutput: true,
      roles: ['orchestrator', 'planner', 'designer', 'developer', 'reviewer', 'researcher', 'data_analyst'],
      notes: [
        'stream-json events: tool_use (Read/Edit/Bash/…), rate_limit_event (five_hour/seven_day utilization).',
        'Skills dimaterialisasi sebagai plugin sesi (--plugin-dir).',
        'Mid-run sendMessage tidak didukung pada mode -p; gunakan resume.',
      ],
    };
  }

  async sendMessage() {
    return { supported: false as const, reason: 'Claude Code -p tidak menerima pesan saat berjalan; gunakan resume dengan session id.' };
  }

  prepareSkills(sessionDir: string, skills: MaterializedSkill[]) {
    if (!skills.length) return { mode: 'none' as const, promptAddendum: '' };
    const plug = path.join(sessionDir, 'claude-plugin');
    fs.mkdirSync(path.join(plug, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(plug, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'takt-session', version: '1.0.0', description: 'Takt session skills (read-only snapshot)' }));
    for (const s of skills) {
      const dest = path.join(plug, 'skills', s.slug);
      fs.cpSync(s.dir, dest, { recursive: true });
    }
    return { mode: 'native' as const, promptAddendum: `Skills tersedia (namespace takt-session): ${skills.map((s) => s.slug).join(', ')}.` };
  }

  prepareMcp(sessionDir: string, servers: MaterializedMcp[]) {
    const cfg: Record<string, unknown> = {};
    for (const s of servers) {
      cfg[s.name] = s.transport === 'stdio' ? { type: 'stdio', command: s.command, args: s.args ?? [], env: s.env ?? {} } : { type: 'http', url: s.url, headers: s.headers ?? {} };
    }
    const file = path.join(sessionDir, 'claude-mcp.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: cfg }, null, 2), { mode: 0o600 });
    return { supported: true, detail: file };
  }

  private buildArgs(opts: AdapterStartOptions, resumeRef?: string): string[] {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project'];
    if (opts.modelId) args.push('--model', opts.modelId);
    const builtin = opts.readOnly ? ['Read', 'Glob', 'Grep', 'Bash', 'TodoWrite'] : ['Read', 'Glob', 'Grep', 'Bash', 'Edit', 'Write', 'MultiEdit', 'TodoWrite'];
    if (opts.skills.length) builtin.push('Skill');
    args.push('--tools', builtin.join(','));
    const allowed = opts.readOnly ? ['Read', 'Glob', 'Grep', 'TodoWrite'] : ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'MultiEdit', 'TodoWrite'];
    if (opts.skills.length) allowed.push('Skill');
    for (const c of opts.allowedCommands) allowed.push(`Bash(${c}:*)`);
    for (const s of opts.mcp) for (const t of s.tools ?? ['*']) allowed.push(t === '*' ? `mcp__${s.name}` : `mcp__${s.name}__${t}`);
    args.push('--allowedTools', ...allowed);
    // hard denials win over any allowlist entry
    args.push('--disallowedTools', 'WebFetch', 'WebSearch', 'Bash(git push:*)', 'Bash(git remote:*)', 'Bash(sudo:*)', 'Bash(rm -rf /:*)', 'Bash(docker:*)', 'Bash(curl:*)', 'Bash(wget:*)');
    args.push('--permission-mode', opts.readOnly ? 'default' : 'acceptEdits');
    if (opts.mcp.length) {
      const prep = this.prepareMcp(opts.sessionDir, opts.mcp);
      args.push('--mcp-config', prep.detail, '--strict-mcp-config');
    } else {
      args.push('--strict-mcp-config');
    }
    if (opts.skills.length) {
      this.prepareSkills(opts.sessionDir, opts.skills);
      args.push('--plugin-dir', path.join(opts.sessionDir, 'claude-plugin'));
    }
    for (const d of opts.addDirs) args.push('--add-dir', d);
    if (opts.outputSchema) args.push('--json-schema', JSON.stringify(opts.outputSchema));
    if (opts.systemPrompt) args.push('--append-system-prompt', opts.systemPrompt);
    if (resumeRef) args.push('--resume', resumeRef);
    else args.push('--session-id', randomUUID());
    return args;
  }

  start(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent, opts.resumeSessionRef ?? undefined);
  }

  resume(opts: AdapterStartOptions & { resumeSessionRef: string }, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent, opts.resumeSessionRef);
  }

  private spawnRun(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void, resumeRef?: string): RunningSession {
    const args = this.buildArgs(opts, resumeRef);
    const [cmd, finalArgs] = withLimits(this.bin, args, opts.limits);
    const child = spawn(cmd, finalArgs, {
      cwd: opts.cwd,
      env: scrubbedEnv({ ...opts.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    child.stdin.end(opts.prompt);
    const rawLog = fs.createWriteStream(path.join(opts.sessionDir, 'agent-stream.jsonl'), { flags: 'a' });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d.toString()).slice(-8000)));

    const result: AdapterResult = { exitCode: null, sessionRef: resumeRef ?? null, structuredOutput: null, finalText: '', usage: null, costUsd: null, costKind: 'estimated', errorClass: null, error: null, retryAt: null, quota: [], degraded: [] };
    let stopReason: string | null = null;
    const toolNames = new Map<string, string>();

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      rawLog.write(redact(line) + '\n');
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        return;
      }
      switch (o.type) {
        case 'system':
          if (o.subtype === 'init') {
            result.sessionRef = o.session_id ?? result.sessionRef;
            onEvent({ kind: 'started', data: { model: o.model, tools: o.tools, sessionRef: o.session_id, mcp: (o.mcp_servers ?? []).map((m: any) => `${m.name}:${m.status}`) } });
          }
          break;
        case 'assistant':
          for (const c of o.message?.content ?? []) {
            if (c.type === 'text' && c.text?.trim()) onEvent({ kind: 'message', data: { text: c.text.slice(0, 1500) } });
            else if (c.type === 'thinking') onEvent({ kind: 'thinking', data: {} }); // content is private, never stored
            else if (c.type === 'tool_use') {
              toolNames.set(c.id, c.name);
              const input = c.input ?? {};
              if (READ_TOOLS.has(c.name)) onEvent({ kind: 'file.reading', data: { tool: c.name, path: input.file_path ?? input.path ?? input.pattern ?? null } });
              else if (EDIT_TOOLS.has(c.name)) onEvent({ kind: 'file.editing', data: { tool: c.name, path: input.file_path ?? input.notebook_path ?? null } });
              else if (c.name === 'Bash') onEvent({ kind: 'command.running', data: { command: String(input.command ?? '').slice(0, 500), toolUseId: c.id } });
              else if (c.name === 'TodoWrite') {
                const todos = (input.todos ?? []) as Array<{ status: string; content: string }>;
                onEvent({ kind: 'progress', data: { done: todos.filter((t) => t.status === 'completed').length, total: todos.length, current: todos.find((t) => t.status === 'in_progress')?.content ?? null } });
              } else if (c.name !== 'StructuredOutput') onEvent({ kind: 'tool', data: { name: c.name } });
            }
          }
          break;
        case 'user':
          for (const c of o.message?.content ?? []) {
            if (c.type === 'tool_result' && toolNames.get(c.tool_use_id) === 'Bash') {
              onEvent({ kind: 'command.finished', data: { toolUseId: c.tool_use_id, isError: !!c.is_error } });
            }
          }
          break;
        case 'rate_limit_event': {
          const info = o.rate_limit_info ?? {};
          const obs = claudeRateLimitObservations(info);
          result.quota.push(...obs);
          onEvent({ kind: 'quota', data: { observations: obs, status: info.status, overage: info.overageStatus } });
          if (info.status === 'rejected') {
            result.errorClass = 'quota';
            result.retryAt = info.resetsAt ? new Date(info.resetsAt * 1000) : null;
          }
          break;
        }
        case 'result': {
          result.sessionRef = o.session_id ?? result.sessionRef;
          result.finalText = typeof o.result === 'string' ? o.result : '';
          result.structuredOutput = o.structured_output ?? null;
          if (!result.structuredOutput && result.finalText) {
            try {
              result.structuredOutput = JSON.parse(result.finalText);
            } catch {
              /* plain text */
            }
          }
          const u = o.usage ?? {};
          result.usage = { inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), outputTokens: u.output_tokens ?? 0, cachedTokens: u.cache_read_input_tokens ?? 0 };
          result.costUsd = typeof o.total_cost_usd === 'number' ? o.total_cost_usd : null;
          onEvent({ kind: 'usage', data: { ...result.usage, costUsd: result.costUsd, costKind: 'estimated', durationMs: o.duration_ms, turns: o.num_turns } });
          if (o.is_error) {
            result.error = redact(String(o.result ?? o.subtype ?? 'error')).slice(0, 2000);
            result.errorClass = result.errorClass ?? classifyError(result.error);
          }
          if (Array.isArray(o.permission_denials) && o.permission_denials.length) {
            onEvent({ kind: 'tool', data: { name: 'permission_denied', denials: o.permission_denials.map((d: any) => d.tool_name).slice(0, 20) } });
          }
          break;
        }
      }
    });

    const timer = setTimeout(() => {
      stopReason = 'timeout';
      killTree(child);
    }, opts.timeoutMs);

    const done = new Promise<AdapterResult>((resolve) => {
      child.on('close', (code) => {
        clearTimeout(timer);
        rawLog.end();
        result.exitCode = code;
        if (stopReason === 'timeout') {
          result.errorClass = 'timeout';
          result.error = `Agent melebihi batas waktu ${Math.round(opts.timeoutMs / 60000)} menit.`;
        } else if (stopReason) {
          result.errorClass = result.errorClass ?? 'stopped';
          result.error = result.error ?? `Dihentikan: ${stopReason}`;
        } else if (code !== 0 && !result.error) {
          result.error = redact(stderr.trim()).slice(0, 2000) || `exit code ${code}`;
          result.errorClass = classifyError(result.error);
        }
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
}
