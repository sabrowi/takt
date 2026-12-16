import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import type { AdapterCapabilities } from '@takt/shared';
import { killTree, run, scrubbedEnv, withLimits } from '../../common/exec';
import { redact } from '../../common/redact';
import { checkModelsEndpoint } from '../../hermes/hermes.service';
import { emptyResult, extractJson, fullPrompt, linkIfExists, reactiveQuota, schemaInstruction } from './jsonl-run';
import { AdapterResult, AdapterStartOptions, AgentAdapter, AgentEvent, classifyError, MaterializedMcp, MaterializedSkill, ModelListing, RunningSession } from './types';

/** Linux MAX_ARG_STRLEN is 128 KiB; stay safely below it before spilling to a prompt file. */
const MAX_INLINE_PROMPT = 96_000;

export interface HermesUserConfig {
  model?: unknown;
  providers?: Record<string, unknown>;
  custom_providers?: unknown[];
}

function publicUrl(u: string): string {
  try {
    const url = new URL(u);
    url.username = '';
    url.password = '';
    url.search = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return '(base_url tidak valid)';
  }
}

/** Strip non-output CLI warnings (e.g. tirith scanner banner) from Hermes stdout. */
export function cleanHermesOutput(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => !/^\s*⚠\s*tirith\b/i.test(l))
    .join('\n')
    .trim();
}

/** Build an isolated per-session Hermes config.yaml: keeps model/provider config, swaps in session MCP only. */
export function hermesSessionConfig(
  userCfg: HermesUserConfig,
  opts: { cwd: string; mcp: MaterializedMcp[] },
): Record<string, unknown> {
  const mcpServers: Record<string, unknown> = {};
  for (const s of opts.mcp) {
    mcpServers[s.name] =
      s.transport === 'stdio'
        ? { command: s.command ?? '', args: s.args ?? [], env: s.env ?? {}, enabled: true }
        : { url: s.url ?? '', headers: s.headers ?? {}, enabled: true };
  }
  return {
    ...(userCfg.model !== undefined ? { model: userCfg.model } : {}),
    ...(userCfg.providers ? { providers: userCfg.providers } : {}),
    ...(Array.isArray(userCfg.custom_providers) ? { custom_providers: userCfg.custom_providers } : {}),
    mcp_servers: mcpServers,
    plugins: { enabled: [] },
    agent: { verbose: false, environment_probe: false },
    terminal: { cwd: opts.cwd },
  };
}

/**
 * Hermes CLI adapter (`hermes chat -Q --ignore-rules --source tool`).
 * Runs each session with an isolated HERMES_HOME (login/env symlinked, session-only config.yaml and MCP servers,
 * global plugins/rules/MCP excluded). Models are discovered from the configured OpenAI-compatible `/models` endpoint
 * and selected per run via `-m <modelId>`.
 */
export class HermesAdapter implements AgentAdapter {
  readonly runtime = 'hermes';
  constructor(
    private bin = process.env.TAKT_HERMES_BIN ?? process.env.HW_HERMES_BIN ?? 'hermes',
    private userHermesHome = process.env.TAKT_HERMES_HOME ?? process.env.HW_HERMES_HOME ?? path.join(os.homedir(), '.hermes'),
  ) {}

  private readUserConfig(): HermesUserConfig {
    try {
      const parsed = YAML.parse(fs.readFileSync(path.join(this.userHermesHome, 'config.yaml'), 'utf8')) ?? {};
      return {
        model: parsed.model,
        providers: parsed.providers && typeof parsed.providers === 'object' ? parsed.providers : undefined,
        custom_providers: Array.isArray(parsed.custom_providers) ? parsed.custom_providers : undefined,
      };
    } catch {
      return {};
    }
  }

  private modelInfo() {
    const m = this.readUserConfig().model as string | { provider?: unknown; default?: unknown; base_url?: unknown; api_key?: unknown } | undefined;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    if (typeof m === 'string') return { provider: null, defaultModel: str(m), baseUrl: null, apiKey: null };
    return { provider: str(m?.provider), defaultModel: str(m?.default), baseUrl: str(m?.base_url), apiKey: str(m?.api_key) };
  }

  sessionHome(sessionDir: string): string {
    const home = path.join(sessionDir, 'hermes-home');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    for (const f of ['.env', 'auth.json']) linkIfExists(path.join(this.userHermesHome, f), path.join(home, f));
    return home;
  }

  async getStatus() {
    const r = await run(this.bin, ['--version'], { timeoutMs: 15_000, env: scrubbedEnv() });
    if (r.code !== 0) {
      return { installed: false, version: null, healthy: false, detail: (r.stderr.trim() || 'hermes tidak ditemukan di PATH worker.').slice(0, 200) };
    }
    const line = r.stdout.trim().split('\n')[0] ?? '';
    const version = line.match(/v?(\d+\.\d+\.\d+)/)?.[1] ?? line;
    const info = this.modelInfo();
    if (!info.baseUrl) {
      return { installed: true, version, healthy: true, detail: info.provider ? `Provider ${info.provider}${info.defaultModel ? ` · default ${info.defaultModel}` : ''}.` : undefined };
    }
    const ep = await checkModelsEndpoint(info.baseUrl, info.defaultModel);
    return { installed: true, version, healthy: ep.health === 'ok', detail: ep.detail };
  }

  async discoverCapabilities(): Promise<AdapterCapabilities> {
    const st = await this.getStatus();
    const info = this.modelInfo();
    return {
      runtime: this.runtime,
      version: st.version,
      installed: st.installed,
      validated: st.installed,
      nativeStructuredEvents: false,
      nonInteractive: true,
      resume: 'checkpoint',
      toolApproval: 'none',
      skillFormat: 'prompt_injection',
      mcpTransports: ['stdio', 'http'],
      quotaVisibility: 'none',
      structuredOutput: false,
      roles: ['orchestrator', 'planner', 'designer', 'developer', 'reviewer', 'researcher', 'data_analyst'],
      notes: [
        'HERMES_HOME per sesi: hanya model/provider dan MCP sesi yang dimuat (plugin, MCP, dan rules global pengguna diisolasi).',
        'Tanpa output schema native: kontrak JSON ditulis di prompt lalu diparse dari jawaban akhir.',
        'Daftar model dibaca dari endpoint {base_url}/models di konfigurasi Hermes.',
        ...(info.baseUrl ? [`Endpoint: ${publicUrl(info.baseUrl)}${info.defaultModel ? ` (default: ${info.defaultModel})` : ''}.`] : []),
        ...(st.detail ? [st.detail] : []),
      ],
    };
  }

  async sendMessage() {
    return { supported: false as const, reason: 'hermes chat -Q tidak menerima pesan saat berjalan; resume memakai checkpoint.' };
  }

  prepareSkills(_sessionDir: string, skills: MaterializedSkill[]) {
    return { mode: skills.length ? ('prompt_injection' as const) : ('none' as const), promptAddendum: '' };
  }

  prepareMcp(sessionDir: string, servers: MaterializedMcp[], cwd = sessionDir) {
    const home = this.sessionHome(sessionDir);
    const file = path.join(home, 'config.yaml');
    const cfg = hermesSessionConfig(this.readUserConfig(), { cwd, mcp: servers });
    fs.writeFileSync(file, YAML.stringify(cfg), { mode: 0o600 });
    return { supported: true, detail: file };
  }

  buildArgs(opts: Pick<AdapterStartOptions, 'role' | 'modelId' | 'readOnly' | 'allowedCommands'>, query: string): string[] {
    const args = ['chat', '-Q', '--ignore-rules', '--source', 'tool'];
    if (opts.modelId) args.push('-m', opts.modelId);
    if (opts.role === 'orchestrator') {
      args.push('-t', 'todo');
    } else if (opts.readOnly) {
      args.push('-t', opts.allowedCommands.length ? 'file,terminal' : 'file');
    } else {
      args.push('-t', 'file,terminal', '--yolo');
    }
    args.push('-q', query);
    return args;
  }

  start(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent);
  }

  resume(opts: AdapterStartOptions & { resumeSessionRef: string }, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.spawnRun(opts, onEvent);
  }

  private spawnRun(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void): RunningSession {
    const home = this.sessionHome(opts.sessionDir);
    this.prepareMcp(opts.sessionDir, opts.mcp, opts.cwd);
    const promptBody = fullPrompt(opts.systemPrompt, opts.prompt) + (opts.outputSchema ? schemaInstruction(opts.outputSchema) : '');
    let query = promptBody;
    if (Buffer.byteLength(promptBody, 'utf8') > MAX_INLINE_PROMPT) {
      const promptFile = path.join(opts.sessionDir, 'hermes-prompt.md');
      fs.writeFileSync(promptFile, promptBody, { mode: 0o600 });
      query = `Read and follow the full task instructions in ${promptFile}. Return only the final response matching the required JSON output schema.`;
    }
    const args = this.buildArgs(opts, query);
    const [cmd, finalArgs] = withLimits(this.bin, args, opts.limits);
    const child = spawn(cmd, finalArgs, {
      cwd: opts.cwd,
      env: scrubbedEnv({ ...opts.env, HERMES_HOME: home }),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const rawLog = fs.createWriteStream(path.join(opts.sessionDir, 'agent-stream.jsonl'), { flags: 'a' });
    const result = emptyResult(null, 'unknown');
    let stdout = '';
    let stderr = '';
    let stopReason: string | null = null;

    onEvent({ kind: 'started', data: { model: opts.modelId ?? this.modelInfo().defaultModel, sessionRef: null } });

    child.stdout.on('data', (d) => {
      const chunk = d.toString();
      stdout += chunk;
      rawLog.write(JSON.stringify({ stream: 'stdout', text: redact(chunk) }) + '\n');
    });
    child.stderr.on('data', (d) => {
      const chunk = d.toString();
      stderr = (stderr + chunk).slice(-8000);
      rawLog.write(JSON.stringify({ stream: 'stderr', text: redact(chunk) }) + '\n');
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
        result.finalText = cleanHermesOutput(stdout);
        if (result.finalText) onEvent({ kind: 'message', data: { text: result.finalText.slice(0, 1500) } });
        if (opts.outputSchema && result.finalText) {
          result.structuredOutput = extractJson(result.finalText);
          if (!result.structuredOutput) result.degraded.push('structured_output_parse_failed');
        }
        if (stopReason === 'timeout') {
          result.errorClass = 'timeout';
          result.error = `Agent melebihi batas waktu ${Math.round(opts.timeoutMs / 60000)} menit.`;
        } else if (stopReason) {
          result.errorClass = result.errorClass ?? 'stopped';
          result.error = result.error ?? `Dihentikan: ${stopReason}`;
        } else if (code !== 0) {
          result.error = redact((stderr.trim() || result.finalText).slice(0, 2000)) || `exit code ${code}`;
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

  /** Models offered by Hermes' configured OpenAI-compatible endpoint (`GET {base_url}/models`). */
  async listModels(): Promise<ModelListing> {
    const info = this.modelInfo();
    if (info.baseUrl) {
      const target = new URL(`${info.baseUrl.replace(/\/+$/, '')}/models`);
      target.username = '';
      target.password = '';
      const headers: Record<string, string> = {};
      if (info.apiKey) headers.Authorization = `Bearer ${info.apiKey}`;
      const res = await fetch(target, { headers, signal: AbortSignal.timeout(10_000), redirect: 'manual' });
      if (!res.ok) throw new Error(`${publicUrl(info.baseUrl)}/models → HTTP ${res.status}`);
      const j = (await res.json()) as { data?: Array<{ id?: unknown }> };
      const seen = new Set<string>();
      const models: Array<{ modelId: string; label: string }> = [];
      for (const item of j?.data ?? []) {
        const id = typeof item?.id === 'string' ? item.id.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({ modelId: id, label: id });
      }
      if (models.length) return { models, source: 'cli', from: `${publicUrl(info.baseUrl)}/models` };
    }
    if (info.defaultModel) {
      return { models: [{ modelId: info.defaultModel, label: info.defaultModel }], source: 'catalog', from: '~/.hermes/config.yaml' };
    }
    throw new Error('Tidak ada endpoint /models atau default model di konfigurasi Hermes.');
  }

  /** One tiny real call on the model inside an isolated HERMES_HOME. */
  async verifyModel(modelId: string, scratchDir: string) {
    const home = this.sessionHome(scratchDir);
    this.prepareMcp(scratchDir, [], scratchDir);
    const r = await run(this.bin, ['chat', '-Q', '--ignore-rules', '--source', 'tool', '-m', modelId, '-t', 'todo', '-q', 'Reply with OK'], {
      timeoutMs: 90_000,
      env: scrubbedEnv({ HERMES_HOME: home }),
      cwd: scratchDir,
    });
    const text = cleanHermesOutput(r.stdout);
    const ok = r.code === 0 && text.length > 0;
    return {
      ok,
      note: ok ? `model ${modelId}: ${text.slice(0, 40)}` : redact((r.stderr || text).replace(/\s+/g, ' ')).slice(0, 200) || `exit ${r.code}`,
    };
  }
}
