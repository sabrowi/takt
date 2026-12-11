'use client';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { api, post } from '@/lib/api';
import { HwEvent, useEvents, useRealtime } from '@/lib/realtime';
import { ago, describeEvent } from '@/lib/format';
import { Badge, Button, Empty, ErrorBox, Loading, PageHeader, Panel, ProgressBar, cx, useAction } from '@/components/ui';
import { HealthBadge, QuotaBadge, RunBadge, roleLabel } from '@/components/status';

function RunCard({ r, events }: { r: any; events: HwEvent[] }) {
  const act = useAction();
  return (
    <article className="flex flex-col rounded-md border border-line bg-panel">
      <header className="border-b border-line px-3 py-2">
        <div className="flex items-start justify-between gap-2">
          <Link href={`/tasks/${r.taskId}`} className="min-w-0 text-[13px] font-medium hover:underline">
            <span className="text-muted">{r.taskKey}</span> {r.title}
          </Link>
          <RunBadge status={r.status} />
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
          <span>{roleLabel(r.role)}</span>·<span className="text-text">{r.agentId}</span>
          {r.modelId && <span>({r.modelId})</span>}
          {r.simulated && <Badge>simulated</Badge>}
          {(r.degraded ?? []).length > 0 && <Badge tone="warn" title={(r.degraded ?? []).join(', ')}>degraded</Badge>}
          <span>· mulai {ago(r.startedAt)}</span>
        </div>
        {r.progressTotal ? (
          <div className="mt-1.5">
            <ProgressBar value={r.progressDone ?? 0} max={r.progressTotal} />
          </div>
        ) : null}
        {r.phase && <div className="mt-1 truncate text-xs text-muted">{r.phase}</div>}
      </header>
      <ol className="h-48 overflow-y-auto px-3 py-1.5 font-mono text-[11.5px] leading-5 scroll-thin" aria-live="polite">
        {events.length === 0 && <li className="text-muted">Menunggu event dari sesi…</li>}
        {events.map((e) => (
          <li key={e.sequence} className={cx('truncate', e.type === 'agent.failed' && 'text-bad', e.type === 'agent.command.running' && 'text-info')} title={describeEvent(e)}>
            <span className="text-muted">{new Date(e.occurredAt).toLocaleTimeString('id-ID')} </span>
            {describeEvent(e)}
          </li>
        ))}
      </ol>
      <footer className="flex gap-2 border-t border-line px-3 py-2">
        <Button size="sm" busy={act.busy} onClick={() => act.run(() => post(`/runs/${r.runId}/pause`))}>
          Jeda (checkpoint)
        </Button>
        <Button size="sm" variant="danger" busy={act.busy} onClick={() => confirm(`Hentikan run ${r.taskKey}?`) && act.run(() => post(`/runs/${r.runId}/stop`))}>
          Stop
        </Button>
        <ErrorBox error={act.error} />
      </footer>
    </article>
  );
}

export default function MissionPage() {
  const { snapshot, connected, latest } = useRealtime();
  const [byRun, setByRun] = useState<Record<string, HwEvent[]>>({});
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!latest || loaded) return;
    setLoaded(true);
    api<{ events: HwEvent[] }>(`/events?cursor=${Math.max(0, latest - 600)}`).then((r) => {
      const m: Record<string, HwEvent[]> = {};
      for (const e of r.events ?? []) if (e.runId) (m[e.runId] ??= []).push({ ...e, sequence: Number(e.sequence) });
      setByRun((cur) => {
        const out = { ...m };
        for (const [k, v] of Object.entries(cur)) out[k] = [...(out[k] ?? []), ...v].filter((e, i, a) => a.findIndex((x) => x.sequence === e.sequence) === i);
        return out;
      });
    });
  }, [latest, loaded]);

  useEvents((e) => {
    if (!e.runId) return;
    setByRun((m) => ({ ...m, [e.runId!]: [...(m[e.runId!] ?? []), e].slice(-150) }));
  });

  const runs = snapshot?.activeRuns ?? [];
  const agents = snapshot?.agents ?? [];
  const reversed = useMemo(() => Object.fromEntries(Object.entries(byRun).map(([k, v]) => [k, [...v].reverse()])), [byRun]);

  if (!snapshot) return <Loading what="snapshot realtime" />;
  return (
    <div className="space-y-4">
      <PageHeader title="Mission Control" subtitle={`${runs.length} run aktif · ${snapshot.needResponse} menunggu respons · realtime ${connected ? 'tersambung' : 'terputus'}`} />
      {runs.length === 0 ? (
        <Empty title="Tidak ada run aktif">Run muncul di sini saat scheduler memberi lease ke agent. Event diperbarui langsung dari sesi.</Empty>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2 2xl:grid-cols-3">
          {runs.map((r: any) => (
            <RunCard key={r.runId} r={r} events={reversed[r.runId] ?? []} />
          ))}
        </div>
      )}
      <div className="grid gap-4 xl:grid-cols-[1.5fr_1fr]">
        <Panel title="Agent">
          <div className="grid gap-2 sm:grid-cols-2">
            {agents
              .filter((a: any) => a.enabled && a.runtime !== 'hermes')
              .map((a: any) => (
                <div key={a.id} className="rounded-md border border-line p-2 text-[13px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{a.name}</span>
                    <HealthBadge health={a.health} />
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted">
                    <span>
                      {a.activeRuns}/{a.maxConcurrency} slot · {a.runtime}
                    </span>
                    <QuotaBadge status={a.quotaStatus} title={a.quotaReason ?? undefined} />
                  </div>
                  <div className="mt-1 truncate text-xs">{a.activity ? `${a.activity.taskKey} · ${a.activity.phase ?? roleLabel(a.activity.role)}` : <span className="text-muted">idle</span>}</div>
                </div>
              ))}
          </div>
        </Panel>
        <Panel title="Worker">
          {snapshot.workers.filter((w: any) => !w.stale && w.status === 'online').length === 0 && <p className="mb-2 text-[13px] text-warn">Tidak ada worker online. Jalankan proses hw-worker; task tetap antri sampai ada worker.</p>}
          {snapshot.workers.length > 0 && (
            <ul className="space-y-2 text-[13px]">
              {snapshot.workers.filter((w: any) => !w.stale && w.status === 'online').map((w: any) => (
                <li key={w.id} className="flex items-center justify-between gap-2">
                  <span className="truncate">{w.name}</span>
                  <span className="flex items-center gap-2 text-xs text-muted">
                    {w.activeRuns}/{w.slots} slot · heartbeat {ago(w.lastHeartbeatAt)}
                    <Badge tone={w.stale || w.status !== 'online' ? 'bad' : 'ok'}>{w.stale ? 'stale' : w.status}</Badge>
                  </span>
                </li>
              ))}
              {snapshot.workers.some((w: any) => w.stale || w.status !== 'online') && (
                <li className="text-xs text-muted">
                  {snapshot.workers.filter((w: any) => w.stale || w.status !== 'online').length} proses worker berhenti dalam 1 jam terakhir (lease-nya sudah diambil alih). Detail di halaman Workers.
                </li>
              )}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}
