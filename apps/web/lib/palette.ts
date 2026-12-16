/**
 * Color roles from the UI reference, expressed as CSS variables so both themes work.
 * Stage, type and agent colors only label real data; none of them is decoration.
 */
export const STAGE_COLOR: Record<string, string> = {
  BACKLOG: 'var(--muted)',
  PLAN: 'var(--accent)',
  NEED_RESPONSE: 'var(--warn)',
  IN_PROGRESS: 'var(--info)',
  REVIEW: 'var(--review)',
  DONE: 'var(--ok)',
};

export const TYPE_COLOR: Record<string, string> = {
  FEATURE: 'var(--accent)',
  BUG_FIX: 'var(--bad)',
  HOTFIX: 'var(--bad)',
  QUESTION: 'var(--info)',
  DATA_REQUEST: 'var(--ok)',
  INVESTIGATION: 'var(--warn)',
  REFACTOR: 'var(--muted)',
  DOCUMENTATION: 'var(--info)',
  MAINTENANCE: 'var(--warn)',
  CODE_REVIEW: 'var(--muted)',
};

const AGENT_FIXED: Record<string, string> = {
  takt: 'var(--accent)',
  orchestrator: 'var(--accent)',
  hermes: 'var(--accent)',
  'claude-code': 'var(--review)',
  codex: 'var(--ok)',
  'simulator-a': 'var(--info)',
  'simulator-a2': 'var(--warn)',
  'simulator-b': 'var(--muted)',
};
const ROTATION = ['var(--info)', 'var(--warn)', 'var(--review)', 'var(--ok)', 'var(--accent)', 'var(--bad)'];
const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

export const agentColor = (id?: string | null) => (id ? AGENT_FIXED[id] ?? ROTATION[hash(id) % ROTATION.length] : 'var(--muted)');
export const projectColor = (key: string) => ROTATION[hash(key) % ROTATION.length];

/** One or two characters for the square agent mark: T (Takt), C (Claude Code), X (Codex), H (Hermes), AG / AC (Antigravity), GK (Grok), OC (OpenCode), SA / A2 / SB (simulators). */
export function agentInitials(id?: string | null, name?: string | null) {
  if (!id) return '–';
  if (id === 'takt' || id === 'orchestrator') return 'T';
  if (id === 'claude-code') return 'C';
  if (id === 'codex') return 'X';
  if (id === 'hermes') return 'H';
  const fixed: Record<string, string> = { antigravity: 'AG', 'antigravity-claude': 'AC', 'grok-build': 'GK', opencode: 'OC' };
  if (fixed[id]) return fixed[id];
  const sim = id.match(/^simulator-(.+)$/);
  if (sim) return sim[1].length > 1 ? sim[1].toUpperCase().slice(0, 2) : `S${sim[1].toUpperCase()}`;
  const words = (name ?? id).replace(/\(.*?\)/g, '').split(/[\s_-]+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : words[0]?.slice(0, 2) ?? '?').toUpperCase();
}
