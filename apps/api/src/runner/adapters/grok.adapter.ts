import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { AdapterCapabilities } from '@takt/shared';
import { run, scrubbedEnv } from '../../common/exec';
import { redact } from '../../common/redact';
import { AdapterResult, AdapterStartOptions, AgentAdapter, AgentEvent, classifyError, MaterializedMcp, MaterializedSkill, ModelListing, RunningSession } from './types';
import { parseGrokModels } from './model-lists';
import { DENIED_COMMANDS, emptyResult, extractJson, fullPrompt, LineParser, linkIfExists, pathParam, runJsonl, sharedStateDir } from './jsonl-run';

const READ_TOOLS = new Set(['read_file', 'list_dir', 'grep', 'glob']);
const EDIT_TOOLS = new Set(['write', 'search_replace', 'edit', 'edit_file', 'delete']);
const SHELL_TOOLS = new Set(['run_terminal_cmd', 'run_terminal_command', 'bash', 'Shell']);
/** Tools a coding run has no business with: media generation, persistent schedules, the interactive question tool
 * (a headless run cannot be answered; the takt-workspace MCP request_human_input is the way to ask). */
const GROK_DISALLOWED = ['image_gen', 'image_edit', 'image_to_video', 'reference_to_video', 'scheduler_create', 'scheduler_delete', 'scheduler_list', 'send_feedback', 'ask_user_question'];
const tomlStr = (s: string) => JSON.stringify(s);
const mcpName = (n: string) => n.replace(/[^a-zA-Z0-9_-]/g, '_');

/** Session GROK_HOME: our MCP servers only, and none of the Claude/Codex/Cursor config grok would otherwise import. */
export function grokConfigToml(servers: MaterializedMcp[]): string {
  const lines = ['[compat.claude]', 'agents = false', 'hooks = false', 'mcps = false', 'rules = false', 'skills = false', '', '[compat.codex]', 'hooks = false', 'skills = false', '', '[compat.cursor]', 'agents = false', 'hooks = false', 'mcps = false', ''];
  for (const s of servers) {
    lines.push(`[mcp_servers.${mcpName(s.name)}]`);
    if (s.transport === 'stdio') {
      lines.push(`command = ${tomlStr(s.command ?? '')}`, `args = [${(s.args ?? []).map(tomlStr).join(', ')}]`);
      if (s.env && Object.keys(s.env).length) lines.push(`env = { ${Object.entries(s.env).map(([k, v]) => `${k} = ${tomlStr(v)}`).join(', ')} }`);
    } else {
      lines.push(`url = ${tomlStr(s.url ?? '')}`);
      if (s.headers && Object.keys(s.headers).length) lines.push(`headers = { ${Object.entries(s.headers).map(([k, v]) => `${tomlStr(k)} = ${tomlStr(v)}`).join(', ')} }`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Grok Build adapter: headless `grok -p --output-format streaming-messages-json` (Messages-API wire format, like
 * Claude Code's stream-json), `--json-schema` for structured output, `-s/--resume` for sessions.
 * Each session gets its own GROK_HOME and HOME; login is symlinked and sessions live in a shared store.
 * Grok has no non-interactive quota command, so exhaustion (HTTP 402 "usage balance exhausted") is reactive.
 */
export class GrokAdapter implements AgentAdapter {
  readonly runtime = 'grok';
  constructor(private bin = process.env.HW_GROK_BIN ?? 'grok', private userGrokHome = process.env.HW_GROK_HOME ?? path.join(os.homedir(), '.grok')) {}

  async getStatus() {
    const r = await run(this.bin, ['--version'], { timeoutMs: 15_000, env: scrubbedEnv() });
    const version = r.code === 0 ? (r.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? r.stdout.trim()) : null;
    const authed = fs.existsSync(path.join(this.userGrokHome, 'auth.json'));
    return { installed: r.code === 0, version, healthy: r.code === 0 && authed, detail: r.code !== 0 ? 'grok tidak ditemukan' : authed ? undefined : 'belum login (jalankan grok login)' };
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
      skillFormat: 'prompt_injection',
      mcpTransports: ['stdio', 'http'],
      quotaVisibility: 'reactive',
      structuredOutput: true,
      roles: ['orchestrator', 'planner', 'designer', 'developer', 'reviewer', 'researcher', 'data_analyst'],
      notes: [
        'streaming-messages-json: tool_use/tool_result, result dengan structured_output, usage dan total_cost_usd.',
        'GROK_HOME dan HOME per sesi; impor config Claude/Codex/Cursor dimatikan; memory lintas sesi dimatikan.',
        'Izin mode dontAsk: hanya perintah allowlist, MCP sesi dan edit di workspace; selain itu ditolak tanpa menunggu.',
        'Quota tidak bisa dibaca dari CLI; saldo habis (HTTP 402) memblok pool lalu dicoba lagi tiap jam.',
        'Format event tool divalidasi dari dokumentasi resmi; belum dari run nyata (saldo Grok Build habis saat adapter dibuat).',
      ],
    };
  }

  async sendMessage() {
    return { supported: false as const, reason: 'grok -p tidak menerima pesan saat berjalan; gunakan --resume.' };
  }

  sessionHomes(sessionDir: string) {
    const grokHome = path.join(sessionDir, 'grok-home');
    const home = path.join(sessionDir, 'grok-userhome');
    fs.mkdirSync(grokHome, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    linkIfExists(path.join(this.userGrokHome, 'auth.json'), path.join(grokHome, 'auth.json'));
    linkIfExists(sharedStateDir('grok', 'sessions'), path.join(grokHome, 'sessions'));
    return { grokHome, home };
  }

  prepareSkills(_sessionDir: string, skills: MaterializedSkill[]) {
    // native skill loading is not validated for grok yet: the runner injects skill bodies into the prompt
    return { mode: skills.length ? ('prompt_injection' as const) : ('none' as const), promptAddendum: '' };
  }

  prepareMcp(sessionDir: string, servers: MaterializedMcp[]) {
    const file = path.join(this.sessionHomes(sessionDir).grokHome, 'config.toml');
    fs.writeFileSync(file, grokConfigToml(servers), { mode: 0o600 });
    return { supported: true, detail: file };
  }

  /**
   * dontAsk: anything no allow rule covers is refused at once (a headless run can never wait on a prompt).
   * Allow: the run's commands, its MCP servers and, when writing, edits under the workspace. Deny always wins.
   */
  buildArgs(opts: Pick<AdapterStartOptions, 'cwd' | 'modelId' | 'readOnly' | 'allowedCommands' | 'mcp' | 'addDirs' | 'outputSchema'>, session: { resume?: string; id?: string }): string[] {
    const args = ['--output-format', 'streaming-messages-json', '--no-memory', '--disable-web-search', '--permission-mode', 'dontAsk'];
    if (opts.modelId) args.push('-m', opts.modelId);
    for (const c of opts.allowedCommands) args.push('--allow', `Bash(${c} *)`);
    for (const s of opts.mcp) {
      const server = mcpName(s.name);
      for (const t of s.tools?.length ? s.tools : ['*']) args.push('--allow', `MCPTool(${server}__${t})`);
    }
    if (opts.readOnly) args.push('--deny', 'Edit', '--deny', 'Write');
    else for (const d of [opts.cwd, ...opts.addDirs]) args.push('--allow', `Edit(${d}/**)`);
    for (const c of DENIED_COMMANDS) args.push('--deny', `Bash(${c})`);
    args.push('--deny', 'WebFetch', '--deny', 'WebSearch', '--disallowed-tools', GROK_DISALLOWED.join(','));
    for (const d of opts.addDirs) args.push('--add-dir', d);
    if (opts.outputSchema) args.push('--json-schema', JSON.stringify(opts.outputSchema));
    if (session.resume) args.push('--resume', session.resume);
    else args.push('-s', session.id ?? randomUUID());
    args.push('-p');
    return args;
  }

  start(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent, opts.resumeSessionRef ?? undefined);
  }

  resume(opts: AdapterStartOptions & { resumeSessionRef: string }, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent, opts.resumeSessionRef);
  }

  private spawnRun(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void, resumeRef?: string): RunningSession {
    const { grokHome, home } = this.sessionHomes(opts.sessionDir);
    this.prepareMcp(opts.sessionDir, opts.mcp);
    const id = resumeRef ? undefined : randomUUID();
    const result = emptyResult(resumeRef ?? id ?? null, 'estimated');
    return runJsonl({
      bin: this.bin,
      args: this.buildArgs(opts, { resume: resumeRef, id }),
      cwd: opts.cwd,
      env: scrubbedEnv({ ...opts.env, GROK_HOME: grokHome, HOME: home }),
      stdin: fullPrompt(opts.systemPrompt, opts.prompt),
      sessionDir: opts.sessionDir,
      timeoutMs: opts.timeoutMs,
      limits: opts.limits,
      result,
      parser: grokParser(result, onEvent, { wantsSchema: !!opts.outputSchema, model: opts.modelId }),
    });
  }

  /** `grok models` with the session homes (login linked in). */
  async listModels(scratchDir: string): Promise<ModelListing> {
    const { grokHome, home } = this.sessionHomes(scratchDir);
    fs.writeFileSync(path.join(grokHome, 'config.toml'), grokConfigToml([]));
    const r = await run(this.bin, ['models'], { timeoutMs: 60_000, env: scrubbedEnv({ GROK_HOME: grokHome, HOME: home }), cwd: scratchDir });
    const models = parseGrokModels(r.stdout);
    if (!models.length) throw new Error(redact(r.stderr || r.stdout).replace(/\s+/g, ' ').slice(0, 200) || `exit ${r.code}`);
    return { models, source: 'cli', from: 'grok models' };
  }

  async verifyModel(modelId: string, scratchDir: string) {
    const { grokHome, home } = this.sessionHomes(scratchDir);
    fs.writeFileSync(path.join(grokHome, 'config.toml'), grokConfigToml([]));
    const r = await run(this.bin, ['--output-format', 'json', '--no-memory', '--tools', '', '-m', modelId, '-p', 'Reply with OK'], { timeoutMs: 120_000, env: scrubbedEnv({ GROK_HOME: grokHome, HOME: home }), cwd: scratchDir });
    try {
      const j = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
      const ok = j.is_error === false || (j.is_error == null && typeof j.text === 'string' && r.code === 0);
      return { ok, note: ok ? `model ${modelId}: ${String(j.text ?? j.result ?? '').trim().slice(0, 40)}` : String(j.result ?? j.error ?? j.message ?? 'error').slice(0, 200) };
    } catch {
      return { ok: false, note: redact(r.stderr || r.stdout).replace(/\s+/g, ' ').slice(0, 200) || `exit ${r.code}` };
    }
  }
}

/** Messages-API stream (streaming-messages-json) → normalized events and the run result. Exported for tests. */
export function grokParser(result: AdapterResult, onEvent: (e: AgentEvent) => void, ctx: { wantsSchema: boolean; model: string | null }): LineParser {
  const tools = new Map<string, string>();
  let started = false;
  const begin = (id: string | undefined) => {
    if (id) result.sessionRef = id;
    if (!started) {
      started = true;
      onEvent({ kind: 'started', data: { sessionRef: result.sessionRef, model: ctx.model } });
    }
  };
  const fail = (msg: string) => {
    result.error = redact(msg).slice(0, 2000);
    result.errorClass = classifyError(msg);
  };
  return {
    line(o) {
      switch (o.type) {
        case 'system':
          if (o.subtype === 'init') begin(o.session_id);
          break;
        case 'assistant':
          begin(o.session_id);
          if (o.parent_tool_use_id) break; // a subagent's own steps: its parent's tool call already reports it
          for (const c of o.message?.content ?? []) {
            if (c.type === 'text' && c.text) onEvent({ kind: 'message', data: { text: String(c.text).slice(0, 1500) } });
            else if (c.type === 'thinking') onEvent({ kind: 'thinking', data: {} });
            else if (c.type === 'tool_use') {
              const name = String(c.name ?? 'tool');
              tools.set(c.id, name);
              const input = c.input ?? {};
              if (READ_TOOLS.has(name)) onEvent({ kind: 'file.reading', data: { path: pathParam(input) } });
              else if (EDIT_TOOLS.has(name)) onEvent({ kind: 'file.editing', data: { path: pathParam(input) } });
              else if (SHELL_TOOLS.has(name)) onEvent({ kind: 'command.running', data: { command: String(input.command ?? input.cmd ?? '').slice(0, 500), toolUseId: c.id } });
              // MCP tools are reached through the use_tool meta-tool (server__tool) or directly by that name
              else if (name === 'use_tool') onEvent({ kind: 'tool', data: { name: String(input.name ?? input.tool_name ?? input.tool ?? name) } });
              else onEvent({ kind: 'tool', data: { name } });
            } else if (c.type === 'server_tool_use') onEvent({ kind: 'tool', data: { name: String(c.name ?? 'server_tool') } });
          }
          break;
        case 'user':
          for (const c of o.message?.content ?? []) {
            if (c.type === 'tool_result' && SHELL_TOOLS.has(tools.get(c.tool_use_id) ?? '')) onEvent({ kind: 'command.finished', data: { toolUseId: c.tool_use_id, isError: !!c.is_error } });
          }
          break;
        case 'result': {
          begin(o.session_id);
          result.finalText = typeof o.result === 'string' ? o.result : '';
          const so = o.structured_output ?? o.structuredOutput;
          result.structuredOutput = so && typeof so === 'object' ? so : ctx.wantsSchema ? extractJson(result.finalText) : null;
          const u = o.usage ?? {};
          result.usage = { inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), outputTokens: (u.output_tokens ?? 0) + (u.reasoning_tokens ?? 0), cachedTokens: u.cache_read_input_tokens ?? 0 };
          result.costUsd = typeof o.total_cost_usd === 'number' ? o.total_cost_usd : null;
          onEvent({ kind: 'usage', data: { ...result.usage, costUsd: result.costUsd, costKind: 'estimated', durationMs: o.duration_ms, turns: o.num_turns } });
          if (o.is_error) {
            const errs = Array.isArray(o.errors) ? o.errors.join('; ') : '';
            if (o.stop_reason === 'cancelled') {
              result.errorClass = 'stopped';
              result.error = 'Dibatalkan.';
            } else fail(errs || String(o.result || o.subtype || 'error'));
          }
          break;
        }
        case 'error':
          fail(String(o.message ?? o.error ?? 'error'));
          break;
      }
    },
    finish() {
      if (ctx.wantsSchema && !result.structuredOutput && result.finalText) result.degraded.push('structured_output_parse_failed');
    },
  };
}
