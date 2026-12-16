'use client';
import { useState } from 'react';
import Link from 'next/link';
import { post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { ago } from '@/lib/format';
import { PlanView } from './plan';
import { PrototypePreview } from './preview';
import { Badge, Button, ErrorBox, Textarea, useAction } from './ui';
import { roleLabel } from './status';

const KIND_LABEL: Record<string, string> = { approval_plan: 'Approval plan', approval_design: 'Approval desain', clarification: 'Klarifikasi', approval_command: 'Izin', escalation: 'Eskalasi revisi', scope_change: 'Perubahan scope' };

function PlanForQuestion({ taskId, planId }: { taskId: string; planId: string }) {
  const { data } = useApi<any>(`/tasks/${taskId}`);
  const plan = data?.plans?.find((p: any) => p.id === planId);
  if (!data) return <p className="text-xs text-muted">Memuat plan…</p>;
  if (!plan) return <p className="text-xs text-muted">Plan tidak ditemukan.</p>;
  return <PlanView plan={plan} />;
}

export function QuestionCard({ q, task, onDone, canDecide = true }: { q: any; task?: { id: string; key: string; title: string; project?: { key: string } }; onDone?: () => void; canDecide?: boolean }) {
  const [choice, setChoice] = useState<string>(q.recommended ?? '');
  const [text, setText] = useState('');
  const [mode, setMode] = useState<'idle' | 'revise' | 'reject'>('idle');
  const act = useAction();
  const isApproval = ['approval_plan', 'approval_design', 'approval_command', 'escalation', 'scope_change'].includes(q.kind);
  const taskId = task?.id ?? q.taskId;
  const attachments: Array<{ artifactVersionId: string; kind: string }> = Array.isArray(q.attachments) ? q.attachments : [];
  const options: string[] = Array.isArray(q.options) ? q.options : [];

  const send = async (body: Record<string, unknown>) => {
    const r = await act.run(() => post(`/tasks/${taskId}/questions/${q.id}/answer`, body));
    if (r) onDone?.();
  };

  return (
    <article className="rounded-lg border border-line bg-panel">
      <header className="px-4 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 truncate text-xs text-muted">
            {task ? (
              <Link href={`/tasks/${task.id}`} className="hover:text-text hover:underline">
                {task.key}
                {task.project?.key ? ` · ${task.project.key}` : ''} · {task.title}
              </Link>
            ) : null}
          </span>
          <Badge color={q.kind === 'escalation' ? 'var(--bad)' : 'var(--warn)'}>{KIND_LABEL[q.kind] ?? q.kind}</Badge>
        </div>
        <h2 className="mt-3 text-sm font-semibold tracking-[-0.2px]">{q.title}</h2>
        <p className="mt-0.5 text-[11px] text-muted">
          {q.requestingRole ? `Diminta ${roleLabel(q.requestingRole)} · ` : ''}
          {ago(q.createdAt)}
        </p>
      </header>
      <div className="space-y-3 p-4 pt-3">
        {q.body && <p className="whitespace-pre-wrap text-[13px] leading-5">{q.body}</p>}
        {q.kind === 'approval_plan' && q.targetId && <PlanForQuestion taskId={taskId} planId={q.targetId} />}
        {q.kind === 'approval_design' && q.targetId && <PrototypePreview versionId={q.targetId} height={460} />}
        {attachments.filter((a) => a.kind === 'image').length > 0 && (
          <div className="flex flex-wrap gap-2">
            {attachments
              .filter((a) => a.kind === 'image')
              .map((a) => (
                <a key={a.artifactVersionId} href={`/api/artifacts/${a.artifactVersionId}/download`} target="_blank" rel="noreferrer">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={`/api/artifacts/${a.artifactVersionId}/download`} alt="Screenshot prototype" width={220} height={140} className="h-36 w-auto rounded-sm border border-line object-cover object-top" />
                </a>
              ))}
          </div>
        )}
        {q.targetHash && <p className="text-[11px] text-muted">Approval mengunci versi ini (hash {String(q.targetHash).slice(0, 12)}). Perubahan setelah approval membutuhkan approval baru.</p>}

        {!canDecide ? (
          <p className="text-xs text-muted">Anda tidak punya izin untuk menjawab pertanyaan ini (butuh role owner untuk approval, member untuk klarifikasi).</p>
        ) : isApproval ? (
          <div className="space-y-2">
            {mode !== 'idle' && <Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={mode === 'revise' ? 'Apa yang perlu diubah?' : 'Alasan penolakan (opsional)'} autoFocus />}
            <div className="flex flex-wrap gap-2">
              {mode === 'idle' && (
                <>
                  <Button variant="primary" busy={act.busy} onClick={() => send({ decision: 'approved', choice: options[0] })}>
                    {q.kind === 'escalation' ? 'Izinkan revisi lagi' : 'Approve'}
                  </Button>
                  {['approval_plan', 'approval_design'].includes(q.kind) && <Button onClick={() => setMode('revise')}>Minta revisi</Button>}
                  <Button variant="danger" onClick={() => setMode('reject')}>
                    {q.kind === 'escalation' ? 'Batalkan task' : 'Reject'}
                  </Button>
                </>
              )}
              {mode !== 'idle' && (
                <>
                  <Button variant={mode === 'reject' ? 'danger' : 'primary'} busy={act.busy} disabled={mode === 'revise' && !text.trim()} onClick={() => send({ decision: mode === 'revise' ? 'revision_requested' : 'rejected', text })}>
                    {mode === 'revise' ? 'Kirim permintaan revisi' : q.kind === 'escalation' ? 'Konfirmasi batalkan task' : 'Konfirmasi reject'}
                  </Button>
                  <Button variant="ghost" onClick={() => setMode('idle')}>
                    Batal
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {options.length > 0 && (
              <fieldset className="space-y-1">
                {options.map((o) => (
                  <label key={o} className="flex items-center gap-2 text-[13px]">
                    <input type="radio" name={`q-${q.id}`} className="accent-[var(--accent)]" checked={choice === o} onChange={() => setChoice(o)} />
                    {o}
                    {q.recommended === o && <span className="text-xs text-muted">(rekomendasi)</span>}
                  </label>
                ))}
              </fieldset>
            )}
            <Textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={options.length ? 'Catatan tambahan (opsional)' : 'Jawaban Anda'} />
            <Button variant="primary" busy={act.busy} disabled={!choice && !text.trim()} onClick={() => send({ choice: choice || undefined, text: text || undefined })}>
              Kirim jawaban
            </Button>
          </div>
        )}
        <ErrorBox error={act.error} />
      </div>
    </article>
  );
}
