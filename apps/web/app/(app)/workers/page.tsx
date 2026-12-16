'use client';
import { useApi } from '@/lib/hooks';
import { ago, dt } from '@/lib/format';
import { Badge, Empty, ErrorBox, KV, Loading, Mono, PageHeader, Panel, tableCls } from '@/components/ui';

export default function WorkersPage() {
  const { data, error, loading, reload } = useApi<any[]>('/workers', { live: (e) => e.type.startsWith('worker.') || e.type === 'run.leased' || e.type.startsWith('agent.completed') || e.type === 'agent.failed', debounceMs: 2000 });
  if (loading && !data) return <Loading what="worker" />;
  return (
    <div className="space-y-4">
      <PageHeader title="Workers" subtitle="Proses yang menjalankan sesi agent. Lease kedaluwarsa (tanpa heartbeat) di-fence dan job dikirim ulang." />
      <ErrorBox error={error} onRetry={reload} />
      {(data ?? []).length === 0 && <Empty title="Belum ada worker">Jalankan proses worker (pm2: takt-worker). Worker mendaftar otomatis saat start.</Empty>}
      {(data ?? []).map((w) => (
        <Panel
          key={w.id}
          title={
            <span className="flex items-center gap-2">
              {w.name} <Badge tone={w.stale || w.status !== 'online' ? 'bad' : 'ok'}>{w.stale ? 'stale' : w.status}</Badge>
            </span>
          }
          actions={<span className="text-xs text-muted">heartbeat {ago(w.lastHeartbeatAt)}</span>}
        >
          <KV
            items={[
              ['ID', <Mono key="i">{w.id}</Mono>],
              ['Slot', `${w.activeRuns}/${w.slots}`],
              ['Runtime', (w.capabilities?.runtimes ?? []).join(', ') || '-'],
              ['Host', `${w.capabilities?.os ?? w.host} · ${w.capabilities?.cpus ?? '?'} CPU · ${w.capabilities?.memGb ?? '?'} GB`],
              ['Mulai', dt(w.startedAt)],
            ]}
          />
          {w.leases.length > 0 && (
            <table className={`${tableCls} mt-3`}>
              <thead>
                <tr>
                  <th>Lease</th>
                  <th>Mode</th>
                  <th>Agent</th>
                  <th>Fencing token</th>
                  <th>Kedaluwarsa</th>
                </tr>
              </thead>
              <tbody>
                {w.leases.map((l: any) => (
                  <tr key={l.id}>
                    <td className="font-mono text-xs">{l.id.slice(0, 8)}</td>
                    <td>{l.mode}</td>
                    <td>{l.agentId ?? 'system'}</td>
                    <td className="font-mono text-xs">{l.fencingToken}</td>
                    <td className="text-muted">{ago(l.expiresAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      ))}
    </div>
  );
}
