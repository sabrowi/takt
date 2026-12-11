'use client';
import { COLUMN_LABELS, QUOTA_STATUS_LABELS, ROLE_LABELS } from '@hw/shared';
import { Badge, Tone } from './ui';

const EXEC_TONE: Record<string, Tone> = { idle: 'neutral', queued: 'info', leased: 'info', running: 'accent', paused: 'warn', waiting_quota: 'warn', retrying: 'warn', failed: 'bad', canceled: 'neutral' };
const EXEC_LABEL: Record<string, string> = { idle: 'idle', queued: 'antri', leased: 'leased', running: 'berjalan', paused: 'dijeda', waiting_quota: 'menunggu quota', retrying: 'retry', failed: 'gagal', canceled: 'dibatalkan' };

export function ExecBadge({ state }: { state: string }) {
  if (state === 'idle') return null;
  return <Badge tone={EXEC_TONE[state] ?? 'neutral'}>{EXEC_LABEL[state] ?? state}</Badge>;
}

const SUB_LABEL: Record<string, string> = {
  revision_required: 'perlu revisi',
  waiting_dependencies: 'menunggu dependency',
  waiting_quota: 'menunggu quota',
  paused_quota: 'dijeda (quota)',
  waiting_capability: 'menunggu capability',
  awaiting_design_approval: 'menunggu approval desain',
  pending_approval: 'menunggu approval',
  finalizing: 'membuat MR',
  mr_creation_failed: 'MR gagal',
  escalated: 'eskalasi',
  archived: 'diarsipkan',
  waiting_children: 'menunggu subtask',
};
export function SubBadge({ sub }: { sub?: string | null }) {
  if (!sub) return null;
  const tone: Tone = ['mr_creation_failed', 'escalated'].includes(sub) ? 'bad' : ['revision_required', 'waiting_quota', 'paused_quota', 'waiting_capability'].includes(sub) ? 'warn' : 'neutral';
  return <Badge tone={tone}>{SUB_LABEL[sub] ?? sub}</Badge>;
}

export function ColumnBadge({ column }: { column: string }) {
  const tone: Tone = column === 'DONE' ? 'ok' : column === 'NEED_RESPONSE' ? 'warn' : column === 'IN_PROGRESS' || column === 'REVIEW' ? 'info' : 'neutral';
  return <Badge tone={tone}>{(COLUMN_LABELS as Record<string, string>)[column] ?? column}</Badge>;
}

export function PriorityBadge({ priority }: { priority: string }) {
  if (priority === 'normal') return null;
  return <Badge tone={priority === 'urgent' ? 'bad' : priority === 'high' ? 'warn' : 'neutral'}>{priority}</Badge>;
}

const TYPE_LABEL: Record<string, string> = { FEATURE: 'Feature', BUG_FIX: 'Bug fix', HOTFIX: 'Hotfix', QUESTION: 'Question', DATA_REQUEST: 'Data', INVESTIGATION: 'Investigasi', REFACTOR: 'Refactor', DOCUMENTATION: 'Docs', MAINTENANCE: 'Maintenance', CODE_REVIEW: 'Code review' };
export function TypeBadge({ type }: { type: string }) {
  return <span className="text-[11px] font-medium text-muted">{TYPE_LABEL[type] ?? type}</span>;
}
export const typeLabel = (t: string) => TYPE_LABEL[t] ?? t;

const QUOTA_TONE: Record<string, Tone> = { available: 'ok', busy: 'info', near_limit: 'warn', exhausted: 'bad', rate_limited: 'bad', unknown: 'neutral', stale: 'warn', budget_exceeded: 'bad', auth_required: 'bad', offline: 'bad', disabled: 'neutral' };
export function QuotaBadge({ status, title }: { status?: string | null; title?: string }) {
  if (!status) return <Badge>tanpa pool</Badge>;
  return (
    <Badge tone={QUOTA_TONE[status] ?? 'neutral'} title={title}>
      {(QUOTA_STATUS_LABELS as Record<string, string>)[status] ?? status}
    </Badge>
  );
}

export function TestBadge({ status }: { status: string }) {
  const tone: Tone = status === 'passed' ? 'ok' : status === 'failed' || status === 'error' ? 'bad' : status === 'waived' ? 'warn' : 'neutral';
  const label = status === 'not_run' ? 'not run' : status;
  return <Badge tone={tone}>{label}</Badge>;
}

export function RunBadge({ status }: { status: string }) {
  const tone: Tone = status === 'succeeded' ? 'ok' : ['failed', 'lost'].includes(status) ? 'bad' : ['running', 'leased'].includes(status) ? 'accent' : ['suspended', 'stopped', 'stop_requested', 'pause_requested'].includes(status) ? 'warn' : 'neutral';
  return <Badge tone={tone}>{status}</Badge>;
}

export const roleLabel = (r: string) => (ROLE_LABELS as Record<string, string>)[r] ?? r;

export function HealthBadge({ health }: { health: string }) {
  const tone: Tone = health === 'ok' ? 'ok' : health === 'degraded' || health === 'unsupported' ? 'warn' : health === 'offline' || health === 'not_installed' ? 'bad' : 'neutral';
  return <Badge tone={tone}>{health}</Badge>;
}
