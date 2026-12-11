'use client';
import { useState } from 'react';
import { patch, post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { isAdmin, useMe } from '@/lib/me';
import { ago } from '@/lib/format';
import { Badge, Button, ErrorBox, Input, KV, Loading, PageHeader, Panel, Toggle, tableCls, useAction } from '@/components/ui';
import { HealthBadge } from '@/components/status';
import { RoleRouting } from '@/components/role-routing';

function AgentPanel({ a, pools, admin, onChange }: { a: any; pools: any[]; admin: boolean; onChange: () => void }) {
  const act = useAction();
  const [modelId, setModelId] = useState('');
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
                    </td>
                    <td>{m.verified ? <Badge tone="ok" title={m.verifyNote ?? ''}>terverifikasi</Badge> : <Badge>belum diverifikasi</Badge>}</td>
                    <td className="text-right">
                      {admin && a.runtime !== 'simulator' && a.runtime !== 'hermes' && (
                        <Button size="sm" variant="ghost" busy={act.busy} onClick={async () => (await act.run(() => post(`/agents/${a.id}/models/${encodeURIComponent(m.modelId)}/verify`))) && onChange()} title="Menjalankan probe kecil ke model (memakai sedikit quota)">
                          Verifikasi
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {admin && a.runtime !== 'hermes' && (
            <form
              className="mt-2 flex gap-2"
              onSubmit={async (e) => {
                e.preventDefault();
                if (await act.run(() => post(`/agents/${a.id}/models`, { modelId }))) {
                  setModelId('');
                  onChange();
                }
              }}
            >
              <Input value={modelId} onChange={(e) => setModelId(e.target.value)} placeholder="model id" className="h-7 text-xs" aria-label="Model id baru" />
              <Button size="sm" type="submit" disabled={!modelId.trim()}>
                Tambah model
              </Button>
            </form>
          )}
        </div>
      </div>
      {(caps.notes ?? []).length > 0 && <p className="mt-2 text-xs text-muted">{caps.notes.join(' ')}</p>}
      <ErrorBox error={act.error} />
    </Panel>
  );
}

export default function AgentsPage() {
  const me = useMe();
  const admin = isAdmin(me);
  const { data, error, loading, reload } = useApi<any>('/agents', { live: (e) => e.type === 'registry.changed' || e.type.startsWith('quota.status'), debounceMs: 1500 });
  const { data: pools } = useApi<any[]>('/quota-pools');
  const { data: hermes } = useApi<any>('/hermes/status');
  const act = useAction();
  if (loading && !data) return <Loading what="agent" />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const active = data.agents.filter((a: any) => a.runtime !== 'hermes' && (a.capabilities?.validated !== false || a.enabled));
  const unvalidated = data.agents.filter((a: any) => a.runtime !== 'hermes' && a.capabilities?.validated === false && !a.enabled);
  return (
    <div className="space-y-4">
      <PageHeader
        title="Agents & Models"
        subtitle="Runtime coding agent, model, kapabilitas adapter, dan routing role. Hermes adalah orchestrator (triage & keputusan), bukan worker."
        actions={admin && <Button busy={act.busy} onClick={async () => (await act.run(() => post('/agents/discover'))) && reload()}>Deteksi ulang runtime</Button>}
      />
      <ErrorBox error={act.error} />
      <Panel title="Hermes (orchestrator)">
        <KV items={[['Status', hermes ? (hermes.installed ? <Badge key="s" tone="ok">terpasang</Badge> : <Badge key="s" tone="bad">tidak ditemukan</Badge>) : '…'], ['Versi', hermes?.version ?? '-'], ['Peran', 'Triage tipe/prioritas/kompleksitas, keputusan routing; fallback heuristik deterministik bila Hermes gagal.']]} />
      </Panel>
      {active.map((a: any) => (
        <AgentPanel key={a.id} a={a} pools={pools ?? []} admin={admin} onChange={reload} />
      ))}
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
        <p className="mb-1 text-xs text-muted">Urutan fallback dipakai scheduler: agent pertama yang eligible (health, quota, slot, capability) mendapat lease. Project bisa override.</p>
        <RoleRouting configs={data.roleConfigs} agents={data.agents} editable={admin} onSaved={reload} />
      </Panel>
    </div>
  );
}
