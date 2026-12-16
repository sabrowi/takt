import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AdapterCapabilities } from '@takt/shared';
import { run, scrubbedEnv } from '../../common/exec';
import { redact } from '../../common/redact';
import { AdapterResult, AdapterStartOptions, AgentAdapter, AgentEvent, classifyError, MaterializedMcp, MaterializedSkill, ModelListing, RunningSession } from './types';
import { parseOpencodeModels } from './model-lists';
import { DENIED_COMMANDS, emptyResult, extractJson, fullPrompt, LineParser, pathParam, runJsonl, schemaInstruction } from './jsonl-run';

const EDIT_TOOLS = new Set(['write', 'edit', 'patch', 'multiedit', 'apply_patch']);
/** v1 named it bash, v2 shell. */
const SHELL_TOOLS = new Set(['bash', 'shell']);
const MIN_MAJOR = 2;

type Effect = 'allow' | 'deny';
export interface OpencodeRule {
  action: string;
  resource: string;
  effect: Effect;
}

/**
 * opencode.json (v2 format) for one session: our MCP servers and an explicit permission table. Nothing is "ask":
 * a non-interactive run rejects those anyway.
 */
export function opencodeConfig(opts: Pick<AdapterStartOptions, 'readOnly' | 'allowedCommands' | 'mcp' | 'addDirs'>) {
  const servers: Record<string, unknown> = {};
  for (const s of opts.mcp) {
    servers[s.name] = s.transport === 'stdio' ? { type: 'local', command: [s.command ?? '', ...(s.args ?? [])], environment: s.env ?? {} } : { type: 'remote', url: s.url, headers: s.headers ?? {} };
  }
  const rule = (action: string, resource: string, effect: Effect): OpencodeRule => ({ action, resource, effect });
  // later rules win: default deny first, then the run's allows, then the hard denials
  const permissions = [rule('read', '*', 'allow'), rule('edit', '*', opts.readOnly ? 'deny' : 'allow'), rule('shell', '*', 'deny')];
  for (const c of opts.allowedCommands) permissions.push(rule('shell', c, 'allow'), rule('shell', `${c} *`, 'allow'));
  for (const c of DENIED_COMMANDS) permissions.push(rule('shell', c, 'deny'), rule('shell', `${c} *`, 'deny'));
  permissions.push(rule('webfetch', '*', 'deny'), rule('websearch', '*', 'deny'), rule('external_directory', '*', opts.addDirs.length ? 'allow' : 'deny'));
  return { $schema: 'https://opencode.ai/config.json', update: 'disable', share: 'disabled', mcp: { servers }, permissions };
}

/**
 * OpenCode v2 adapter: `opencode run --standalone --format json` (a private server, not the user's background
 * service), prompt on stdin, `--session` to resume.
 * Each session gets its own HOME and XDG_CONFIG_HOME (no user plugins or global config) and OPENCODE_CONFIG with
 * MCP + permissions. Project config is off: a repository's opencode.json or .opencode/ would otherwise be merged
 * after ours and could loosen the permission table or load plugins. Claude Code skills are off too: v2 looks for
 * .claude/skills in every folder above the workspace, up to /root/.claude. XDG_DATA_HOME stays the user's, which
 * holds the login and the session database. No native output schema: the contract goes into the prompt.
 */
export class OpenCodeAdapter implements AgentAdapter {
  readonly runtime = 'opencode';
  constructor(private bin = process.env.HW_OPENCODE_BIN ?? 'opencode', private userHome = os.homedir()) {}

  private dataHome() {
    return process.env.XDG_DATA_HOME ?? path.join(this.userHome, '.local', 'share');
  }

  async getStatus() {
    const r = await run(this.bin, ['--version'], { timeoutMs: 20_000, env: scrubbedEnv() });
    const version = r.code === 0 ? r.stdout.trim().split('\n').pop() ?? null : null;
    const major = Number(/(\d+)\.\d+\.\d+/.exec(version ?? '')?.[1] ?? NaN);
    const tooOld = r.code === 0 && major < MIN_MAJOR;
    let creds = 0;
    try {
      creds = Object.keys(JSON.parse(fs.readFileSync(path.join(this.dataHome(), 'opencode', 'auth.json'), 'utf8'))).length;
    } catch {
      /* no login yet */
    }
    const detail =
      r.code !== 0 ? 'opencode tidak ditemukan'
      : tooOld ? `opencode ${version} terlalu lama; adapter butuh v${MIN_MAJOR}+ (npm i -g @opencode/cli)`
      : creds ? undefined
      : 'belum login provider (hanya model gratis opencode/*); jalankan opencode auth login';
    return { installed: r.code === 0, version, healthy: r.code === 0 && !tooOld, detail };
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
      quotaVisibility: 'none',
      structuredOutput: false,
      roles: ['orchestrator', 'planner', 'designer', 'developer', 'reviewer', 'researcher', 'data_analyst'],
      notes: [
        'run --format json: tool_use (read/write/edit/shell; MCP lewat tool execute), step_finish dengan token dan biaya.',
        'Tanpa output schema native: kontrak JSON ditulis di prompt lalu diparse dari pesan terakhir.',
        'HOME dan config per sesi (--standalone, tanpa plugin/config pengguna maupun opencode.json repo); login dan database sesi tetap milik pengguna.',
        'Quota OpenCode Go tidak tersedia dari CLI; status pool Unknown kecuali ada error limit.',
      ],
    };
  }

  async sendMessage() {
    return { supported: false as const, reason: 'opencode run tidak menerima pesan saat berjalan; gunakan --session untuk melanjutkan.' };
  }

  sessionDirs(sessionDir: string) {
    const home = path.join(sessionDir, 'oc-home');
    const configHome = path.join(sessionDir, 'oc-config');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.join(configHome, 'opencode'), { recursive: true });
    return { home, configHome };
  }

  prepareSkills(sessionDir: string, skills: MaterializedSkill[]) {
    if (!skills.length) return { mode: 'none' as const, promptAddendum: '' };
    const dir = path.join(this.sessionDirs(sessionDir).configHome, 'opencode', 'skills');
    for (const s of skills) fs.cpSync(s.dir, path.join(dir, s.slug), { recursive: true });
    return { mode: 'native' as const, promptAddendum: `Skills tersedia: ${skills.map((s) => s.slug).join(', ')}.` };
  }

  prepareMcp(sessionDir: string, servers: MaterializedMcp[]) {
    return { supported: true, detail: `${servers.length} server di ${path.join(sessionDir, 'opencode.json')}` };
  }

  private env(sessionDir: string, configFile: string, extra?: Record<string, string>) {
    const { home, configHome } = this.sessionDirs(sessionDir);
    return scrubbedEnv({
      ...extra,
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: this.dataHome(),
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? path.join(this.userHome, '.cache'),
      XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? path.join(this.userHome, '.local', 'state'),
      OPENCODE_CONFIG: configFile,
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    });
  }

  start(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent, opts.resumeSessionRef ?? undefined);
  }

  resume(opts: AdapterStartOptions & { resumeSessionRef: string }, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent, opts.resumeSessionRef);
  }

  private spawnRun(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void, resumeRef?: string): RunningSession {
    this.prepareSkills(opts.sessionDir, opts.skills);
    const configFile = path.join(opts.sessionDir, 'opencode.json');
    fs.writeFileSync(configFile, JSON.stringify(opencodeConfig(opts), null, 2), { mode: 0o600 });
    const args = ['run', '--standalone', '--format', 'json'];
    if (opts.modelId) args.push('-m', opts.modelId);
    if (resumeRef) args.push('--session', resumeRef);
    const prompt = fullPrompt(opts.systemPrompt, opts.prompt) + (opts.outputSchema ? schemaInstruction(opts.outputSchema) : '');
    const result = emptyResult(resumeRef ?? null, 'estimated');
    return runJsonl({
      bin: this.bin,
      args,
      cwd: opts.cwd,
      env: this.env(opts.sessionDir, configFile, opts.env),
      stdin: prompt,
      sessionDir: opts.sessionDir,
      timeoutMs: opts.timeoutMs,
      limits: opts.limits,
      result,
      parser: opencodeParser(result, onEvent, { wantsSchema: !!opts.outputSchema, model: opts.modelId }),
    });
  }

  /** `opencode models` with the same isolated config as a run: the models this install can reach. */
  async listModels(scratchDir: string): Promise<ModelListing> {
    const configFile = path.join(scratchDir, 'opencode.json');
    fs.writeFileSync(configFile, JSON.stringify(opencodeConfig({ readOnly: true, allowedCommands: [], mcp: [], addDirs: [] })));
    const r = await run(this.bin, ['models', '--standalone'], { timeoutMs: 60_000, env: this.env(scratchDir, configFile), cwd: scratchDir });
    const models = parseOpencodeModels(r.stdout);
    if (r.code !== 0 || !models.length) throw new Error(redact(r.stderr || r.stdout).replace(/\s+/g, ' ').slice(0, 200) || `exit ${r.code}`);
    return { models, source: 'cli', from: 'opencode models' };
  }

  async verifyModel(modelId: string, scratchDir: string) {
    const configFile = path.join(scratchDir, 'opencode.json');
    fs.writeFileSync(configFile, JSON.stringify(opencodeConfig({ readOnly: true, allowedCommands: [], mcp: [], addDirs: [] })));
    const r = await run(this.bin, ['run', '--standalone', '--format', 'json', '-m', modelId], { input: 'Reply with OK', timeoutMs: 120_000, env: this.env(scratchDir, configFile), cwd: scratchDir });
    const res = emptyResult(null, 'estimated');
    const p = opencodeParser(res, () => undefined, { wantsSchema: false, model: modelId });
    for (const line of r.stdout.split('\n')) {
      try {
        if (line.startsWith('{')) p.line(JSON.parse(line));
      } catch {
        /* skip */
      }
    }
    const ok = r.code === 0 && !res.error && !!res.finalText;
    return { ok, note: ok ? `model ${modelId}: ${res.finalText.trim().slice(0, 40)}` : (res.error ?? redact(r.stderr).replace(/\s+/g, ' ').slice(0, 200)) || `exit ${r.code}` };
  }
}

/** `opencode run --format json` lines → normalized events and the run result. Exported for fixture tests. */
export function opencodeParser(result: AdapterResult, onEvent: (e: AgentEvent) => void, ctx: { wantsSchema: boolean; model: string | null }): LineParser {
  let started = false;
  let lastText = '';
  let cost = 0;
  let sawCost = false;
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  return {
    line(o) {
      if (o.sessionID) result.sessionRef = o.sessionID;
      if (!started && result.sessionRef) {
        started = true;
        onEvent({ kind: 'started', data: { sessionRef: result.sessionRef, model: ctx.model } });
      }
      const part = o.part ?? {};
      switch (o.type) {
        case 'tool_use': {
          const name = String(part.tool ?? 'tool');
          const st = part.state ?? {};
          const input = st.input ?? {};
          // v1: callID and metadata.exit; v2: id and metadata.metadata.exit
          const callId = part.callID ?? part.id;
          const meta = st.metadata?.metadata ?? st.metadata ?? {};
          if (name === 'read') onEvent({ kind: 'file.reading', data: { path: pathParam(input) } });
          else if (EDIT_TOOLS.has(name)) onEvent({ kind: 'file.editing', data: { path: pathParam(input) } });
          else if (SHELL_TOOLS.has(name)) {
            onEvent({ kind: 'command.running', data: { command: String(input.command ?? '').slice(0, 500), itemId: callId } });
            if (st.status === 'completed' || st.status === 'error') {
              const exitCode = typeof meta.exit === 'number' ? meta.exit : null;
              onEvent({ kind: 'command.finished', data: { itemId: callId, exitCode, isError: st.status === 'error' || (exitCode != null && exitCode !== 0) } });
            }
          } else if (name === 'execute' && Array.isArray(meta.toolCalls) && meta.toolCalls.length) {
            // v2 reaches MCP tools through code run by the execute tool; report the tools it called (server.tool → server_tool, v1's naming)
            for (const c of meta.toolCalls) onEvent({ kind: 'tool', data: { name: String(c?.tool ?? 'tool').replace(/\./g, '_') } });
          } else onEvent({ kind: 'tool', data: { name } });
          if (st.status === 'error') {
            const msg = String(st.error ?? st.output ?? '');
            if (/rule which prevents|permission denied|not allowed|cannot ask the user for permission/i.test(msg)) onEvent({ kind: 'tool', data: { name: 'permission_denied', denials: [name] } });
            onEvent({ kind: 'message', data: { text: `tool ${name} gagal: ${redact(msg).slice(0, 300)}` } });
          }
          break;
        }
        case 'text':
          if (part.text) {
            lastText = String(part.text);
            onEvent({ kind: 'message', data: { text: lastText.slice(0, 1500) } });
          }
          break;
        case 'reasoning':
          onEvent({ kind: 'thinking', data: {} });
          break;
        case 'step_finish': {
          const t = part.tokens ?? {};
          usage.inputTokens += (t.input ?? 0) + (t.cache?.write ?? 0);
          usage.outputTokens += (t.output ?? 0) + (t.reasoning ?? 0);
          usage.cachedTokens += t.cache?.read ?? 0;
          if (typeof part.cost === 'number') {
            cost += part.cost;
            sawCost = true;
          }
          break;
        }
        case 'error': {
          const e = o.error ?? {};
          const msg = String(e.data?.message ?? e.message ?? e.name ?? JSON.stringify(e).slice(0, 300));
          result.error = redact(msg).slice(0, 2000);
          result.errorClass = classifyError(msg);
          break;
        }
      }
    },
    finish() {
      result.finalText = lastText;
      result.usage = usage.inputTokens || usage.outputTokens || usage.cachedTokens ? { ...usage } : null;
      result.costUsd = sawCost ? cost : null;
      if (result.usage) onEvent({ kind: 'usage', data: { ...result.usage, costUsd: result.costUsd, costKind: 'estimated' } });
      if (ctx.wantsSchema) {
        result.structuredOutput = extractJson(lastText);
        if (!result.structuredOutput && lastText) result.degraded.push('structured_output_parse_failed');
      }
    },
  };
}
