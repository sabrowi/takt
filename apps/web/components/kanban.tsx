'use client';
import Link from 'next/link';
import { useMemo, useRef, useState } from 'react';
import { DndContext, DragEndEvent, DragOverlay, DragStartEvent, KeyboardSensor, PointerSensor, useDraggable, useDroppable, useSensor, useSensors } from '@dnd-kit/core';
import { COLUMNS, COLUMN_LABELS } from '@takt/shared';
import { post } from '@/lib/api';
import { STAGE_COLOR } from '@/lib/palette';
import { useNewTask } from '@/lib/new-task';
import { AgentMark, cx, Dot, ErrorBox, ProgressBar, Stat, StatGrid } from './ui';
import { Icon } from './icons';
import { TypeBadge, SUB_LABEL } from './status';

/** The one-line status under a card title: what is happening to this task right now, in its state color. */
export function statusLine(t: any): { text: string; color: string } {
  if (t.canceledAt || t.execState === 'canceled') return { text: 'Dibatalkan', color: 'var(--muted)' };
  if (t.openQuestions > 0) return { text: `${t.openQuestions} pertanyaan menunggu jawaban`, color: 'var(--warn)' };
  if (t.execState === 'failed') return { text: t.phase ?? 'Gagal setelah semua retry', color: 'var(--bad)' };
  if (['mr_creation_failed', 'escalated'].includes(t.substatus)) return { text: SUB_LABEL[t.substatus], color: 'var(--bad)' };
  if (t.execState === 'waiting_quota' || ['waiting_quota', 'paused_quota'].includes(t.substatus)) return { text: SUB_LABEL[t.substatus] ?? 'Menunggu quota', color: 'var(--warn)' };
  if (['running', 'leased'].includes(t.execState)) return { text: t.phase ?? 'Berjalan', color: STAGE_COLOR[t.column] ?? 'var(--info)' };
  if (t.execState === 'retrying') return { text: t.phase ?? 'Mencoba ulang', color: 'var(--warn)' };
  if (t.execState === 'queued') return { text: t.phase ?? 'Antri, menunggu agent', color: 'var(--muted)' };
  if (t.substatus) return { text: SUB_LABEL[t.substatus] ?? t.substatus, color: t.substatus === 'revision_required' ? 'var(--warn)' : 'var(--muted)' };
  if (t.column === 'DONE') return { text: t.mergeRequest ? `MR ${t.mergeRequest.ciStatus === 'ci_failed' ? 'CI gagal' : t.mergeRequest.status}` : 'Selesai', color: t.mergeRequest?.ciStatus === 'ci_failed' ? 'var(--bad)' : 'var(--ok)' };
  if (t.column === 'BACKLOG') return { text: 'Siap dikerjakan', color: 'var(--muted)' };
  return { text: 'Menunggu langkah berikutnya', color: 'var(--muted)' };
}

function Card({ t, dragging, onOpen }: { t: any; dragging?: boolean; onOpen?: (id: string) => void }) {
  const st = statusLine(t);
  const high = t.priority === 'high' || t.priority === 'urgent';
  const repos = (t.repositories ?? []).map((r: any) => r.name).join(', ');
  return (
    <article className={cx('min-w-0 rounded-md border border-line-strong bg-panel p-2.5 transition-[border-color,transform] duration-150 hover:-translate-y-px hover:border-accent/60', onOpen && 'cursor-pointer', dragging && 'cursor-grabbing shadow-2xl ring-1 ring-accent', (t.canceledAt || t.execState === 'canceled') && 'opacity-60')}>
      <div className="flex items-center justify-between gap-1 text-[10px] text-muted">
        <span>
          {t.key}
          {t.project?.key ? <span className="text-label"> · {t.project.key}</span> : null}
        </span>
        {high ? (
          <span className="font-medium text-bad" title="Prioritas tinggi">
            ↑ {t.priority === 'urgent' ? 'Urgent' : 'Tinggi'}
          </span>
        ) : (
          <span>{t.priority === 'low' ? 'Rendah' : 'Normal'}</span>
        )}
      </div>
      <h3 className="mt-[7px] mb-[9px] text-xs leading-[1.45] font-semibold tracking-[-0.1px]">
        <Link
          href={`/tasks/${t.id}`}
          onClick={(e) => {
            // plain click lets the card click handler open the drawer (guarded against drag);
            // ctrl/⌘/middle click still opens the full page in a new tab
            if (onOpen && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
              e.preventDefault();
            }
          }}
          className="hover:text-accent-strong focus-visible:outline-offset-1"
        >
          {t.title}
        </Link>
      </h3>
      <TypeBadge type={t.type} />
      {repos && (
        <div className="my-2 flex items-center gap-[5px] truncate text-[10px] text-muted">
          <Icon name="git" className="size-3" />
          <span className="truncate">{repos}</span>
        </div>
      )}
      <div className="mt-[9px] flex items-start gap-[5px] text-[10px]" style={{ color: st.color }}>
        <Dot color={st.color} className="mt-[3px] size-1.5" />
        <span className="line-clamp-2">{st.text}</span>
      </div>
      {t.progressTotal ? (
        <div className="mt-[7px]">
          <ProgressBar value={t.progressDone ?? 0} max={t.progressTotal} />
          <div className="mt-[3px] text-[10px] text-muted">
            {t.progressDone ?? 0}/{t.progressTotal} langkah
          </div>
        </div>
      ) : null}
      <div className="mt-[9px] flex items-center justify-between gap-1 border-t border-line pt-2 text-[10px] text-muted">
        {t.lastRun ? (
          <span className="inline-flex min-w-0 items-center gap-[5px]" title={['leased', 'running'].includes(t.lastRun.status) ? 'Sedang dikerjakan' : 'Agent run terakhir'}>
            <AgentMark id={t.lastRun.agentId} />
            <span className="truncate">{t.lastRun.agentId}</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-[5px]">
            <AgentMark id={null} />
            Belum ditugaskan
          </span>
        )}
        {t.mergeRequest ? (
          <a href={t.mergeRequest.url} target="_blank" rel="noreferrer" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()} className="inline-flex shrink-0 items-center gap-1 hover:text-text" title="Buka merge request">
            <Icon name="git" className="size-3" />
            MR
          </a>
        ) : t.dependsOn?.length ? (
          <span className="shrink-0" title="Jumlah dependency">
            {t.dependsOn.length} dep
          </span>
        ) : null}
      </div>
    </article>
  );
}

function Draggable({ t, onOpen, lastDragAt }: { t: any; onOpen?: (id: string) => void; lastDragAt: React.MutableRefObject<number> }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: t.id, data: t, disabled: !!t.canceledAt });
  const downPos = useRef<{ x: number; y: number } | null>(null);
  return (
    <div
      ref={setNodeRef}
      {...listeners}
      {...attributes}
      aria-label={`${t.key} ${t.title}. Klik atau Enter untuk membuka, seret atau Spasi + panah untuk memindah kolom.`}
      onPointerDown={(e) => {
        downPos.current = { x: e.clientX, y: e.clientY };
        listeners?.onPointerDown?.(e);
      }}
      onClick={(e) => {
        const down = downPos.current;
        downPos.current = null;
        if (!onOpen || isDragging || Date.now() - lastDragAt.current < 250) return;
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        if (e.detail !== 0 && down && Math.hypot(e.clientX - down.x, e.clientY - down.y) >= 6) return;
        if (window.getSelection()?.toString()) return;
        const interactive = (e.target as HTMLElement | null)?.closest('a, button, input, select, textarea');
        // ignore external links/buttons inside the card, but still open drawer when clicking the task title Link
        if (interactive && !(interactive.tagName === 'A' && interactive.getAttribute('href') === `/tasks/${t.id}`)) return;
        onOpen(t.id);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && onOpen && e.target === e.currentTarget) {
          e.preventDefault();
          onOpen(t.id);
          return;
        }
        listeners?.onKeyDown?.(e);
      }}
      className={cx('touch-none rounded-md', onOpen ? 'cursor-pointer' : 'cursor-grab', isDragging && 'cursor-grabbing opacity-30')}
      aria-roledescription="kartu task yang bisa dipindah"
    >
      <Card t={t} onOpen={onOpen} />
    </div>
  );
}

function Lane({ id, tasks, highlight, onOpen, onNew, lastDragAt }: { id: string; tasks: any[]; highlight: boolean; onOpen?: (id: string) => void; onNew?: () => void; lastDragAt: React.MutableRefObject<number> }) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <section ref={setNodeRef} aria-label={`Kolom ${(COLUMN_LABELS as Record<string, string>)[id]}`} className={cx('relative flex min-h-[420px] min-w-0 flex-col rounded-lg border bg-lane p-2', isOver ? 'border-accent' : highlight ? 'border-dashed border-line-strong' : 'border-line')}>
      <div className="flex items-center gap-1.5 px-0.5 pt-1 pb-3 text-[11px] font-[650] whitespace-nowrap">
        <Dot color={STAGE_COLOR[id]} />
        {(COLUMN_LABELS as Record<string, string>)[id]}
        <span className="rounded-[4px] bg-panel-2 px-[5px] py-px text-[10px] font-medium text-muted">{tasks.length}</span>
        {onNew && (
          <button type="button" onClick={onNew} aria-label="Tambah task" className="ml-auto grid size-6 place-items-center rounded text-muted hover:bg-panel-2 hover:text-text">
            <Icon name="plus" className="size-3.5" />
          </button>
        )}
      </div>
      <div className="flex-1 space-y-2 overflow-y-auto scroll-thin" style={{ maxHeight: 'calc(100vh - 330px)' }}>
        {tasks.map((t) => (
          <Draggable key={t.id} t={t} onOpen={onOpen} lastDragAt={lastDragAt} />
        ))}
        {tasks.length === 0 && <div className="px-0.5 py-[18px] text-center text-[11px] text-muted">Tidak ada task</div>}
      </div>
      {onNew && (
        <button type="button" onClick={onNew} className="mt-1 w-full rounded px-0.5 py-1.5 text-left text-[11px] text-muted hover:text-text">
          + Tambah task
        </button>
      )}
    </section>
  );
}

/**
 * Kanban with deterministic gates: the drop is sent to the backend, which validates the transition
 * (Need Response is system-only; Done requires the full path). A rejected move snaps back with the reason.
 */
export function Kanban({ tasks, onMoved, onOpen, projectId }: { tasks: any[]; onMoved: () => void; onOpen?: (id: string) => void; projectId?: string }) {
  const newTask = useNewTask();
  // Space picks a card up (Enter is reserved for opening it); arrows move between lanes
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { keyboardCodes: { start: ['Space'], cancel: ['Escape'], end: ['Space'] } }));
  const [active, setActive] = useState<any | null>(null);
  const lastDragAt = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<Record<string, string>>({});
  const grouped = useMemo(() => {
    const g: Record<string, any[]> = Object.fromEntries(COLUMNS.map((c) => [c, []]));
    for (const t of tasks) g[optimistic[t.id] ?? t.column]?.push(t);
    return g;
  }, [tasks, optimistic]);

  const onStart = (e: DragStartEvent) => {
    lastDragAt.current = Date.now();
    setError(null);
    setActive(e.active.data.current);
  };
  const onEnd = async (e: DragEndEvent) => {
    lastDragAt.current = Date.now();
    const t = active;
    setActive(null);
    const to = e.over?.id as string | undefined;
    if (!t || !to || to === t.column) return;
    if (to === 'NEED_RESPONSE') {
      setError('Need Response hanya diisi sistem saat ada pertanyaan atau approval.');
      return;
    }
    setOptimistic((o) => ({ ...o, [t.id]: to }));
    try {
      await post(`/tasks/${t.id}/transition`, { to, expectedVersion: t.version });
    } catch (err) {
      setError(`${t.key}: ${(err as Error).message}`);
    } finally {
      setOptimistic((o) => {
        const n = { ...o };
        delete n[t.id];
        return n;
      });
      onMoved();
    }
  };

  return (
    <div>
      <ErrorBox error={error} />
      <DndContext sensors={sensors} onDragStart={onStart} onDragEnd={onEnd} onDragCancel={() => ((lastDragAt.current = Date.now()), setActive(null))}>
        <div className="mt-2 grid grid-cols-[repeat(6,minmax(166px,1fr))] gap-2.5 overflow-x-auto pb-2 scroll-thin">
          {COLUMNS.map((c) => (
            <Lane key={c} id={c} tasks={grouped[c]} highlight={!!active && c !== active.column && c !== 'NEED_RESPONSE'} onOpen={onOpen} onNew={c === 'BACKLOG' ? () => newTask({ projectId }) : undefined} lastDragAt={lastDragAt} />
          ))}
        </div>
        <DragOverlay>{active ? <Card t={active} dragging /> : null}</DragOverlay>
      </DndContext>
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[10px] text-muted">
        <span className="inline-flex items-center gap-1.5">
          <Icon name="shield" className="size-3.5" />
          Gate alur diperiksa server: perpindahan yang tidak sah ditolak beserta alasannya.
        </span>
        <span>Seret kartu, atau fokus lalu Spasi + panah.</span>
      </div>
    </div>
  );
}

/** Stat row above a board, counted from the tasks shown (never estimated). */
export function BoardStats({ tasks }: { tasks: any[] }) {
  const live = tasks.filter((t) => !t.canceledAt);
  const n = (f: (t: any) => boolean) => live.filter(f).length;
  const stats = [
    { label: 'Di antrian', value: n((t) => t.column === 'BACKLOG'), sub: 'Siap atau menunggu quota/dependency', icon: 'clock' as const },
    { label: 'Task aktif', value: n((t) => t.column === 'PLAN' || t.column === 'IN_PROGRESS' || t.column === 'REVIEW'), sub: 'Plan, implementasi, review', icon: 'bot' as const },
    { label: 'Butuh respons Anda', value: n((t) => t.column === 'NEED_RESPONSE'), sub: 'Keputusan manusia tertunda', icon: 'chat' as const, color: 'var(--warn)' },
    { label: 'Selesai', value: n((t) => t.column === 'DONE'), sub: 'Output tervalidasi / MR', icon: 'check' as const, color: 'var(--ok)' },
  ];
  return (
    <StatGrid>
      {stats.map((s) => (
        <Stat key={s.label} {...s} />
      ))}
    </StatGrid>
  );
}
