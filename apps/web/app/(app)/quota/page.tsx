'use client';
import { useMemo, useState } from 'react';
import { patch, post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { isAdmin, useMe } from '@/lib/me';
import { ago, dt, num, usd } from '@/lib/format';
import { Badge, Button, ErrorBox, Field, Input, KV, Loading, PageHeader, Panel, ProgressBar, Select, Stat, StatGrid, Toggle, tableCls, useAction } from '@/components/ui';

import { QuotaBadge, QUOTA_BLOCKED } from '@/components/status';

function PoolCard({ p, admin, onChange }: { p: any; admin: boolean; onChange: () => void }) {
  const [edit, setEdit] = useState(false);
  const [pol, setPol] = useState(p.policy);
  const act = useAction();
  const save = async () => {
    if (pol.paidOverage && !p.policy.paidOverage && !confirm('Aktifkan paid overage? Ini bisa menimbulkan biaya di luar langganan. Keputusan dicatat di audit log.')) return;
    if (await act.run(() => patch(`/quota-pools/${p.id}`, { policy: pol }))) {
      setEdit(false);
      onChange();
    }
  };
  return (
    <Panel
      title={
        <span className="flex flex-wrap items-center gap-2">
          {p.name} <QuotaBadge status={p.state.status} />
        </span>
      }
      actions={
        admin && (
          <>
            <Toggle checked={p.enabled} onChange={async (v) => (await act.run(() => patch(`/quota-pools/${p.id}`, { enabled: v }))) && onChange()} label="aktif" />
            <Button size="sm" variant="ghost" onClick={() => setEdit(!edit)}>
              {edit ? 'Tutup' : 'Policy'}
            </Button>
          </>
        )
      }
    >
      <p className="mb-2 text-[13px]">{p.state.reason}</p>
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-2">
          {p.buckets.length === 0 && <p className="text-xs text-muted">Belum ada observasi. Status “Unknown” ditampilkan apa adanya, tidak diisi angka karangan.</p>}
          {p.buckets.map((b: any) => {
            const resetPassed = b.resetAt && new Date(b.resetAt).getTime() < Date.now();
            return (
              <div key={b.id}>
                <div className="flex justify-between text-xs">
                  <span>{b.label}</span>
                  <span className="text-muted">
                    {b.usedPct != null ? `${Math.round(b.usedPct)}%` : 'tidak dilaporkan'} · reset {b.resetAt ? (resetPassed ? `lewat (${ago(b.resetAt)}), menunggu verifikasi` : dt(b.resetAt)) : '-'}
                  </span>
                </div>
                {b.usedPct != null && <ProgressBar value={b.usedPct} max={100} tone={b.usedPct >= p.policy.stopPct ? 'bad' : b.usedPct >= p.policy.warnPct ? 'warn' : 'ok'} />}
                <div className="text-[11px] text-muted">
                  sumber {b.source} · keyakinan {b.confidence} · diamati {ago(b.observedAt)}
                </div>
              </div>
            );
          })}
          {p.state.reservedPct > 0 && <p className="text-xs text-muted">Reservasi run aktif: ~{p.state.reservedPct}% (estimasi, bukan jaminan provider).</p>}
          {p.policy.collector === 'claude_stream' && !p.policy.probeAllowed && (
            <p className="text-xs text-muted">Angka Claude hanya diperbarui saat ada run Claude Code. Aktifkan probe di Policy untuk pembaruan berkala.</p>
          )}
        </div>
        <KV
          items={[
            ['Akun', `${p.account.name} (${p.account.provider}, ${p.account.authKind}${p.account.planType ? `, ${p.account.planType}` : ''})`],
            ['Status akun', p.account.status],
            ['Agent di pool', p.agents.map((a: any) => a.name).join(', ') || '-'],
            ['Peringatan / stop', `${p.policy.warnPct}% / ${p.policy.stopPct}%`],
            ['Unknown policy', p.policy.unknownPolicy === 'strict' ? 'strict (tidak assign otomatis)' : 'lenient (boleh assign)'],
            ['Collector', collectorLabel(p.policy)],
            ...(p.policy.collector === 'claude_stream' ? [['Probe quota', p.policy.probeAllowed ? `aktif, paling sering tiap ${p.policy.probeIntervalMin} menit` : 'nonaktif'] as [string, string]] : []),
            ['Paid overage', p.policy.paidOverage ? <Badge key="o" tone="warn">aktif</Badge> : 'nonaktif'],
            ['Hari ini', `${p.usageToday.runs} run · ${num(p.usageToday.inputTokens)} in / ${num(p.usageToday.outputTokens)} out token · ${usd(p.usageToday.costUsd)}`],
          ]}
        />
      </div>
      {edit && (
        <div className="mt-3 grid gap-3 border-t border-line pt-3 sm:grid-cols-3">
          <Field label="Peringatan (%)">
            <Input type="number" min={1} max={100} value={pol.warnPct} onChange={(e) => setPol({ ...pol, warnPct: Number(e.target.value) })} />
          </Field>
          <Field label="Stop (%)">
            <Input type="number" min={1} max={100} value={pol.stopPct} onChange={(e) => setPol({ ...pol, stopPct: Number(e.target.value) })} />
          </Field>
          <Field label="Data usang setelah (menit)">
            <Input type="number" min={1} value={pol.staleAfterMin} onChange={(e) => setPol({ ...pol, staleAfterMin: Number(e.target.value) })} />
          </Field>
          <Field label="Saat usage unknown">
            <Select value={pol.unknownPolicy} onChange={(e) => setPol({ ...pol, unknownPolicy: e.target.value })}>
              <option value="strict">strict — jangan assign</option>
              <option value="lenient">lenient — boleh assign</option>
            </Select>
          </Field>
          <Field label="Budget harian (USD)">
            <Input type="number" min={0} value={pol.dailyBudgetUsd ?? ''} onChange={(e) => setPol({ ...pol, dailyBudgetUsd: e.target.value === '' ? null : Number(e.target.value) })} />
          </Field>
          <Field label="Budget bulanan (USD)">
            <Input type="number" min={0} value={pol.monthlyBudgetUsd ?? ''} onChange={(e) => setPol({ ...pol, monthlyBudgetUsd: e.target.value === '' ? null : Number(e.target.value) })} />
          </Field>
          {p.policy.collector === 'claude_stream' && (
            <>
              <Toggle checked={!!pol.probeAllowed} onChange={(v) => setPol({ ...pol, probeAllowed: v })} label="Probe quota: panggilan Haiku kecil saat data basi (memakai sedikit quota)" />
              <Field label="Jeda probe (menit, min. 15)">
                <Input type="number" min={15} value={pol.probeIntervalMin ?? 60} onChange={(e) => setPol({ ...pol, probeIntervalMin: Number(e.target.value) })} />
              </Field>
            </>
          )}
          <Toggle checked={!!pol.paidOverage} onChange={(v) => setPol({ ...pol, paidOverage: v })} label="Izinkan paid overage (butuh konfirmasi)" />
          <div className="flex items-end gap-2 sm:col-span-2">
            <Button variant="primary" busy={act.busy} onClick={save}>
              Simpan policy
            </Button>
            <Button variant="ghost" onClick={async () => (await act.run(() => post(`/quota-pools/${p.id}/reset-observation`))) && onChange()} title="Hapus observasi lama; status jadi Unknown sampai ada data baru">
              Reset observasi
            </Button>
          </div>
        </div>
      )}
      <ErrorBox error={act.error} />
    </Panel>
  );
}

/** What feeds a pool's numbers, in words. */
function collectorLabel(policy: { collector?: string; agyGroup?: string | null }) {
  switch (policy.collector) {
    case 'claude_stream':
      return 'Claude Code (stream run + auth status)';
    case 'codex_app_server':
      return 'Codex app-server';
    case 'agy_usage':
      return `agy usage (${policy.agyGroup === 'claude_gpt' ? 'Claude/GPT' : 'Gemini'})`;
    default:
      return 'tidak ada telemetry; status dari error quota saat run';
  }
}

export default function QuotaPage() {
  const me = useMe();
  const { data, error, loading, reload } = useApi<any[]>('/quota-pools', { live: (e) => e.type.startsWith('quota.') || e.type === 'agent.completed', debounceMs: 2000 });
  const { data: usage } = useApi<any[]>('/quota-pools/usage', { live: (e) => e.type === 'agent.completed', debounceMs: 5000 });
  const byDay = useMemo(() => {
    const m = new Map<string, { runs: number; input: number; output: number; cost: number }>();
    for (const r of usage ?? []) {
      const d = new Date(r.day).toISOString().slice(0, 10);
      const cur = m.get(d) ?? { runs: 0, input: 0, output: 0, cost: 0 };
      cur.runs += r.runs;
      cur.input += r.inputTokens;
      cur.output += r.outputTokens;
      cur.cost += r.costUsd ?? 0;
      m.set(d, cur);
    }
    return [...m.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [usage]);
  if (loading && !data) return <Loading what="quota" />;
  return (
    <div className="space-y-3.5">
      <PageHeader title="Usage & Quota" subtitle="Provider → akun → pool → bucket limit. Satu akun bisa dipakai beberapa runtime, jadi pool habis memblok semua agent di pool itu. Data dari telemetry resmi; tanpa scraping." />
      <ErrorBox error={error} onRetry={reload} />
      {data && (
        <StatGrid>
          <Stat label="Quota pool" value={data.length} sub="Akun × runtime yang berbagi limit" icon="gauge" />
          <Stat label="Tersedia" value={data.filter((p) => ['available', 'busy', 'near_limit'].includes(p.state.status)).length} sub="Boleh menerima assignment" icon="check" color="var(--ok)" />
          <Stat label="Assignment diblokir" value={data.filter((p) => QUOTA_BLOCKED.includes(p.state.status)).length} sub="Habis, rate limit, budget, atau perlu login" icon="shield" color="var(--warn)" />
          <Stat label="Usage tidak diketahui" value={data.filter((p) => ['unknown', 'stale'].includes(p.state.status)).length} sub="Belum ada / basi telemetry resmi" icon="clock" />
        </StatGrid>
      )}
      {(data ?? []).map((p) => (
        <PoolCard key={p.id} p={p} admin={isAdmin(me)} onChange={reload} />
      ))}
      <Panel title="Usage tercatat 14 hari terakhir">
        {byDay.length === 0 ? (
          <p className="text-[13px] text-muted">Belum ada usage tercatat.</p>
        ) : (
          <table className={tableCls}>
            <thead>
              <tr>
                <th>Hari</th>
                <th className="text-right">Run</th>
                <th className="text-right">Token input</th>
                <th className="text-right">Token output</th>
                <th className="text-right">Biaya tercatat</th>
              </tr>
            </thead>
            <tbody>
              {byDay.map(([d, v]) => (
                <tr key={d}>
                  <td>{d}</td>
                  <td className="text-right tabular-nums">{v.runs}</td>
                  <td className="text-right tabular-nums">{num(v.input)}</td>
                  <td className="text-right tabular-nums">{num(v.output)}</td>
                  <td className="text-right tabular-nums">{usd(v.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="mt-2 text-xs text-muted">Biaya untuk akun subscription adalah estimasi dari CLI (tidak ditagih per token).</p>
      </Panel>
    </div>
  );
}
