'use client';
import { Suspense, useMemo } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { COLUMNS, COLUMN_LABELS, PRIORITIES, TASK_TYPES } from '@hw/shared';
import { useApi } from '@/lib/hooks';
import { Button, Empty, ErrorBox, Input, Loading, PageHeader, Select, Toggle } from '@/components/ui';
import { TaskTable } from '@/components/task-row';
import { typeLabel } from '@/components/status';

const KEYS = ['projectId', 'type', 'column', 'priority', 'blocker', 'agentId', 'q', 'includeArchived'] as const;

function TasksInner() {
  const sp = useSearchParams();
  const router = useRouter();
  const path = usePathname();
  const qs = useMemo(() => {
    const p = new URLSearchParams();
    for (const k of KEYS) {
      const v = sp.get(k);
      if (v) p.set(k, v);
    }
    return p.toString();
  }, [sp]);
  const { data, error, loading, reload } = useApi<any[]>(`/tasks${qs ? `?${qs}` : ''}`, { live: (e) => e.type.startsWith('task.') || e.type.startsWith('question.') || e.type.startsWith('mr.'), debounceMs: 1200 });
  const { data: projects } = useApi<any[]>('/projects');
  const { data: agents } = useApi<any>('/agents');

  const setParam = (k: string, v: string) => {
    const p = new URLSearchParams(sp.toString());
    if (v) p.set(k, v);
    else p.delete(k);
    router.replace(`${path}?${p.toString()}`);
  };

  return (
    <div>
      <PageHeader title="Semua task" subtitle="Filter berdasarkan project, tipe, kolom, prioritas, agent, atau blocker." />
      <div className="mb-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-8">
        <Input placeholder="Cari judul / TASK-12" defaultValue={sp.get('q') ?? ''} onKeyDown={(e) => e.key === 'Enter' && setParam('q', (e.target as HTMLInputElement).value)} aria-label="Cari" className="xl:col-span-2" />
        <Select value={sp.get('projectId') ?? ''} onChange={(e) => setParam('projectId', e.target.value)} aria-label="Project">
          <option value="">Semua project</option>
          {(projects ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.key}
            </option>
          ))}
        </Select>
        <Select value={sp.get('type') ?? ''} onChange={(e) => setParam('type', e.target.value)} aria-label="Tipe">
          <option value="">Semua tipe</option>
          {TASK_TYPES.map((t) => (
            <option key={t} value={t}>
              {typeLabel(t)}
            </option>
          ))}
        </Select>
        <Select value={sp.get('column') ?? ''} onChange={(e) => setParam('column', e.target.value)} aria-label="Kolom">
          <option value="">Semua kolom</option>
          {COLUMNS.map((c) => (
            <option key={c} value={c}>
              {COLUMN_LABELS[c]}
            </option>
          ))}
        </Select>
        <Select value={sp.get('priority') ?? ''} onChange={(e) => setParam('priority', e.target.value)} aria-label="Prioritas">
          <option value="">Semua prioritas</option>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </Select>
        <Select value={sp.get('blocker') ?? ''} onChange={(e) => setParam('blocker', e.target.value)} aria-label="Blocker">
          <option value="">Semua blocker</option>
          <option value="question">Menunggu jawaban</option>
          <option value="quota">Menunggu quota</option>
          <option value="dependency">Menunggu dependency</option>
          <option value="failed">Gagal</option>
        </Select>
        <Select value={sp.get('agentId') ?? ''} onChange={(e) => setParam('agentId', e.target.value)} aria-label="Agent">
          <option value="">Semua agent</option>
          {(agents?.agents ?? [])
            .filter((a: any) => a.enabled)
            .map((a: any) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
        </Select>
      </div>
      <div className="mb-3 flex items-center justify-between">
        <Toggle checked={sp.get('includeArchived') === 'true'} onChange={(v) => setParam('includeArchived', v ? 'true' : '')} label="Tampilkan yang diarsipkan" />
        {qs && (
          <Button variant="ghost" size="sm" onClick={() => router.replace(path)}>
            Reset filter
          </Button>
        )}
      </div>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Loading what="task" /> : (data ?? []).length === 0 ? <Empty title={qs ? 'Tidak ada task yang cocok dengan filter' : 'Belum ada task'}>{qs ? 'Ubah atau reset filter.' : 'Buat task dari tombol “Task baru” di atas.'}</Empty> : <TaskTable tasks={data ?? []} />}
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
