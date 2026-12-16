import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AdapterCapabilities } from '@takt/shared';
import { run, scrubbedEnv } from '../../common/exec';
import { redact } from '../../common/redact';
import { AdapterResult, AdapterStartOptions, AgentAdapter, AgentEvent, classifyError, MaterializedMcp, MaterializedSkill, ModelListing, RunningSession } from './types';
import { parseAgyModels } from './model-lists';
import { DENIED_COMMANDS, emptyResult, extractJson, fullPrompt, LineParser, linkIfExists, pathParam, runJsonl, sharedStateDir } from './jsonl-run';

const READ_TOOLS = new Set(['read_file', 'view_file', 'list_dir', 'grep_search', 'find_by_name', 'read_resource']);
const EDIT_TOOLS = new Set(['write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit']);
/** Conversation state that must survive across session homes for --conversation to work. */
const SHARED_STATE = ['conversations', 'brain', 'implicit', 'annotations'];
/** Login state the CLI needs; linked by reference so token refreshes stay in the user's home. */
const AUTH_FILES = ['antigravity-oauth-token', 'installation_id', 'bin', 'builtin'];

/**
 * Antigravity CLI adapter: `agy --output-format stream-json --input-format stream-json`.
 * Each session runs with its own HOME (MCP in ~/.gemini/config/mcp_config.json, skills in ~/.gemini/config/skills),
 * so the user's global MCP servers, skills and settings never leak into a run. Login files are symlinked.
 * Permissions come from `--settings` (allow/deny rules; print mode soft-denies anything not allowed).
 */
export class AntigravityAdapter implements AgentAdapter {
  readonly runtime = 'antigravity';
  constructor(private bin = process.env.HW_AGY_BIN ?? 'agy', private userHome = process.env.HW_AGY_USER_HOME ?? os.homedir()) {}

  async getStatus() {
    const r = await run(this.bin, ['--version'], { timeoutMs: 15_000, env: scrubbedEnv() });
    const version = r.code === 0 ? r.stdout.trim().split('\n')[0] : null;
    const authed = fs.existsSync(path.join(this.userHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
    return { installed: r.code === 0, version, healthy: r.code === 0 && authed, detail: r.code !== 0 ? 'agy tidak ditemukan' : authed ? undefined : 'belum login (jalankan agy login)' };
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
        'stream-json: step_update (read_file/write_file/run_command/call_mcp_tool), result dengan structured_output dan usage.',
        'HOME per sesi: MCP dan skill (~/.gemini/config/skills) sesi saja; percakapan disimpan bersama supaya --conversation bisa resume.',
        'Izin lewat --settings: perintah allowlist, deny git push/curl/URL; mode print menolak aksi lain tanpa menggantung.',
        'Quota dibaca dari `agy usage` (Gemini dan Claude/GPT terpisah).',
      ],
    };
  }

  async sendMessage() {
    return { supported: false as const, reason: 'agy -p tidak menerima pesan saat berjalan; gunakan resume (--conversation).' };
  }

  /** Isolated HOME for one session: login linked in, shared conversation store, nothing else from the user's config. */
  sessionHome(sessionDir: string) {
    const home = path.join(sessionDir, 'agy-home');
    const cli = path.join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(cli, { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
    const userCli = path.join(this.userHome, '.gemini', 'antigravity-cli');
    for (const f of AUTH_FILES) linkIfExists(path.join(userCli, f), path.join(cli, f));
    linkIfExists(path.join(this.userHome, '.gemini', 'jetski-standalone-oauth-token'), path.join(home, '.gemini', 'jetski-standalone-oauth-token'));
    linkIfExists(path.join(this.userHome, '.config', 'antigravity'), path.join(home, '.config', 'antigravity'));
    for (const d of SHARED_STATE) linkIfExists(sharedStateDir('antigravity', d), path.join(cli, d));
    return home;
  }

  prepareSkills(sessionDir: string, skills: MaterializedSkill[]) {
    if (!skills.length) return { mode: 'none' as const, promptAddendum: '' };
    const dir = path.join(this.sessionHome(sessionDir), '.gemini', 'config', 'skills');
    for (const s of skills) fs.cpSync(s.dir, path.join(dir, s.slug), { recursive: true });
    return { mode: 'native' as const, promptAddendum: `Skills tersedia: ${skills.map((s) => s.slug).join(', ')}.` };
  }

  prepareMcp(sessionDir: string, servers: MaterializedMcp[]) {
    const file = path.join(this.sessionHome(sessionDir), '.gemini', 'config', 'mcp_config.json');
    const mcpServers: Record<string, unknown> = {};
    for (const s of servers) mcpServers[s.name] = s.transport === 'stdio' ? { command: s.command, args: s.args ?? [], env: s.env ?? {} } : { url: s.url, headers: s.headers ?? {} };
    fs.writeFileSync(file, JSON.stringify({ mcpServers }, null, 2), { mode: 0o600 });
    return { supported: true, detail: file };
  }

  /** Session-only settings: allow the run's commands, MCP servers and (when writing) the workspace; deny the rest. */
  settingsFor(opts: Pick<AdapterStartOptions, 'cwd' | 'readOnly' | 'allowedCommands' | 'mcp' | 'addDirs'>) {
    const allow = opts.allowedCommands.map((c) => `command(${c})`);
    for (const s of opts.mcp) for (const t of s.tools?.length ? s.tools : ['*']) allow.push(`mcp(${s.name}/${t})`);
    if (!opts.readOnly) for (const d of [opts.cwd, ...opts.addDirs]) allow.push(`write_file(${d})`);
    const deny = [...DENIED_COMMANDS.map((c) => `command(${c})`), 'read_url(*)', 'execute_url(*)'];
    if (opts.readOnly) deny.push('write_file(*)');
    return { trustedWorkspaces: [opts.cwd, ...opts.addDirs], allowNonWorkspaceAccess: false, permissions: { allow, deny } };
  }

  start(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent, opts.resumeSessionRef ?? undefined);
  }

  resume(opts: AdapterStartOptions & { resumeSessionRef: string }, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent, opts.resumeSessionRef);
  }

  private spawnRun(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void, resumeRef?: string): RunningSession {
    const home = this.sessionHome(opts.sessionDir);
    this.prepareMcp(opts.sessionDir, opts.mcp);
    this.prepareSkills(opts.sessionDir, opts.skills);
    const settingsFile = path.join(opts.sessionDir, 'agy-settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify(this.settingsFor(opts), null, 2), { mode: 0o600 });
    const args = ['--output-format', 'stream-json', '--input-format', 'stream-json', '--settings', settingsFile];
    if (!opts.readOnly) args.push('--mode', 'accept-edits');
    if (opts.modelId) args.push('--model', opts.modelId);
    for (const d of opts.addDirs) args.push('--add-dir', d);
    if (opts.outputSchema) {
      const f = path.join(opts.sessionDir, 'agy-output-schema.json');
      fs.writeFileSync(f, JSON.stringify(opts.outputSchema));
      args.push('--json-schema', f);
    }
    if (resumeRef) args.push('--conversation', resumeRef);
    const result = emptyResult(resumeRef ?? null, 'subscription');
    const stdin = JSON.stringify({ event: 'user', message: { content: fullPrompt(opts.systemPrompt, opts.prompt) } }) + '\n';
    return runJsonl({
      bin: this.bin,
      args,
      cwd: opts.cwd,
      env: scrubbedEnv({ ...opts.env, HOME: home }),
      stdin,
      sessionDir: opts.sessionDir,
      timeoutMs: opts.timeoutMs,
      limits: opts.limits,
      result,
      parser: antigravityParser(result, onEvent, { resumed: !!resumeRef, wantsSchema: !!opts.outputSchema, model: opts.modelId }),
    });
  }

  /** `agy models` in a throwaway session home: the models this login can use. */
  async listModels(scratchDir: string): Promise<ModelListing> {
    const home = this.sessionHome(scratchDir);
    const r = await run(this.bin, ['models'], { timeoutMs: 60_000, env: scrubbedEnv({ HOME: home }), cwd: scratchDir });
    const models = parseAgyModels(r.stdout);
    if (r.code !== 0 || !models.length) throw new Error(redact(r.stderr || r.stdout).replace(/\s+/g, ' ').slice(0, 200) || `exit ${r.code}`);
    return { models, source: 'cli', from: 'agy models' };
  }

  /** One tiny headless turn on the model, in a throwaway session home. */
  async verifyModel(modelId: string, scratchDir: string) {
    const home = this.sessionHome(scratchDir);
    const r = await run(this.bin, ['--output-format', 'json', '--model', modelId, '-p', 'Reply with OK'], { timeoutMs: 120_000, env: scrubbedEnv({ HOME: home }), cwd: scratchDir });
    try {
      const j = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
      const res = j.result ?? j;
      const ok = res.status === 'SUCCESS';
      return { ok, note: ok ? `model ${modelId}: ${String(res.response ?? '').trim().slice(0, 40)}` : String(res.error?.message ?? res.error ?? res.status).slice(0, 200) };
    } catch {
      return { ok: false, note: redact(r.stderr || r.stdout).slice(0, 200) || `exit ${r.code}` };
    }
  }
}

/** stream-json lines → normalized events and the run result. Exported for fixture tests. */
export function antigravityParser(result: AdapterResult, onEvent: (e: AgentEvent) => void, ctx: { resumed: boolean; wantsSchema: boolean; model: string | null }): LineParser {
  let started = false;
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  let sawStepUsage = false;
  const addUsage = (u: any) => {
    if (!u) return;
    sawStepUsage = true;
    usage.inputTokens += u.input_tokens ?? 0;
    usage.outputTokens += (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0);
    usage.cachedTokens += u.cache_read_tokens ?? 0;
  };
  const begin = (id: string | undefined) => {
    if (id) result.sessionRef = id;
    if (!started) {
      started = true;
      onEvent({ kind: 'started', data: { sessionRef: result.sessionRef, model: ctx.model } });
    }
  };
  return {
    line(o) {
      switch (o.event) {
        case 'init':
          begin(o.conversation_id);
          break;
        case 'step_update': {
          const su = o.step_update ?? {};
          begin(su.conversation_id);
          if (su.state === 'DONE') addUsage(su.usage);
          if (su.step_type === 'agent_response' && su.state === 'DONE' && su.text_delta) {
            onEvent({ kind: 'message', data: { text: String(su.text_delta).slice(0, 1500) } });
          } else if (su.step_type === 'tool') {
            const name = String(su.tool_name ?? su.tool_info?.name ?? 'tool');
            const params = su.tool_info?.parameters ?? {};
            const id = `step-${su.step_index}`;
            if (su.state === 'ACTIVE') {
              if (READ_TOOLS.has(name)) onEvent({ kind: 'file.reading', data: { path: pathParam(params) } });
              else if (EDIT_TOOLS.has(name)) onEvent({ kind: 'file.editing', data: { path: pathParam(params) } });
              else if (name === 'run_command') onEvent({ kind: 'command.running', data: { command: String(params.CommandLine ?? '').slice(0, 500), itemId: id } });
              else if (name === 'call_mcp_tool') onEvent({ kind: 'tool', data: { name: `mcp__${params.ServerName}__${params.ToolName}` } });
              else onEvent({ kind: 'tool', data: { name } });
            } else if (su.state === 'DONE' || su.state === 'ERROR' || su.state === 'CANCELED') {
              const err = su.tool_info?.error ?? (su.state !== 'DONE' ? { message: su.state } : null);
              if (name === 'run_command') {
                const m = String(su.tool_info?.output ?? '').match(/exited with code (-?\d+)/);
                const exitCode = m ? Number(m[1]) : null;
                onEvent({ kind: 'command.finished', data: { itemId: id, exitCode, isError: !!err || (exitCode != null && exitCode !== 0) } });
              }
              if (err) {
                const msg = redact(String(err.message ?? err.type ?? err)).slice(0, 300);
                if (/permission denied|deny rule|not allowed/i.test(msg)) onEvent({ kind: 'tool', data: { name: 'permission_denied', denials: [name] } });
                onEvent({ kind: 'message', data: { text: `tool ${name} gagal: ${msg}` } });
              }
            }
          }
          break;
        }
        case 'result': {
          const r = o.result ?? {};
          begin(r.conversation_id);
          result.finalText = typeof r.response === 'string' ? r.response : '';
          // structured_output survives across turns of a conversation: on a resumed run only this turn's response counts
          const fromThisTurn = ctx.wantsSchema ? extractJson(result.finalText) : null;
          result.structuredOutput = !ctx.resumed && r.structured_output && typeof r.structured_output === 'object' ? r.structured_output : fromThisTurn;
          if (!sawStepUsage && r.usage && !ctx.resumed) addUsage(r.usage);
          result.usage = { ...usage };
          onEvent({ kind: 'usage', data: { ...usage, costKind: 'subscription', durationMs: Math.round((r.duration_seconds ?? 0) * 1000), turns: r.num_turns } });
          if (r.status && r.status !== 'SUCCESS') {
            const msg = String(r.error?.message ?? (typeof r.error === 'string' ? r.error : '') ?? '') || `status ${r.status}`;
            result.error = redact(msg).slice(0, 2000);
            result.errorClass = r.status === 'CANCELED' || r.status === 'INTERRUPTED' ? 'stopped' : classifyError(msg);
          }
          break;
        }
        case 'error': {
          const msg = String(o.error?.message ?? o.message ?? JSON.stringify(o).slice(0, 300));
          result.error = redact(msg).slice(0, 2000);
          result.errorClass = classifyError(msg);
          break;
        }
      }
    },
    finish() {
      if (!result.usage && sawStepUsage) result.usage = { ...usage };
      if (ctx.wantsSchema && !result.structuredOutput && result.finalText) result.degraded.push('structured_output_parse_failed');
    },
  };
}
