import type { AdapterCapabilities, AgentRole } from '@takt/shared';
import type { Limits } from '../../common/exec';

/** Normalized activity emitted by adapters. Only facts reported by the runtime — never guessed from prose. */
export type AgentEventKind =
  | 'started'
  | 'message'
  | 'file.reading'
  | 'file.editing'
  | 'command.running'
  | 'command.finished'
  | 'tool'
  | 'progress'
  | 'usage'
  | 'quota'
  | 'thinking'
  | 'unknown';

export interface AgentEvent {
  kind: AgentEventKind;
  data: Record<string, unknown>;
}

export interface QuotaObservation {
  key: string;
  label: string;
  usedPct: number | null;
  resetAt: Date | null;
  windowMins?: number | null;
  status?: 'allowed' | 'warning' | 'rejected';
  source: 'direct' | 'estimated' | 'reactive';
  confidence: 'high' | 'medium' | 'low';
  raw?: string;
}

export interface MaterializedMcp {
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  tools?: string[];
}

export interface MaterializedSkill {
  slug: string;
  name: string;
  description: string;
  versionId: string;
  hash: string;
  dir: string; // read-only copy for this session
  body: string; // SKILL.md content, used for prompt-injection fallback
}

export interface AdapterStartOptions {
  runId: string;
  role: AgentRole;
  modelId: string | null;
  cwd: string;
  prompt: string;
  systemPrompt: string;
  readOnly: boolean;
  allowedCommands: string[];
  sessionDir: string;
  mcp: MaterializedMcp[];
  skills: MaterializedSkill[];
  outputSchema?: Record<string, unknown>;
  resumeSessionRef?: string | null;
  addDirs: string[];
  timeoutMs: number;
  limits?: Limits;
  env?: Record<string, string>;
  /** Hooks used by in-process adapters (simulator) to behave like a real agent calling MCP tools. */
  hooks?: SessionHooks;
}

export interface SessionHooks {
  requestHumanInput(q: { title: string; body?: string; options?: string[]; recommended?: string }): Promise<{ questionId: string }>;
  isFirstAttempt: boolean;
  revisionNumber: number;
  taskKey: string;
  taskTitle: string;
  taskDescription: string;
}

export interface AdapterResult {
  exitCode: number | null;
  sessionRef: string | null;
  structuredOutput: unknown;
  finalText: string;
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number } | null;
  costUsd: number | null;
  costKind: 'estimated' | 'actual' | 'subscription' | 'unknown';
  errorClass: 'quota' | 'rate_limit' | 'auth' | 'network' | 'crash' | 'timeout' | 'policy' | 'stopped' | 'unknown' | null;
  error: string | null;
  retryAt: Date | null;
  quota: QuotaObservation[];
  degraded: string[];
  /** The agent asked a human question through the internal MCP tool; the runner suspended it. */
  suspendedForQuestion?: boolean;
}

export interface RunningSession {
  pid: number | null;
  done: Promise<AdapterResult>;
  stop(reason: string): Promise<void>;
}

/**
 * Adapter contract (PRD §5). Functions a runtime cannot do natively are reported via
 * capabilities (e.g. resume → 'checkpoint') and the runner falls back explicitly.
 */
export interface AgentAdapter {
  readonly runtime: string;
  discoverCapabilities(): Promise<AdapterCapabilities>;
  start(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void): RunningSession;
  /** Native resume of a previous vendor session with a follow-up message. */
  resume(opts: AdapterStartOptions & { resumeSessionRef: string }, onEvent: (e: AgentEvent) => void): RunningSession;
  /** Mid-run messages are not supported by headless CLIs; adapters say so explicitly. */
  sendMessage(sessionRef: string, message: string): Promise<{ supported: false; reason: string } | { supported: true }>;
  getStatus(): Promise<{ installed: boolean; version: string | null; healthy: boolean; detail?: string }>;
  prepareSkills(sessionDir: string, skills: MaterializedSkill[]): { mode: 'native' | 'prompt_injection' | 'none'; promptAddendum: string };
  prepareMcp(sessionDir: string, servers: MaterializedMcp[]): { supported: boolean; detail: string };
  /** One tiny real call on a model, run in `scratchDir`; adapters without it are verified by AgentsService. */
  verifyModel?(modelId: string, scratchDir: string): Promise<{ ok: boolean; note: string }>;
  /** Models the runtime offers to this login, from its own CLI; `catalog` when the CLI cannot list and the list is built in. */
  listModels?(scratchDir: string): Promise<ModelListing>;
}

export interface ModelListing {
  models: Array<{ modelId: string; label: string }>;
  source: 'cli' | 'catalog';
  /** The command (or catalog) the list came from, shown to admins. */
  from: string;
}

export const ROLE_TOOLSETS: Record<AgentRole, { write: boolean }> = {
  orchestrator: { write: false },
  planner: { write: false },
  designer: { write: true },
  developer: { write: true },
  reviewer: { write: false },
  researcher: { write: false },
  data_analyst: { write: false },
};

export function classifyError(text: string): AdapterResult['errorClass'] {
  const t = text.toLowerCase();
  if (/usage limit|quota|insufficient_quota|out of credits|limit reached|exceeded your|weekly limit|5-hour limit|hit your limit|balance exhausted|payment required|\b402\b|insufficient (balance|credits)|resource_exhausted/.test(t)) return 'quota';
  if (/rate.?limit|429|too many requests|overloaded/.test(t)) return 'rate_limit';
  if (/unauthori[sz]ed|401|invalid api key|not logged in|login required|authentication|oauth/.test(t)) return 'auth';
  if (/econnreset|enotfound|etimedout|network|socket hang up|fetch failed/.test(t)) return 'network';
  if (/timed out|timeout/.test(t)) return 'timeout';
  return 'unknown';
}
