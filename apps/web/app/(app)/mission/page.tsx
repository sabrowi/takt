'use client';
import { useMemo } from 'react';
import { post } from '@/lib/api';
import { useRealtime } from '@/lib/realtime';
import { ActivityStream, useActivityLog } from '@/lib/activity';
import { ago, describeEvent } from '@/lib/format';
import { AgentMark, Badge, Button, Empty, ErrorBox, LinkButton, ListRow, Loading, Notice, PageHeader, Panel, ProgressBar, RowText, Stat, StatGrid, useAction } from '@/components/ui';
import { HealthBadge, QuotaBadge, RunBadge, roleLabel, QUOTA_BLOCKED } from '@/components/status';
import { Icon } from '@/components/icons';


function SessionRow({ r, last }: { r: any; last?: string }) {
  const act = useAction();
  return (
    <ListRow className="items-start">
      <AgentMark id={r.agentId} className="mt-0.5" />
      <RowText
        title={
          <>
            {r.agentId} · {r.taskKey}
          </>
        }
        sub={`${r.title} · ${roleLabel(r.role)}${r.phase ? ` · ${r.phase}` : ''}`}
      >
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <RunBadge status={r.status} />
          {r.simulated && <Badge>simulated</Badge>}
          {(r.degraded ?? []).length > 0 && (
            <Badge tone="warn" title={(r.degraded ?? []).join(', ')}>
              degraded
            </Badge>
          )}
          <span className="text-[11px] text-muted">mulai {ago(r.startedAt)}{r.modelId ? ` · ${r.modelId}` : ''}</span>
        </div>
        {r.progressTotal ? (
          <div className="mt-2 flex max-w-md items-center gap-2">
            <ProgressBar value={r.progressDone ?? 0} max={r.progressTotal} />
            <span className="shrink-0 text-[11px] tabular-nums text-muted">
              {r.progressDone ?? 0}/{r.progressTotal}
            </span>
          </div>
        ) : null}
        {last && <p className="mt-1.5 truncate font-mono text-[11px] text-muted" title={last}>{last}</p>}
        <ErrorBox error={act.error} />
      </RowText>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="ghost" busy={act.busy} title="Jeda di checkpoint berikutnya" aria-label={`Jeda ${r.taskKey}`} onClick={() => act.run(() => post(`/runs/${r.runId}/pause`))}>
          <Icon name="pause" />
        </Button>
        <Button size="sm" variant="ghost" busy={act.busy} title="Hentikan run" aria-label={`Hentikan ${r.taskKey}`} className="text-bad" onClick={() => confirm(`Hentikan run ${r.taskKey}?`) && act.run(() => post(`/runs/${r.runId}/stop`))}>
          <Icon name="stop" />
        </Button>
        <LinkButton href={`/tasks/${r.taskId}`} icon="chev">
          Periksa
        </LinkButton>
      </div>
    </ListRow>
  );
}

export default function MissionPage() {
  const { snapshot, connected } = useRealtime();
  const events = useActivityLog(80);

  const lastByRun = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of events) if (e.runId && !m.has(e.runId)) m.set(e.runId, describeEvent(e));
    return m;
  }, [events]);

  if (!snapshot) return <Loading what="snapshot realtime" />;
  const runs = snapshot.activeRuns ?? [];
  const agents = (snapshot.agents ?? []).filter((a: any) => a.enabled && a.runtime !== 'hermes');
  const online = snapshot.workers.filter((w: any) => !w.stale && w.status === 'online');
  const slots = online.reduce((n: number, w: any) => n + w.slots, 0);
  const used = online.reduce((n: number, w: any) => n + w.activeRuns, 0);
  const eligible = agents.filter((a: any) => a.health !== 'offline' && !QUOTA_BLOCKED.includes(a.quotaStatus) && a.activeRuns < a.maxConcurrency).length;
  const blocked = agents.filter((a: any) => QUOTA_BLOCKED.includes(a.quotaStatus));

  return (
    <div>
      <PageHeader title="Mission Control" subtitle="Pantau sesi agent, beban kerja, dan event aktivitas yang dinormalisasi." actions={<LinkButton href="/office" icon="office">Virtual Office</LinkButton>} />
      <StatGrid>
        <Stat label="Sesi aktif" value={runs.length} sub="Run yang memegang lease" icon="bot" />
        <Stat label="Agent siap" value={`${eligible}/${agents.length}`} sub="Sehat, quota tersedia, ada slot" icon="check" color="var(--ok)" />
        <Stat label="Butuh respons Anda" value={snapshot.needResponse} sub="Keputusan manusia tertunda" icon="chat" color="var(--warn)" />
        <Stat label="Slot worker" value={`${used}/${slots}`} sub={`${online.length} worker online`} icon="server" color={online.length ? undefined : 'var(--bad)'} />
      </StatGrid>

      <div className="grid gap-3.5 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="grid content-start gap-3.5">
          <Panel title={`Sesi aktif (${runs.length})`}>
            {runs.length === 0 ? (
              <Empty title="Tidak ada run aktif">Run muncul di sini saat scheduler memberi lease ke agent. Status dan event diperbarui langsung dari sesi.</Empty>
            ) : (
              runs.map((r: any) => <SessionRow key={r.runId} r={r} last={lastByRun.get(r.runId)} />)
            )}
          </Panel>
          <Panel title="Agent" actions={<LinkButton href="/agents" icon="bot">Agents & Models</LinkButton>}>
            {agents.map((a: any) => (
              <ListRow key={a.id}>
                <AgentMark id={a.id} name={a.name} />
                <RowText
                  title={a.name}
                  sub={`${a.runtime} · slot ${a.activeRuns}/${a.maxConcurrency} · ${a.activity ? `${a.activity.taskKey} · ${a.activity.phase ?? roleLabel(a.activity.role)}` : 'idle'}`}
                />
                <HealthBadge health={a.health} />
                <QuotaBadge status={a.quotaStatus} title={a.quotaReason ?? undefined} />
              </ListRow>
            ))}
          </Panel>
        </div>

        <div className="grid content-start gap-3.5">
          <Panel title={<>Aliran aktivitas <Badge color={connected ? 'var(--ok)' : 'var(--bad)'}>{connected ? 'Live' : 'Terputus'}</Badge></>}>
            <ActivityStream events={events} className="max-h-[420px]" />
          </Panel>
          <Panel title="Scheduler" actions={<LinkButton href="/quota" icon="gauge">Kelola quota</LinkButton>}>
            <p className="text-xs text-muted">Quota, lease worker, dan kebijakan fallback dievaluasi sebelum setiap dispatch. Agent yang quota-nya habis tidak menerima assignment baru.</p>
            <div className="mt-3 grid gap-2">
              {blocked.map((a: any) => (
                <Notice key={a.id}>
                  {a.name}: {a.quotaLabel ?? a.quotaStatus}. Assignment baru diblokir.
                </Notice>
              ))}
              {online.length === 0 && <Notice tone="bad">Tidak ada worker online. Jalankan proses takt-worker; task tetap antri sampai ada worker.</Notice>}
            </div>
            {online.map((w: any) => (
              <ListRow key={w.id} className="py-2.5">
                <Icon name="server" className="text-muted" />
                <RowText title={w.name} sub={`${w.activeRuns}/${w.slots} slot · heartbeat ${ago(w.lastHeartbeatAt)}`} />
                <Badge tone="ok">online</Badge>
              </ListRow>
            ))}
            {snapshot.workers.some((w: any) => w.stale || w.status !== 'online') && (
              <p className="mt-2 text-[11px] text-muted">
                {snapshot.workers.filter((w: any) => w.stale || w.status !== 'online').length} proses worker berhenti dalam 1 jam terakhir; lease-nya sudah diambil alih. Detail di halaman Workers.
              </p>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
