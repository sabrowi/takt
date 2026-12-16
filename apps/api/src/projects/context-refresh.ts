import { CONTEXT_DOC_LIMIT } from '@takt/shared';
import { redact } from '../common/redact';

/** `Task.purpose` of a task that reads the project's repositories and proposes context documents. */
export const CONTEXT_REFRESH = 'context_refresh';

/** What the agent of a context refresh returns (Claude --json-schema, Codex --output-schema). */
export const CONTEXT_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    docs: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, content: { type: 'string' }, note: { type: 'string' }, sources: { type: 'array', items: { type: 'string' } } },
        required: ['name', 'content', 'note', 'sources'],
      },
    },
  },
  required: ['summary', 'docs'],
};

export interface CurrentDoc {
  name: string;
  content: string;
  version: number;
}

export interface ParsedProposal {
  name: string;
  content: string;
  note: string;
  sources: string[];
  baseVersion: number;
}

export interface ParsedRefresh {
  summary: string;
  proposals: ParsedProposal[];
  skipped: Array<{ name: string; reason: string }>;
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v : '').slice(0, max);

/**
 * Turns the agent's output into proposals for the project's existing documents. Returns null when the output has
 * no `docs` list (the agent did not do this job). A document the agent left out is not touched; one whose content
 * did not change, an unknown name or a repeated name is skipped with a reason.
 */
export function parseContextProposals(out: Record<string, unknown> | null, current: CurrentDoc[]): ParsedRefresh | null {
  if (!out || !Array.isArray(out.docs)) return null;
  const byName = new Map(current.map((d) => [d.name, d]));
  const proposals: ParsedProposal[] = [];
  const skipped: ParsedRefresh['skipped'] = [];
  const seen = new Set<string>();
  for (const raw of out.docs as unknown[]) {
    const d = (raw ?? {}) as Record<string, unknown>;
    const name = str(d.name, 100).trim();
    const doc = byName.get(name);
    if (!doc) {
      skipped.push({ name: name || '(tanpa nama)', reason: 'bukan dokumen context project ini' });
      continue;
    }
    if (seen.has(name)) {
      skipped.push({ name, reason: 'diusulkan lebih dari sekali; yang pertama dipakai' });
      continue;
    }
    seen.add(name);
    // the agent read repositories that may hold secrets: never keep a credential the platform knows about
    const content = redact(str(d.content, 50_000).trim());
    if (!content) {
      skipped.push({ name, reason: 'isi kosong' });
      continue;
    }
    if (content === doc.content.trim()) {
      skipped.push({ name, reason: 'tidak berubah' });
      continue;
    }
    const sources = (Array.isArray(d.sources) ? d.sources : []).map((s) => redact(str(s, 300).trim())).filter(Boolean).slice(0, 50);
    proposals.push({ name, content: `${content}\n`, note: redact(str(d.note, 1000).trim()), sources, baseVersion: doc.version });
  }
  return { summary: redact(str(out.summary, 4000).trim()), proposals, skipped };
}

/** Narrative for the task's completion report: what was proposed and where to decide. */
export function refreshNarrative(r: ParsedRefresh) {
  const lines = [
    r.summary,
    '',
    r.proposals.length ? '## Usulan (menunggu persetujuan di tab Context project)' : 'Tidak ada dokumen yang perlu diubah.',
    ...r.proposals.map((p) => `- **${p.name}** (${p.content.length} karakter${p.content.length > CONTEXT_DOC_LIMIT ? `, lebih dari batas ${CONTEXT_DOC_LIMIT}` : ''})${p.note ? `: ${p.note}` : ''}`),
    ...(r.skipped.length ? ['', '## Tidak diusulkan', ...r.skipped.map((s) => `- ${s.name}: ${s.reason}`)] : []),
  ];
  return {
    summary: r.summary || `${r.proposals.length} usulan dokumen context`,
    functionalChanges: r.proposals.map((p) => `Usulan ${p.name}`),
    reasons: [],
    acceptanceCriteria: [],
    knownLimitations: r.proposals.filter((p) => p.content.length > CONTEXT_DOC_LIMIT).map((p) => `${p.name} lebih dari ${CONTEXT_DOC_LIMIT} karakter dan akan terpotong di prompt agent.`),
    deploymentNotes: '',
    securityImpact: '',
    answer: lines.join('\n'),
    references: [...new Set(r.proposals.flatMap((p) => p.sources))].map((file) => ({ file })),
  };
}
