'use client';
import { Fragment, Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { dt } from '@/lib/format';
import { Badge, Button, Empty, ErrorBox, Input, Loading, Mono, PageHeader, Select, tableCls } from '@/components/ui';

function AuditInner() {
  const sp = useSearchParams();
  const [projectId, setProjectId] = useState(sp.get('projectId') ?? '');
  const [action, setAction] = useState('');
  const [actorType, setActorType] = useState('');
  const [more, setMore] = useState<any[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const qs = new URLSearchParams({ ...(projectId && { projectId }), ...(action && { action }), ...(actorType && { actorType }), limit: '150' }).toString();
  const { data: projects } = useApi<any[]>('/projects');
  const { data, error, loading, reload } = useApi<any[]>(`/audit?${qs}`);
  const rows = [...(data ?? []), ...more];
  const proj = (id: string | null) => (projects ?? []).find((p) => p.id === id)?.key ?? '';
  return (
    <div className="space-y-4">
      <PageHeader title="Audit log" subtitle="Append-only: aksi manusia, keputusan orchestrator, sesi agent, akses credential (tanpa nilai), query data, approval, perubahan registry dan quota." />
      <div className="flex flex-wrap gap-2">
        <Select value={projectId} onChange={(e) => (setProjectId(e.target.value), setMore([]))} className="w-44" aria-label="Project">
          <option value="">Semua project</option>
          {(projects ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.key}
            </option>
          ))}
        </Select>
        <Select value={actorType} onChange={(e) => (setActorType(e.target.value), setMore([]))} className="w-36" aria-label="Aktor">
          <option value="">Semua aktor</option>
          {['user', 'system', 'orchestrator', 'agent', 'webhook', 'hermes'].map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </Select>
        <Input value={action} onChange={(e) => (setAction(e.target.value), setMore([]))} placeholder="Filter aksi, mis. credential" className="max-w-xs" aria-label="Filter aksi" />
      </div>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? (
        <Loading what="audit log" />
      ) : rows.length === 0 ? (
        <Empty title="Tidak ada entri">Tidak ada entri audit yang cocok dengan filter ini.</Empty>
      ) : (
        <div className="overflow-x-auto rounded-md border border-line bg-panel">
          <table className={tableCls}>
            <thead>
              <tr>
                <th>Waktu</th>
                <th>Aktor</th>
                <th>Aksi</th>
                <th>Target</th>
                <th>Project</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Fragment key={r.id}>
                  <tr className="cursor-pointer hover:bg-panel-2" onClick={() => setOpen(open === r.id ? null : r.id)}>
                    <td className="whitespace-nowrap text-xs text-muted">{dt(r.at)}</td>
                    <td>
                      <Badge>{r.actorType}</Badge> <span className="font-mono text-[11px] text-muted">{r.actorId?.slice(0, 12)}</span>
                    </td>
                    <td className="font-mono text-xs">{r.action}</td>
                    <td className="text-xs text-muted">
                      {r.targetType} {r.targetId?.slice(0, 8)}
                    </td>
                    <td className="text-xs">{proj(r.projectId)}</td>
                  </tr>
                  {open === r.id && (
                    <tr>
                      <td colSpan={5}>
                        <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-sm bg-panel-2 p-2 font-mono text-[11px]">{JSON.stringify(r.details, null, 2)}</pre>
                        <Mono>{r.id}</Mono>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows.length >= 150 && (
        <Button onClick={async () => setMore([...more, ...(await api<any[]>(`/audit?${qs}&before=${encodeURIComponent(rows[rows.length - 1].at)}`))])}>Muat lebih lama</Button>
      )}
    </div>
  );
}

export default function AuditPage() {
  return (
    <Suspense>
      <AuditInner />
    </Suspense>
  );
}
