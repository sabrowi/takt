import * as os from 'os';

/**
 * How each agent CLI is installed and updated on the worker host. Only these fixed commands ever run: the
 * runtime comes from this table and a pinned version must match VERSION_RE, so no request text reaches a shell.
 * Install scripts are the vendors' official ones (the same commands used to set up this host).
 */

export type CliAction = 'install' | 'update';

/** A command to run directly, or an official install script to download over https and run with its shell. */
export type CliStep = { cmd: string; args: string[]; env?: Record<string, string> } | { script: string; shell: 'bash' | 'sh'; args: string[]; env?: Record<string, string> };

export type LatestSource = { kind: 'npm'; pkg: string } | { kind: 'grok' } | { kind: 'agy' };

export interface CliRecipe {
  runtime: string;
  name: string;
  bin: string;
  /** Major version the adapter was validated with; a target outside it needs explicit confirmation. */
  validatedMajor: number;
  latest: LatestSource;
  /** Whether update accepts a specific version (to roll back, or to stay on a validated major). */
  pinnable: boolean;
  install(): CliStep[];
  update(version?: string): CliStep[];
}

export const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

const AGY_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';

export function cliRecipes(env: NodeJS.ProcessEnv = process.env): CliRecipe[] {
  const claude = env.HW_CLAUDE_BIN ?? 'claude';
  const codex = env.HW_CODEX_BIN ?? 'codex';
  const agy = env.HW_AGY_BIN ?? 'agy';
  const grok = env.HW_GROK_BIN ?? 'grok';
  const opencode = env.HW_OPENCODE_BIN ?? 'opencode';
  const codexScript = 'https://chatgpt.com/codex/install.sh';
  return [
    {
      runtime: 'claude_code',
      name: 'Claude Code',
      bin: claude,
      validatedMajor: 2,
      latest: { kind: 'npm', pkg: '@anthropic-ai/claude-code' },
      pinnable: true,
      install: () => [{ script: 'https://claude.ai/install.sh', shell: 'bash', args: [] }],
      update: (v) => [v ? { cmd: claude, args: ['install', v, '--force'] } : { cmd: claude, args: ['update'] }],
    },
    {
      runtime: 'codex',
      name: 'Codex',
      bin: codex,
      validatedMajor: 0,
      latest: { kind: 'npm', pkg: '@openai/codex' },
      pinnable: true,
      install: () => [{ script: codexScript, shell: 'sh', args: [], env: { CODEX_NON_INTERACTIVE: '1' } }],
      // `codex update` has no version option; the standalone installer takes CODEX_RELEASE
      update: (v) => [v ? { script: codexScript, shell: 'sh', args: [], env: { CODEX_NON_INTERACTIVE: '1', CODEX_RELEASE: v } } : { cmd: codex, args: ['update'] }],
    },
    {
      runtime: 'antigravity',
      name: 'Antigravity CLI',
      bin: agy,
      validatedMajor: 1,
      latest: { kind: 'agy' },
      pinnable: false,
      install: () => [{ script: 'https://antigravity.google/cli/install.sh', shell: 'bash', args: [] }],
      update: () => [{ cmd: agy, args: ['update'] }],
    },
    {
      runtime: 'grok',
      name: 'Grok Build',
      bin: grok,
      validatedMajor: 1,
      latest: { kind: 'grok' },
      pinnable: true,
      install: () => [{ script: 'https://x.ai/cli/install.sh', shell: 'bash', args: [] }],
      update: (v) => [{ cmd: grok, args: v ? ['update', '--version', v] : ['update'] }],
    },
    {
      runtime: 'opencode',
      name: 'OpenCode',
      bin: opencode,
      validatedMajor: 2,
      latest: { kind: 'npm', pkg: '@opencode/cli' },
      pinnable: true,
      install: () => [{ cmd: 'npm', args: ['install', '-g', '@opencode/cli@latest'] }],
      update: (v) => [{ cmd: opencode, args: v ? ['upgrade', v] : ['upgrade'] }],
    },
  ];
}

/** First x.y.z in a `--version` line ("opencode v2.5.1", "codex-cli 0.177.0", "grok 1.0.106 (…)"). */
export function parseVersion(text: string | null | undefined): string | null {
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(text ?? '')?.[1] ?? null;
}

export function majorOf(v: string | null): number | null {
  const m = /^(\d+)\./.exec(v ?? '');
  return m ? Number(m[1]) : null;
}

/** Semver order on x.y.z; a pre-release sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const [ca, pa] = a.split('-', 2);
  const [cb, pb] = b.split('-', 2);
  const na = ca.split('.').map(Number);
  const nb = cb.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((na[i] ?? 0) !== (nb[i] ?? 0)) return (na[i] ?? 0) - (nb[i] ?? 0);
  if (pa === pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  return pa < pb ? -1 : 1;
}

/** The agy release manifest's platform key, as its install script derives it. */
export function agyPlatform(platform = os.platform(), arch = os.arch()): string {
  const a = arch === 'arm64' ? 'arm64' : 'amd64';
  return `${platform === 'darwin' ? 'darwin' : 'linux'}_${a}`;
}

export function latestUrl(src: LatestSource): string | null {
  if (src.kind === 'npm') return `https://registry.npmjs.org/-/package/${src.pkg.replace('/', '%2F')}/dist-tags`;
  if (src.kind === 'agy') return `${AGY_BASE}/manifests/${agyPlatform()}.json`;
  return null;
}

/** Latest version from a registry/manifest response body (npm dist-tags or the agy manifest). */
export function parseLatest(src: LatestSource, body: unknown): string | null {
  const o = (body ?? {}) as Record<string, unknown>;
  const v = src.kind === 'npm' ? o.latest : src.kind === 'agy' ? o.version : (o as { latestVersion?: unknown }).latestVersion;
  return typeof v === 'string' && VERSION_RE.test(v) ? v : null;
}

/** Human description of a step for the log and the audit trail. */
export function describeStep(s: CliStep): string {
  const env = Object.entries(s.env ?? {}).map(([k, v]) => `${k}=${v} `).join('');
  return 'script' in s ? `${env}curl -fsSL ${s.script} | ${s.shell}${s.args.length ? ` -s ${s.args.join(' ')}` : ''}` : `${env}${s.cmd} ${s.args.join(' ')}`;
}
