import type { HwEvent } from './realtime';

export function ago(d?: string | Date | null) {
  if (!d) return '-';
  const t = typeof d === 'string' ? new Date(d).getTime() : d.getTime();
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 0) return `dalam ${dur(-s)}`;
  if (s < 45) return 'baru saja';
  return `${dur(s)} lalu`;
}

export function dur(s: number) {
  if (s < 60) return `${s} dtk`;
  if (s < 3600) return `${Math.round(s / 60)} mnt`;
  if (s < 86400) return `${Math.floor(s / 3600)} j ${Math.round((s % 3600) / 60)} mnt`;
  return `${Math.floor(s / 86400)} hr ${Math.round((s % 86400) / 3600)} j`;
}

export function dt(d?: string | Date | null) {
  if (!d) return '-';
  return new Date(d).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
}

export function ms(n?: number | null) {
  if (n == null) return '-';
  return n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(1)} s`;
}

export function usd(n?: number | null) {
  if (n == null) return '-';
  return `$${n.toFixed(n < 1 ? 3 : 2)}`;
}

export function num(n?: number | null) {
  if (n == null) return '-';
  return n.toLocaleString('id-ID');
}

const short = (s: unknown, n = 80) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** Human-readable line for the activity feed. Unknown types fall back to the raw type. */
export function describeEvent(e: HwEvent): string {
  const p = e.payload ?? {};
  switch (e.type) {
    case 'task.created':
      return `Task dibuat: ${short(p.title)}`;
    case 'task.transitioned':
      return `Pindah ${p.from ?? '?'} → ${p.to}${p.reason ? ` (${p.reason})` : ''}`;
    case 'task.transition_rejected':
      return `Perpindahan ditolak: ${short(p.reason ?? p.code, 120)}`;
    case 'task.completed':
      return 'Task selesai';
    case 'task.canceled':
      return 'Task dibatalkan';
    case 'task.updated':
      if (p.triage) return `Triage: ${p.triage.type} · ${p.triage.priority} · ${p.triage.complexity} (${p.triage.source})`;
      if (p.progressTotal) return `Progress ${p.progressDone}/${p.progressTotal}${p.current ? ` — ${short(p.current, 60)}` : ''}`;
      return p.phase ? `Status: ${short(p.phase, 100)}` : `Status: ${p.execState ?? ''} ${p.substatus ?? ''}`.trim();
    case 'plan.created':
      return `Plan v${p.version} dibuat (${p.steps} langkah, ${p.criteria} kriteria) — ${p.status}`;
    case 'question.created':
      return `Pertanyaan: ${short(p.title, 100)}`;
    case 'question.answered':
      return 'Pertanyaan dijawab';
    case 'approval.decided':
      return `Approval ${p.kind?.replace('approval_', '') ?? ''}: ${p.decision}`;
    case 'run.queued':
      return `Antri: ${p.kind}`;
    case 'run.leased':
      return `Lease ${p.kind} → ${p.agentId ?? 'system'}${p.model ? ` (${p.model})` : ''}, token ${p.fencingToken}`;
    case 'agent.started':
      return `${p.agentId ?? 'agent'} mulai ${p.kind ?? p.phase ?? ''}${p.simulated ? ' [simulated]' : ''}`;
    case 'agent.message':
      return short(p.text ?? p.message, 140);
    case 'agent.file.reading':
      return `Membaca ${short(p.path ?? p.file, 90)}`;
    case 'agent.file.editing':
      return `Mengubah ${short(p.path ?? p.file, 90)}`;
    case 'agent.command.running':
      return `$ ${short(p.command, 110)}`;
    case 'agent.command.finished':
      return `Selesai (exit ${p.exitCode ?? '?'}) ${short(p.command, 80)}`;
    case 'agent.tool':
      return `Tool ${p.name ?? p.tool ?? ''}`;
    case 'agent.question':
      return `Agent bertanya: ${short(p.title, 100)}`;
    case 'agent.usage':
      return 'Usage diperbarui';
    case 'agent.completed':
      return `${p.agentId ?? 'agent'} selesai ${p.kind ?? ''}`;
    case 'agent.failed':
      return `Gagal: ${p.errorClass ?? ''} ${short(p.error ?? p.reason, 100)}`;
    case 'agent.stopped':
      return `Berhenti: ${p.reason ?? ''}`;
    case 'agent.handover':
      return `Handover ${p.from} → ${p.to} dari checkpoint #${p.checkpointSeq}`;
    case 'agent.activity.unknown':
      return p.activity === 'thinking' ? 'Berpikir…' : 'Aktivitas (tidak terklasifikasi)';
    case 'checkpoint.saved':
      return `Checkpoint #${p.seq} (${p.reason}), ${p.files} file`;
    case 'artifact.created':
      return `Artifact: ${short(p.name, 80)} v${p.version ?? 1}`;
    case 'test.result':
      return `Test ${p.name}: ${p.status}${p.exitCode != null ? ` (exit ${p.exitCode})` : ''} [${p.source}]`;
    case 'review.started':
      return 'Review dimulai';
    case 'review.approved':
      return 'Review APPROVED (gate deterministik lolos)';
    case 'review.rejected':
      return 'Review REJECTED';
    case 'mr.created':
      return p.forge === 'github' ? `PR ${p.reused ? 'direkonsiliasi' : 'dibuat'}: #${p.iid}` : `MR ${p.reused ? 'direkonsiliasi' : 'dibuat'}: !${p.iid}`;
    case 'mr.updated':
      return p.forge === 'github' ? `PR #${p.iid}: ${p.status ?? p.ciStatus}` : `MR !${p.iid}: ${p.status ?? p.ciStatus}`;
    case 'mr.failed':
    case 'mr.creation_failed':
      return `MR/PR gagal: ${short(p.error, 100)}`;
    case 'branch.ready':
      return `Branch ${p.branch} siap di-merge manual (${p.reason})`;
    case 'quota.observed':
      return 'Observasi quota';
    case 'quota.status_changed':
      return `Quota ${p.poolId}: ${p.from} → ${p.to}`;
    case 'quota.exhausted':
      return `Quota habis (${p.agentId}); mencari fallback`;
    case 'worker.status':
      return `Worker ${p.status ?? ''}`;
    default:
      return e.type;
  }
}
