import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import type { AdapterCapabilities } from '@takt/shared';
import { run, scrubbedEnv, killTree, withLimits } from '../../common/exec';
import { redact } from '../../common/redact';
import { AdapterResult, AdapterStartOptions, AgentAdapter, AgentEvent, classifyError, MaterializedMcp, MaterializedSkill, ModelListing, RunningSession } from './types';
import { parseCodexModels } from './model-lists';

const tomlStr = (s: string) => JSON.stringify(s);

/**
 * Codex adapter: `codex exec --json`. Each session gets its own CODEX_HOME (config + MCP) and HOME
 * (Agent Skills under ~/.agents/skills), so user-level config/skills never leak into a run.
 * File reads are not reported as structured events by Codex; we only emit what it reports
 * (commands, file changes, MCP calls) and never infer reads from prose.
 */
export class CodexAdapter implements AgentAdapter {
  readonly runtime = 'codex';
  constructor(private bin = process.env.HW_CODEX_BIN ?? 'codex', private userCodexHome = process.env.HW_CODEX_HOME ?? path.join(os.homedir(), '.codex')) {}

  /** The catalog this Codex build offers the login (refreshed from the server, bundled when offline). */
  async listModels(scratchDir: string): Promise<ModelListing> {
    const r = await run(this.bin, ['debug', 'models'], { timeoutMs: 60_000, env: scrubbedEnv(), cwd: scratchDir });
    if (r.code !== 0) throw new Error(redact(r.stderr || r.stdout).replace(/\s+/g, ' ').slice(0, 200) || `exit ${r.code}`);
    return { models: parseCodexModels(r.stdout), source: 'cli', from: 'codex debug models' };
  }

  async getStatus() {
    const r = await run(this.bin, ['--version'], { timeoutMs: 15_000, env: scrubbedEnv() });
    const version = r.code === 0 ? r.stdout.trim().replace(/^codex-cli\s*/, '') : null;
    const authed = fs.existsSync(path.join(this.userCodexHome, 'auth.json'));
    return { installed: r.code === 0, version, healthy: r.code === 0 && authed, detail: authed ? undefined : 'auth.json tidak ditemukan (codex login diperlukan)' };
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
      toolApproval: 'sandbox',
      skillFormat: 'native',
      mcpTransports: ['stdio', 'http'],
      quotaVisibility: 'direct',
      structuredOutput: true,
      roles: ['orchestrator', 'planner', 'designer', 'developer', 'reviewer', 'researcher', 'data_analyst'],
      notes: [
        'exec --json events: command_execution, file_change, mcp_tool_call, todo_list, turn.completed usage.',
        'Tidak ada event baca file terstruktur; aktivitas baca ditampilkan sebagai command.',
        'Quota dibaca via app-server account/rateLimits/read (primary 5h + weekly).',
        'Sandbox: read-only untuk planner/reviewer, workspace-write untuk developer.',
      ],
    };
  }

  async sendMessage() {
    return { supported: false as const, reason: 'codex exec tidak menerima pesan saat berjalan; gunakan `codex exec resume`.' };
  }

  private sessionHome(sessionDir: string) {
    const codexHome = path.join(sessionDir, 'codex-home');
    const home = path.join(sessionDir, 'home');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
    const auth = path.join(this.userCodexHome, 'auth.json');
    const link = path.join(codexHome, 'auth.json');
    // credential materialized only by reference (symlink) so token refreshes stay in one place
    if (fs.existsSync(auth) && !fs.existsSync(link)) fs.symlinkSync(auth, link);
    return { codexHome, home };
  }

  prepareSkills(sessionDir: string, skills: MaterializedSkill[]) {
    if (!skills.length) return { mode: 'none' as const, promptAddendum: '' };
    const { home } = this.sessionHome(sessionDir);
    for (const s of skills) fs.cpSync(s.dir, path.join(home, '.agents', 'skills', s.slug), { recursive: true });
    return { mode: 'native' as const, promptAddendum: `Skills tersedia: ${skills.map((s) => s.slug).join(', ')}.` };
  }

  prepareMcp(sessionDir: string, servers: MaterializedMcp[]) {
    const { codexHome } = this.sessionHome(sessionDir);
    const lines: string[] = [];
    for (const s of servers) {
      const key = s.name.replace(/[^a-zA-Z0-9_-]/g, '_');
      lines.push(`[mcp_servers.${key}]`);
      if (s.transport === 'stdio') {
        lines.push(`command = ${tomlStr(s.command ?? '')}`);
        lines.push(`args = [${(s.args ?? []).map(tomlStr).join(', ')}]`);
        if (s.env && Object.keys(s.env).length) lines.push(`env = { ${Object.entries(s.env).map(([k, v]) => `${k} = ${tomlStr(v)}`).join(', ')} }`);
      } else {
        lines.push(`url = ${tomlStr(s.url ?? '')}`);
        if (s.headers && Object.keys(s.headers).length) lines.push(`http_headers = { ${Object.entries(s.headers).map(([k, v]) => `${tomlStr(k)} = ${tomlStr(v)}`).join(', ')} }`);
      }
      if (s.tools?.length && !s.tools.includes('*')) lines.push(`enabled_tools = [${s.tools.map(tomlStr).join(', ')}]`);
      // exec runs non-interactively (approval policy never): granted tools were already approved in the registry
      lines.push('default_tools_approval_mode = "approve"');
      lines.push('');
    }
    fs.writeFileSync(path.join(codexHome, 'config.toml'), lines.join('\n'), { mode: 0o600 });
    return { supported: true, detail: path.join(codexHome, 'config.toml') };
  }

  start(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent, opts.resumeSessionRef ?? undefined);
  }

  resume(opts: AdapterStartOptions & { resumeSessionRef: string }, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent, opts.resumeSessionRef);
  }

  private spawnRun(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void, resumeRef?: string): RunningSession {
    const { codexHome, home } = this.sessionHome(opts.sessionDir);
    this.prepareMcp(opts.sessionDir, opts.mcp);
    this.prepareSkills(opts.sessionDir, opts.skills);
    const args = ['exec', '--json', '--skip-git-repo-check', '-C', opts.cwd, '-s', opts.readOnly ? 'read-only' : 'workspace-write'];
    if (opts.modelId) args.push('-m', opts.modelId);
    for (const d of opts.addDirs) args.push('--add-dir', d);
    if (opts.outputSchema) {
      const f = path.join(opts.sessionDir, 'codex-output-schema.json');
      fs.writeFileSync(f, JSON.stringify(strictSchema(opts.outputSchema)));
      args.push('--output-schema', f);
    }
    const lastMsgFile = path.join(opts.sessionDir, 'codex-last-message.txt');
    args.push('-o', lastMsgFile);
    if (resumeRef) args.push('resume', resumeRef);
    args.push('-');
    const fullPrompt = opts.systemPrompt ? `${opts.systemPrompt}\n\n---\n\n${opts.prompt}` : opts.prompt;
    const [cmd, finalArgs] = withLimits(this.bin, args, opts.limits);
    const child = spawn(cmd, finalArgs, { cwd: opts.cwd, env: scrubbedEnv({ ...opts.env, CODEX_HOME: codexHome, HOME: home }), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    child.stdin.end(fullPrompt);
    const rawLog = fs.createWriteStream(path.join(opts.sessionDir, 'agent-stream.jsonl'), { flags: 'a' });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d.toString()).slice(-8000)));
    const result: AdapterResult = { exitCode: null, sessionRef: resumeRef ?? null, structuredOutput: null, finalText: '', usage: null, costUsd: null, costKind: 'subscription', errorClass: null, error: null, retryAt: null, quota: [], degraded: [] };
    let stopReason: string | null = null;
    let lastAgentMessage = '';

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      rawLog.write(redact(line) + '\n');
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        return;
      }
      const item = o.item ?? {};
      switch (o.type) {
        case 'thread.started':
          result.sessionRef = o.thread_id;
          onEvent({ kind: 'started', data: { sessionRef: o.thread_id, model: opts.modelId } });
          break;
        case 'item.started':
          if (item.type === 'command_execution') onEvent({ kind: 'command.running', data: { command: String(item.command ?? '').slice(0, 500), itemId: item.id } });
          else if (item.type === 'mcp_tool_call') onEvent({ kind: 'tool', data: { name: `mcp__${item.server}__${item.tool}` } });
          break;
        case 'item.completed':
          if (item.type === 'agent_message') {
            lastAgentMessage = item.text ?? '';
            onEvent({ kind: 'message', data: { text: String(item.text ?? '').slice(0, 1500) } });
          } else if (item.type === 'command_execution') {
            onEvent({ kind: 'command.finished', data: { itemId: item.id, exitCode: item.exit_code, isError: item.status === 'failed' } });
          } else if (item.type === 'file_change') {
            for (const ch of item.changes ?? []) onEvent({ kind: 'file.editing', data: { path: ch.path, change: ch.kind } });
          } else if (item.type === 'reasoning') {
            onEvent({ kind: 'thinking', data: {} });
          } else if (item.type === 'todo_list') {
            const items = item.items ?? [];
            onEvent({ kind: 'progress', data: { done: items.filter((i: any) => i.completed).length, total: items.length } });
          } else if (item.type === 'web_search') {
            onEvent({ kind: 'tool', data: { name: 'web_search' } });
          } else if (item.type === 'error') {
            onEvent({ kind: 'message', data: { text: `error: ${String(item.message ?? '').slice(0, 500)}` } });
          }
          break;
        case 'turn.completed': {
          const u = o.usage ?? {};
          result.usage = { inputTokens: u.input_tokens ?? 0, outputTokens: (u.output_tokens ?? 0) + (u.reasoning_output_tokens ?? 0), cachedTokens: u.cached_input_tokens ?? 0 };
          onEvent({ kind: 'usage', data: { ...result.usage, costKind: 'subscription' } });
          break;
        }
        case 'turn.failed':
        case 'error': {
          const msg = String(o.error?.message ?? o.message ?? 'error');
          result.error = redact(msg).slice(0, 2000);
          result.errorClass = classifyError(msg);
          if (result.errorClass === 'quota') result.quota.push({ key: 'reactive', label: 'Quota error', usedPct: 100, resetAt: parseRetry(msg), source: 'reactive', confidence: 'medium', raw: msg.slice(0, 300) });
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
        let finalText = lastAgentMessage;
        try {
          if (fs.existsSync(lastMsgFile)) finalText = fs.readFileSync(lastMsgFile, 'utf8') || finalText;
        } catch {
          /* ignore */
        }
        result.finalText = finalText;
        if (opts.outputSchema && finalText) {
          try {
            result.structuredOutput = JSON.parse(finalText.trim().replace(/^```json\s*|```$/g, ''));
          } catch {
            result.degraded.push('structured_output_parse_failed');
          }
        }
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
        if (result.errorClass === 'quota' && !result.retryAt) result.retryAt = parseRetry(result.error ?? '');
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

function parseRetry(msg: string): Date | null {
  const m = msg.match(/try again (?:in|after) (\d+)\s*(second|minute|hour|day)s?/i);
  if (!m) return null;
  const mult = { second: 1, minute: 60, hour: 3600, day: 86400 }[m[2].toLowerCase() as 'second'] ?? 60;
  return new Date(Date.now() + Number(m[1]) * mult * 1000);
}

/** OpenAI structured outputs require additionalProperties:false and every property listed as required. */
function strictSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(strictSchema);
  const out: any = { ...schema };
  if (out.type === 'object' && out.properties) {
    out.additionalProperties = false;
    out.required = Object.keys(out.properties);
    out.properties = Object.fromEntries(
      Object.entries(out.properties).map(([k, v]: [string, any]) => {
        const s = strictSchema(v);
        // optional fields become nullable so they can still be "required"
        if (!(schema.required ?? []).includes(k) && s && s.type && !Array.isArray(s.type)) return [k, { ...s, type: [s.type, 'null'] }];
        return [k, s];
      }),
    );
  }
  if (out.items) out.items = strictSchema(out.items);
  return out;
}
