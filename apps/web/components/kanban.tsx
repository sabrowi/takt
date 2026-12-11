'use client';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { DndContext, DragEndEvent, DragOverlay, DragStartEvent, PointerSensor, KeyboardSensor, useDraggable, useDroppable, useSensor, useSensors } from '@dnd-kit/core';
import { COLUMNS, COLUMN_LABELS } from '@hw/shared';
import { post } from '@/lib/api';
import { Badge, cx, ErrorBox, ProgressBar } from './ui';
import { PriorityBadge, TypeBadge } from './status';
import { TaskStates } from './task-row';

function Card({ t, dragging }: { t: any; dragging?: boolean }) {
  return (
    <div className={cx('rounded-md border border-line bg-panel p-2 text-[13px]', dragging && 'shadow-xl ring-1 ring-accent')}>
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted">
        <span>{t.key}</span>
        <span className="flex items-center gap-1">
          <TypeBadge type={t.type} />
          <PriorityBadge priority={t.priority} />
        </span>
      </div>
      <Link href={`/tasks/${t.id}`} className="mt-0.5 block font-medium leading-5 hover:underline" onPointerDown={(e) => e.stopPropagation()}>
        {t.title}
      </Link>
      <div className="mt-1">
        <TaskStates t={t} />
      </div>
      {t.lastRun && ['leased', 'running'].includes(t.lastRun.status) && (
        <div className="mt-1 text-[11px] text-muted">
          {t.lastRun.agentId} · {t.phase ?? t.lastRun.role}
        </div>
      )}
      {t.progressTotal ? (
        <div className="mt-1.5">
          <ProgressBar value={t.progressDone ?? 0} max={t.progressTotal} />
        </div>
      ) : null}
      {t.mergeRequest && (
        <div className="mt-1 text-[11px]">
          <Badge tone={t.mergeRequest.ciStatus === 'ci_failed' ? 'bad' : t.mergeRequest.status === 'merged' ? 'ok' : 'info'}>MR {t.mergeRequest.ciStatus ?? t.mergeRequest.status}</Badge>
        </div>
      )}
    </div>
  );
}

function Draggable({ t }: { t: any }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: t.id, data: t, disabled: !!t.canceledAt });
  return (
    <div ref={setNodeRef} {...listeners} {...attributes} className={cx('cursor-grab touch-none', isDragging && 'opacity-30')} aria-roledescription="kartu task yang bisa dipindah">
      <Card t={t} />
    </div>
  );
}

function Column({ id, tasks, highlight }: { id: string; tasks: any[]; highlight: boolean }) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <div ref={setNodeRef} className={cx('flex min-h-40 min-w-0 flex-col rounded-md border bg-panel-2/60', isOver ? 'border-accent' : highlight ? 'border-muted border-dashed' : 'border-line')}>
      <div className="flex items-center justify-between px-2 py-1.5 text-xs font-semibold">
        <span>{(COLUMN_LABELS as Record<string, string>)[id]}</span>
        <span className="text-muted">{tasks.length}</span>
      </div>
      <div className="flex-1 space-y-2 overflow-y-auto px-2 pb-2 scroll-thin" style={{ maxHeight: 'calc(100vh - 260px)' }}>
        {tasks.map((t) => (
          <Draggable key={t.id} t={t} />
        ))}
      </div>
    </div>
  );
}

/**
 * Kanban with deterministic gates: the drop is sent to the backend, which validates the transition
 * (Need Response is system-only; Done requires the full path). A rejected move snaps back with the reason.
 */
export function Kanban({ tasks, onMoved }: { tasks: any[]; onMoved: () => void }) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor));
  const [active, setActive] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<Record<string, string>>({});
  const grouped = useMemo(() => {
    const g: Record<string, any[]> = Object.fromEntries(COLUMNS.map((c) => [c, []]));
    for (const t of tasks) g[optimistic[t.id] ?? t.column]?.push(t);
    return g;
  }, [tasks, optimistic]);

  const onStart = (e: DragStartEvent) => {
    setError(null);
    setActive(e.active.data.current);
  };
  const onEnd = async (e: DragEndEvent) => {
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
      <DndContext sensors={sensors} onDragStart={onStart} onDragEnd={onEnd} onDragCancel={() => setActive(null)}>
        <div className="mt-2 grid auto-cols-[minmax(180px,1fr)] grid-flow-col gap-3 overflow-x-auto pb-2 scroll-thin">
          {COLUMNS.map((c) => (
            <Column key={c} id={c} tasks={grouped[c]} highlight={!!active && c !== active.column && c !== 'NEED_RESPONSE'} />
          ))}
        </div>
        <DragOverlay>{active ? <Card t={active} dragging /> : null}</DragOverlay>
      </DndContext>
    </div>
  );
}
