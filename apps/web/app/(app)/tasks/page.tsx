'use client';
import { Suspense, useMemo } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { COLUMNS, COLUMN_LABELS, PRIORITIES, TASK_TYPES } from '@takt/shared';
import { useApi } from '@/lib/hooks';
import { Button, cx, Empty, ErrorBox, Input, Loading, PageHeader, Select, Toggle } from '@/components/ui';
import { TaskTable } from '@/components/task-row';
import { typeLabel } from '@/components/status';
import { BoardStats, Kanban } from '@/components/kanban';
import { TaskDrawer, useTaskDrawer } from '@/components/task-drawer';
import { Icon } from '@/components/icons';

const KEYS = ['projectId', 'type', 'column', 'priority', 'blocker', 'agentId', 'q', 'includeArchived'] as const;
const sel = 'h-8 w-auto max-w-[158px] min-w-0 text-xs';

function TasksInner() {
  const sp = useSearchParams();
  const router = useRouter();
  const path = usePathname();
  const view = sp.get('view') === 'table' ? 'table' : 'board';
  const qs = useMemo(() => {
    const p = new URLSearchParams();
    for (const k of KEYS) {
      const v = sp.get(k);
      // the board shows every column, so a column filter only applies to the table
      if (v && !(view === 'board' && k === 'column')) p.set(k, v);
    }
    return p.toString();
  }, [sp, view]);
  const drawer = useTaskDrawer();
  const { data, error, loading, reload } = useApi<any[]>(`/tasks${qs ? `?${qs}` : ''}`, { live: (e) => e.type.startsWith('task.') || e.type.startsWith('question.') || e.type.startsWith('mr.'), debounceMs: 1200 });
  const { data: projects } = useApi<any[]>('/projects');
  const { data: agents } = useApi<any>('/agents');

  const setParam = (k: string, v: string) => {
    const p = new URLSearchParams(sp.toString());
    if (v) p.set(k, v);
    else p.delete(k);
    router.replace(`${path}?${p.toString()}`);
  };

  const tasks = data ?? [];
  const filtersOn = KEYS.some((k) => sp.get(k));
  return (
    <div>
      <PageHeader
        title="Semua task"
        subtitle="Kelola pekerjaan development di semua project. Klik kartu untuk detail; seret untuk memindah kolom (gate tetap diperiksa server)."
        actions={
          <Button onClick={() => router.push('/mission')}>
            <Icon name="pulse" />
            Mission Control
          </Button>
        }
      />
      {data && <BoardStats tasks={tasks} />}
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-[7px]">
          <div role="group" aria-label="Tampilan" className="inline-flex rounded-md border border-line-strong p-0.5">
            {(['board', 'table'] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => setParam('view', v === 'board' ? '' : v)}
                className={cx('inline-flex h-7 items-center gap-1.5 rounded-[5px] px-2.5 text-xs font-semibold', view === v ? 'bg-accent-soft text-accent-strong' : 'text-muted hover:text-text')}
              >
                <Icon name={v === 'board' ? 'board' : 'list'} className="size-3.5" />
                {v === 'board' ? 'Board' : 'Tabel'}
              </button>
            ))}
          </div>
          <Select className={sel} value={sp.get('projectId') ?? ''} onChange={(e) => setParam('projectId', e.target.value)} aria-label="Filter project">
            <option value="">Semua project</option>
            {(projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Select className={sel} value={sp.get('type') ?? ''} onChange={(e) => setParam('type', e.target.value)} aria-label="Filter tipe">
            <option value="">Semua tipe</option>
            {TASK_TYPES.map((t) => (
              <option key={t} value={t}>
                {typeLabel(t)}
              </option>
            ))}
          </Select>
          <Select className={sel} value={sp.get('agentId') ?? ''} onChange={(e) => setParam('agentId', e.target.value)} aria-label="Filter agent">
            <option value="">Semua agent</option>
            {(agents?.agents ?? [])
              .filter((a: any) => a.enabled)
              .map((a: any) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
          </Select>
          <Select className={sel} value={sp.get('priority') ?? ''} onChange={(e) => setParam('priority', e.target.value)} aria-label="Filter prioritas">
            <option value="">Semua prioritas</option>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </Select>
          <Select className={sel} value={sp.get('blocker') ?? ''} onChange={(e) => setParam('blocker', e.target.value)} aria-label="Filter blocker">
            <option value="">Semua blocker</option>
            <option value="question">Menunggu jawaban</option>
            <option value="quota">Menunggu quota</option>
            <option value="dependency">Menunggu dependency</option>
            <option value="failed">Gagal</option>
          </Select>
          {view === 'table' && (
            <Select className={sel} value={sp.get('column') ?? ''} onChange={(e) => setParam('column', e.target.value)} aria-label="Filter kolom">
              <option value="">Semua kolom</option>
              {COLUMNS.map((c) => (
                <option key={c} value={c}>
                  {COLUMN_LABELS[c]}
                </option>
              ))}
            </Select>
          )}
          <Input className="h-8 w-40 text-xs" placeholder="Judul / TASK-12" defaultValue={sp.get('q') ?? ''} key={sp.get('q') ?? ''} onKeyDown={(e) => e.key === 'Enter' && setParam('q', (e.target as HTMLInputElement).value)} aria-label="Cari judul atau key task" />
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <Toggle checked={sp.get('includeArchived') === 'true'} onChange={(v) => setParam('includeArchived', v ? 'true' : '')} label="Arsip" />
          {filtersOn && (
            <Button variant="ghost" size="sm" onClick={() => router.replace(view === 'table' ? `${path}?view=table` : path)}>
              Reset filter
            </Button>
          )}
          <span className="text-[11px] text-muted">{tasks.length} task</span>
        </div>
      </div>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? (
        <Loading what="task" />
      ) : tasks.length === 0 && filtersOn ? (
        <Empty title="Tidak ada task yang cocok dengan filter">Ubah atau reset filter.</Empty>
      ) : view === 'table' ? (
        tasks.length === 0 ? <Empty title="Belum ada task">Buat task dari tombol “Task baru”.</Empty> : <TaskTable tasks={tasks} />
      ) : (
        <Kanban tasks={tasks} onMoved={reload} onOpen={drawer.open} projectId={sp.get('projectId') ?? undefined} />
      )}
      <TaskDrawer taskId={drawer.taskId} onClose={drawer.close} />
    </div>
  );
}

export default function TasksPage() {
  return (
    <Suspense>
      <TasksInner />
    </Suspense>
  );
}
