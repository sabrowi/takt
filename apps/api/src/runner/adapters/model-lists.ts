/**
 * Parsers for the model lists each runtime's CLI prints. Pure functions so the parsing is tested with fixtures,
 * without running the CLIs.
 */
export type ListedModel = { modelId: string; label: string };

/** A model id we pass to a CLI as an argument: no spaces, no leading dash (it would read as a flag). */
export const MODEL_ID_RE = /^[A-Za-z0-9][\w.:/@+[\]-]{0,199}$/;

function dedupe(models: ListedModel[]): ListedModel[] {
  const seen = new Set<string>();
  return models.filter((m) => MODEL_ID_RE.test(m.modelId) && !seen.has(m.modelId) && (seen.add(m.modelId), true));
}

/** `codex debug models`: the catalog this Codex build supports for the login; hidden entries are internal. */
export function parseCodexModels(stdout: string): ListedModel[] {
  const j = JSON.parse(stdout.slice(stdout.indexOf('{')));
  const list = Array.isArray(j) ? j : j.models;
  if (!Array.isArray(list)) throw new Error('output codex tanpa daftar models');
  return dedupe(
    list
      .filter((m: any) => m && typeof m.slug === 'string' && m.visibility !== 'hide')
      .sort((a: any, b: any) => (a.priority ?? 99) - (b.priority ?? 99))
      .map((m: any) => ({ modelId: m.slug, label: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug })),
  );
}

/** `agy models`: one `id<TAB>label` per line after a "Fetching…" banner. */
export function parseAgyModels(stdout: string): ListedModel[] {
  return dedupe(
    stdout
      .split('\n')
      .map((l) => l.split('\t'))
      .filter((p) => p.length >= 2 && p[0].trim())
      .map(([id, ...label]) => ({ modelId: id.trim(), label: label.join(' ').trim() || id.trim() })),
  );
}

/** `grok models`: `  * id (default)` / `  - id` under "Available models:". */
export function parseGrokModels(stdout: string): ListedModel[] {
  const out: ListedModel[] = [];
  for (const l of stdout.split('\n')) {
    const m = l.match(/^\s*[*-]\s+(\S+)/);
    if (m) out.push({ modelId: m[1], label: m[1] });
  }
  return dedupe(out);
}

/** `opencode models`: one `provider/model` per line. */
export function parseOpencodeModels(stdout: string): ListedModel[] {
  return dedupe(
    stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^[\w.-]+\/\S+$/.test(l))
      .map((l) => ({ modelId: l, label: l })),
  );
}

/**
 * Claude Code has no command that lists models, so this is a built-in catalog of current model ids.
 * Every entry is still verified with a real call before it is saved.
 */
export const CLAUDE_CATALOG: ListedModel[] = [
  { modelId: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
  { modelId: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { modelId: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { modelId: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
];
