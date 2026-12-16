'use client';
import { useState } from 'react';
import { api, del, patch, post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { isAdmin, useMe } from '@/lib/me';
import { ago } from '@/lib/format';
import { Badge, Button, ErrorBox, Input, KV, Loading, PageHeader, Panel, Stat, StatGrid, Toggle, tableCls, useAction, type Tone } from '@/components/ui';
import { useRealtime } from '@/lib/realtime';

import { HealthBadge, QUOTA_BLOCKED } from '@/components/status';
import { RoleRouting } from '@/components/role-routing';
import { AgentCliPanel } from '@/components/agent-cli';

type Available = { models: Array<{ modelId: string; label: string; registered: boolean }>; source: 'cli' | 'catalog' | 'none'; from: string | null; error: string | null };

function verifyBadge(m: any) {
  if (m.verified) return <Badge tone="ok" title={m.verifyNote ?? ''}>terverifikasi</Badge>;
  if (m.verifiedAt) return <Badge tone="bad" title={m.verifyNote ?? ''}>gagal verifikasi</Badge>;
  return <Badge>belum diverifikasi</Badge>;
}

/** Saved models, plus what the runtime offers. A model is saved only when a real call on it succeeds. */
function ModelSection({ a, admin, onChange }: { a: any; admin: boolean; onChange: () => void }) {
  const act = useAction();
  const [pending, setPending] = useState<string | null>(null);
  const [modelId, setModelId] = useState('');
  const [open, setOpen] = useState(false);
  const [avail, setAvail] = useState<Available | null>(null);
  const [loadingAvail, setLoadingAvail] = useState(false);
  const editable = admin && a.runtime !== 'hermes';
  const canVerify = admin && a.runtime !== 'simulator' && a.runtime !== 'hermes';

  const loadAvail = async (refresh = false) => {
    setLoadingAvail(true);
    const r = await act.run(() => api<Available>(`/agents/${a.id}/models/available${refresh ? '?refresh=1' : ''}`));
    if (r) setAvail(r);
    setLoadingAvail(false);
  };
  const busyWith = async (id: string, fn: () => Promise<unknown>) => {
    setPending(id);
    const r = await act.run(fn);
    setPending(null);
    return r;
  };
  const add = async (id: string) => {
    if (!(await busyWith(id, () => post(`/agents/${a.id}/models`, { modelId: id })))) return;
    if (id === modelId.trim()) setModelId('');
    if (avail) setAvail({ ...avail, models: avail.models.map((m) => (m.modelId === id ? { ...m, registered: true } : m)) });
    onChange();
  };
  const remove = async (m: any) => {
    if (!confirm(`Hapus model ${m.modelId} dari ${a.name}?`)) return;
    if (!(await busyWith(m.modelId, () => del(`/agents/${a.id}/models/${encodeURIComponent(m.modelId)}`)))) return;
    if (avail) setAvail({ ...avail, models: avail.models.map((x) => (x.modelId === m.modelId ? { ...x, registered: false } : x)) });
    onChange();
  };
  const unregistered = (avail?.models ?? []).filter((m) => !m.registered);

  return (
    <div>
      <h4 className="mb-1 text-xs font-semibold text-muted">Model</h4>
      {a.models.length === 0 ? (
        <p className="text-xs text-muted">Belum ada model.</p>
      ) : (
        <table className={tableCls}>
          <tbody>
            {a.models.map((m: any) => (
              <tr key={m.id}>
                <td>
                  {m.label}
                  <div className="font-mono text-[11px] text-muted">{m.modelId}</div>
                  {!m.verified && m.verifyNote && <div className="text-[11px] text-bad">{m.verifyNote}</div>}
                </td>
                <td>{pending === m.modelId ? <Badge tone="info">memproses…</Badge> : verifyBadge(m)}</td>
                <td className="whitespace-nowrap text-right">
                  {canVerify && (
                    <Button size="sm" variant="ghost" disabled={!!pending} onClick={async () => (await busyWith(m.modelId, () => post(`/agents/${a.id}/models/${encodeURIComponent(m.modelId)}/verify`))) && onChange()} title="Menjalankan probe kecil ke model (memakai sedikit quota)">
                      Verifikasi
                    </Button>
                  )}
                  {editable && (
                    <Button size="sm" variant="ghost" disabled={!!pending} onClick={() => remove(m)} title="Hapus model dari agent ini">
                      Hapus
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editable && !open && (
        <Button size="sm" className="mt-2" onClick={() => (setOpen(true), !avail && loadAvail())} aria-expanded={false}>
          + Tambah model
        </Button>
      )}
      {editable && open && (
        <div className="mt-2 space-y-2 rounded-sm border border-line bg-panel-2 p-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold">Tambah model</span>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)} aria-expanded={true} disabled={!!pending}>
              Tutup
            </Button>
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted">
            {loadingAvail ? <span>Mengambil daftar model…</span> : avail?.error ? <span className="text-warn">{avail.error}</span> : <span>{avail?.from ? `Sumber: ${avail.from}` : ''}</span>}
            {!loadingAvail && avail && avail.source !== 'catalog' && (
              <button type="button" className="underline hover:text-text" onClick={() => loadAvail(true)}>
                Muat ulang
              </button>
            )}
          </div>
          {avail?.from && avail.error === null && unregistered.length === 0 && !loadingAvail && <p className="text-xs text-muted">Semua model yang tersedia sudah terdaftar.</p>}
          {unregistered.length > 0 && (
            <ul className="max-h-64 space-y-0.5 overflow-y-auto">
              {unregistered.map((m) => (
                <li key={m.modelId} className="flex items-center justify-between gap-2 text-xs">
                  <span className="min-w-0">
                    {m.label}
                    {m.label !== m.modelId && <span className="ml-1.5 font-mono text-[11px] text-muted">{m.modelId}</span>}
                  </span>
                  <Button size="sm" disabled={!!pending} busy={pending === m.modelId} onClick={() => add(m.modelId)}>
                    {pending === m.modelId ? 'Memverifikasi…' : 'Tambah'}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              add(modelId.trim());
            }}
          >
            <Input value={modelId} onChange={(e) => setModelId(e.target.value)} placeholder="id model lain" className="h-7 text-xs" aria-label="Id model lain" />
            <Button size="sm" type="submit" disabled={!modelId.trim() || !!pending} busy={!!pending && pending === modelId.trim()}>
              Verifikasi & tambah
            </Button>
          </form>
          <p className="text-[11px] text-muted">Model hanya disimpan kalau verifikasi berhasil: satu panggilan kecil ke model, memakai sedikit quota, bisa sampai 2 menit.</p>
        </div>
      )}
      <ErrorBox error={act.error} />
    </div>
  );
}

function AgentPanel({ a, pools, admin, onChange }: { a: any; pools: any[]; admin: boolean; onChange: () => void }) {
  const act = useAction();
  const caps = a.capabilities ?? {};
  const ro = !admin;
  return (
    <Panel
      title={
        <span className="flex flex-wrap items-center gap-2">
          {a.name} <span className="text-xs font-normal text-muted">{a.runtime}{a.version ? ` · ${a.version}` : ''}</span> <HealthBadge health={a.health} />
          {caps.validated === false && <Badge tone="warn">adapter belum tervalidasi</Badge>}
          {a.runtime === 'simulator' && <Badge>simulator (bukan provider nyata)</Badge>}
        </span>
      }
      actions={<Toggle checked={a.enabled} disabled={ro || caps.validated === false} onChange={async (v) => (await act.run(() => patch(`/agents/${a.id}`, { enabled: v }))) && onChange()} label="aktif" />}
    >
      {a.unsupportedReason && <p className="mb-2 text-xs text-warn">{a.unsupportedReason}</p>}
      <div className="grid gap-4 lg:grid-cols-2">
        <KV
          items={[
            ['Slot paralel', ro ? String(a.maxConcurrency) : <Input key="c" type="number" min={1} max={10} defaultValue={a.maxConcurrency} className="h-7 w-20" onBlur={async (e) => Number(e.target.value) !== a.maxConcurrency && (await act.run(() => patch(`/agents/${a.id}`, { maxConcurrency: Number(e.target.value) }))) && onChange()} />],
            ['Quota pool', pools.find((p) => p.id === a.quotaPoolId)?.name ?? a.quotaPoolId ?? '-'],
            ['Run aktif', String(a.activeRuns)],
            ['Resume', caps.resume ?? '-'],
            ['Skill', caps.skillFormat ?? '-'],
            ['MCP', (caps.mcpTransports ?? []).join(', ') || '-'],
            ['Quota visibility', caps.quotaVisibility ?? '-'],
            ['Structured output', caps.structuredOutput ? 'ya' : 'tidak'],
            ['Dicek', ago(a.healthCheckedAt)],
          ]}
        />
        <ModelSection a={a} admin={admin} onChange={onChange} />
      </div>
      {(caps.notes ?? []).length > 0 && <p className="mt-2 text-xs text-muted">{caps.notes.join(' ')}</p>}
      <ErrorBox error={act.error} />
    </Panel>
  );
}

const HERMES_HEALTH: Record<string, [Tone, string]> = {
  ok: ['ok', 'sehat'],
  degraded: ['warn', 'terganggu'],
  offline: ['bad', 'endpoint tidak terjangkau'],
  not_installed: ['neutral', 'tidak terpasang'],
};

function HermesBadge({ health }: { health: string }) {
  const [tone, label] = HERMES_HEALTH[health] ?? ['neutral', health];
  return <Badge tone={tone}>{label}</Badge>;
}

export default function AgentsPage() {
  const me = useMe();
  const admin = isAdmin(me);
  const { data, error, loading, reload } = useApi<any>('/agents', { live: (e) => e.type === 'registry.changed' || e.type.startsWith('quota.status'), debounceMs: 1500 });
  const { data: pools } = useApi<any[]>('/quota-pools');
  const { data: hermes } = useApi<any>('/hermes/status');
  const act = useAction();
  const { snapshot } = useRealtime();
  const live = (snapshot?.agents ?? []).filter((a: any) => a.enabled && a.runtime !== 'hermes');
  if (loading && !data) return <Loading what="agent" />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const active = data.agents.filter((a: any) => a.runtime !== 'hermes' && (a.capabilities?.validated !== false || a.enabled));
  const unvalidated = data.agents.filter((a: any) => a.runtime !== 'hermes' && a.capabilities?.validated === false && !a.enabled);
  const hermesAgent = data.agents.find((a: any) => a.runtime === 'hermes');
  const orchEntries = ((data.roleConfigs ?? []).find((c: any) => c.scopeKey === 'global' && c.role === 'orchestrator')?.fallback ?? []) as Array<{ agentId: string; modelId?: string | null }>;
  const orchLabel = (e: { agentId: string; modelId?: string | null }) => {
    const a = data.agents.find((x: any) => x.id === e.agentId);
    return `${a?.name ?? e.agentId}${e.modelId ? ` · ${e.modelId}` : ''}${a && !a.enabled ? ' (nonaktif)' : ''}`;
  };
  const triageSummary = orchEntries.length ? orchEntries.map(orchLabel).join(' → ') + ' → Heuristik bawaan Takt' : 'Heuristik bawaan Takt (deterministik, tanpa LLM)';
  return (
    <div className="space-y-3.5">
      <PageHeader
        title="Agents & Models"
        subtitle="Runtime coding agent, model, kapabilitas adapter, dan routing role. Orkestrasi dijalankan mesin deterministik Takt; triage dapat memakai heuristik bawaan, coding agent, atau Hermes opsional."
        actions={admin && <Button busy={act.busy} onClick={async () => (await act.run(() => post('/agents/discover'))) && reload()}>Deteksi ulang runtime</Button>}
      />
      <ErrorBox error={act.error} />
      <StatGrid>
        <Stat label="Runtime adapter" value={active.length} sub="Coding agent terkonfigurasi" icon="bot" />
        <Stat label="Eligible" value={live.filter((a: any) => a.health !== 'offline' && !QUOTA_BLOCKED.includes(a.quotaStatus) && a.activeRuns < a.maxConcurrency).length} sub="Sehat, quota tersedia, ada slot" icon="check" color="var(--ok)" />
        <Stat label="Assignment diblokir" value={live.filter((a: any) => QUOTA_BLOCKED.includes(a.quotaStatus)).length} sub="Quota habis / rate limit" icon="shield" color="var(--warn)" />
        <Stat label="Run aktif" value={live.reduce((n: number, a: any) => n + a.activeRuns, 0)} sub={`dari ${live.reduce((n: number, a: any) => n + a.maxConcurrency, 0)} slot paralel`} icon="pulse" />
      </StatGrid>
      <Panel title="Orchestrator & Triage">
        <KV
          items={[
            ['Orkestrasi alur', <Badge key="e" tone="ok">Mesin deterministik Takt</Badge>],
            ['Rantai triage', triageSummary],
            ['Pengaturan', 'Atur kandidat triage di panel Routing role global (baris Orchestrator). Kosongkan untuk memakai heuristik bawaan tanpa LLM.'],
          ]}
        />
      </Panel>
      {active.map((a: any) => (
        <AgentPanel key={a.id} a={a} pools={pools ?? []} admin={admin} onChange={reload} />
      ))}
      <AgentCliPanel admin={admin} onChange={reload} />
      {unvalidated.length > 0 && (
        <Panel title="Runtime belum didukung">
          <ul className="space-y-1 text-[13px]">
            {unvalidated.map((a: any) => (
              <li key={a.id} className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{a.name}</span>
                <HealthBadge health={a.health} />
                <span className="text-xs text-muted">{a.version ?? 'tidak terpasang'} — task tidak akan di-assign sampai adapter divalidasi.</span>
              </li>
            ))}
          </ul>
        </Panel>
      )}
      <Panel title="Routing role global">
        <p className="mb-1 text-xs text-muted">Urutan fallback dipakai scheduler: agent pertama yang eligible (health, quota, slot, capability) mendapat lease. Untuk Orchestrator (triage), daftar kosong berarti memakai heuristik bawaan Takt.</p>
        <RoleRouting configs={data.roleConfigs} agents={data.agents} editable={admin} onSaved={reload} />
      </Panel>
      {hermesAgent && (
        <Panel
          title={
            <span className="flex flex-wrap items-center gap-2">
              Integrasi opsional: Hermes CLI <Badge>opsional</Badge>
              {hermes && <HermesBadge health={hermes.health} />}
            </span>
          }
          actions={
            <Toggle
              checked={hermesAgent.enabled}
              disabled={!admin}
              onChange={async (v) => (await act.run(() => patch(`/agents/${hermesAgent.id}`, { enabled: v }))) && reload()}
              label="aktif"
            />
          }
        >
          <p className="mb-2 text-xs text-muted">Hermes tidak wajib untuk menjalankan Takt. Aktifkan integrasi ini bila ingin memilih Hermes CLI sebagai kandidat triage pada routing role Orchestrator.</p>
          <KV
            items={[
              ['Status CLI', hermes ? <HermesBadge key="s" health={hermes.health} /> : '…'],
              ['Versi', hermes?.version ?? '-'],
              ['Model', hermes?.model ? `${hermes.model}${hermes.provider ? ` (provider ${hermes.provider})` : ''}` : '-'],
              ['Endpoint', hermes?.endpoint ?? '-'],
              ['Pemeriksaan', hermes?.detail ?? '-'],
            ]}
          />
        </Panel>
      )}
    </div>
  );
}
