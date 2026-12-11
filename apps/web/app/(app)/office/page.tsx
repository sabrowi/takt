'use client';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { eventToActivity } from '@hw/shared';
import { useEvents, useRealtime } from '@/lib/realtime';
import { Badge, KV, Loading, PageHeader, Panel } from '@/components/ui';
import { QuotaBadge, roleLabel } from '@/components/status';
import type { OfficeAgent } from '@/components/office';

const OfficeCanvas = dynamic(() => import('@/components/office').then((m) => m.OfficeCanvas), { ssr: false, loading: () => <Loading what="kantor" /> });

export default function OfficePage() {
  const { snapshot } = useRealtime();
  const [activity, setActivity] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [reduced, setReduced] = useState(false);
  useEffect(() => setReduced(window.matchMedia('(prefers-reduced-motion: reduce)').matches), []);

  useEvents((e) => {
    const agentId = e.payload?.agentId as string | undefined;
    if (!agentId) return;
    const a = eventToActivity(e.type);
    if (a) setActivity((m) => ({ ...m, [agentId]: a }));
  });

  const agents: OfficeAgent[] = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.agents
      .filter((a: any) => a.enabled && a.runtime !== 'hermes')
      .map((a: any) => {
        const run = snapshot.activeRuns.find((r: any) => r.agentId === a.id);
        const act = activity[a.id];
        const exhausted = ['exhausted', 'rate_limited', 'budget_exceeded'].includes(a.quotaStatus);
        const state = a.health === 'offline' ? 'offline' : run ? 'working' : act === 'question' ? 'question' : exhausted ? 'paused' : 'idle';
        return { id: a.id, name: a.name, state, activity: run ? (act && act !== 'question' && act !== 'rest' ? act : 'thinking') : 'rest', taskKey: run?.taskKey ?? null, quota: a.quotaLabel } as OfficeAgent;
      });
  }, [snapshot, activity]);

  if (!snapshot) return <Loading what="snapshot" />;
  const sel = snapshot.agents.find((a: any) => a.id === selected);
  const selRun = snapshot.activeRuns.find((r: any) => r.agentId === selected);

  return (
    <div className="space-y-4">
      <PageHeader title="Virtual Office" subtitle="Tampilan 2D dari data live: meja = sedang bekerja (warna monitor = aktivitas), meja Need Response = menunggu manusia, papan quota = tertahan quota, lounge = idle. Klik avatar untuk detail." />
      <div className="grid gap-4 xl:grid-cols-[1fr_300px]">
        <OfficeCanvas agents={agents} onSelect={setSelected} reducedMotion={reduced} />
        <div className="space-y-3">
          <Panel title="Legenda monitor">
            <ul className="space-y-1 text-xs">
              {[
                ['#e3a33a', 'mengetik / mengubah file'],
                ['#7fb3dc', 'menjalankan perintah'],
                ['#4cc27c', 'membaca kode'],
                ['#9097a1', 'berpikir (isi tidak ditampilkan)'],
                ['#3a4048', 'tidak ada sesi'],
              ].map(([c, l]) => (
                <li key={l} className="flex items-center gap-2">
                  <span className="inline-block h-3 w-5 rounded-sm" style={{ background: c }} />
                  {l}
                </li>
              ))}
            </ul>
          </Panel>
          <Panel title={sel ? sel.name : 'Detail agent'}>
            {!sel ? (
              <p className="text-xs text-muted">Klik avatar di kantor.</p>
            ) : (
              <KV
                items={[
                  ['Runtime', sel.runtime],
                  ['Health', <Badge key="h">{sel.health}</Badge>],
                  ['Quota', <QuotaBadge key="q" status={sel.quotaStatus} title={sel.quotaReason ?? undefined} />],
                  ['Slot', `${sel.activeRuns}/${sel.maxConcurrency}`],
                  ['Task', selRun ? <Link key="t" className="underline" href={`/tasks/${selRun.taskId}`}>{selRun.taskKey} {selRun.title}</Link> : '-'],
                  ['Role', selRun ? roleLabel(selRun.role) : '-'],
                  ['Fase', selRun?.phase ?? '-'],
                ]}
              />
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
