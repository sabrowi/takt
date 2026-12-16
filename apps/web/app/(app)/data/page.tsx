'use client';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { del, post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { Badge, Button, Empty, ErrorBox, Field, Input, Loading, Mono, PageHeader, Panel, Select, Textarea, Toggle, tableCls, useAction } from '@/components/ui';

function QueryBox({ ds }: { ds: any }) {
  const [sql, setSql] = useState('SELECT 1');
  const [res, setRes] = useState<any | null>(null);
  const act = useAction();
  return (
    <div className="mt-3 space-y-2">
      <Textarea rows={3} value={sql} onChange={(e) => setSql(e.target.value)} className="font-mono text-[12px]" aria-label="SQL" />
      <Button size="sm" busy={act.busy} onClick={async () => setRes((await act.run(() => post(`/data-sources/${ds.id}/query`, { sql }))) ?? null)}>
        Jalankan (read-only)
      </Button>
      <ErrorBox error={act.error} />
      {res && (
        <div className="overflow-x-auto">
          <p className="mb-1 text-xs text-muted">
            {res.rowCount ?? res.rows?.length} baris{res.truncated ? ' (dipotong sesuai row limit)' : ''}
            {res.redacted?.length ? ` · kolom diredaksi: ${res.redacted.join(', ')}` : ''}
          </p>
          <table className={tableCls}>
            <thead>
              <tr>
                {(res.columns ?? Object.keys(res.rows?.[0] ?? {})).map((c: string) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(res.rows ?? []).slice(0, 50).map((r: any, i: number) => (
                <tr key={i}>
                  {Object.values(r).map((v: any, j) => (
                    <td key={j} className="font-mono text-xs">
                      {String(v)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function DataInner() {
  const sp = useSearchParams();
  const { data: projects } = useApi<any[]>('/projects');
  const [projectId, setProjectId] = useState(sp.get('projectId') ?? '');
  useEffect(() => {
    if (!projectId && projects?.[0]) setProjectId(projects[0].id);
  }, [projects, projectId]);
  const { data, error, reload } = useApi<any[]>(projectId ? `/projects/${projectId}/data-sources` : null);
  const { data: creds } = useApi<any[]>('/credentials');
  const [f, setF] = useState({ name: '', kind: 'postgres', credentialRefId: '', host: '', port: '', database: '', user: '', schemas: 'public', rowLimit: '1000', redactColumns: '', sensitive: false, path: '' });
  const [open, setOpen] = useState(false);
  const [queryFor, setQueryFor] = useState<string | null>(null);
  const act = useAction();
  return (
    <div className="space-y-4">
      <PageHeader
        title="Data Sources"
        subtitle="Koneksi read-only untuk Data Analyst: hanya SELECT, row limit, timeout, redaksi kolom PII, semua query diaudit. Export data sensitif butuh approval."
        actions={
          <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="h-8 w-auto max-w-[260px] text-xs" aria-label="Project">
            {(projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.key} — {p.name}
              </option>
            ))}
          </Select>
        }
      />
      <ErrorBox error={error} onRetry={reload} />
      {!open && (
        <Button variant="primary" onClick={() => setOpen(true)}>
          Tambah data source
        </Button>
      )}
      {open && (
        <Panel title="Data source baru">
          <form
            className="grid gap-3 md:grid-cols-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const body = {
                name: f.name,
                kind: f.kind,
                credentialRefId: f.credentialRefId || null,
                config: f.kind === 'local_dir' ? { path: f.path } : { host: f.host || undefined, port: f.port ? Number(f.port) : undefined, database: f.database || undefined, user: f.user || undefined, schemas: f.schemas.split(',').map((s) => s.trim()).filter(Boolean), rowLimit: Number(f.rowLimit), redactColumns: f.redactColumns.split(',').map((s) => s.trim()).filter(Boolean), sensitive: f.sensitive },
              };
              if (await act.run(() => post(`/projects/${projectId}/data-sources`, body))) {
                setOpen(false);
                void reload();
              }
            }}
          >
            <Field label="Nama">
              <Input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="sales" />
            </Field>
            <Field label="Jenis">
              <Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
                <option value="postgres">PostgreSQL</option>
                <option value="mysql">MySQL</option>
                <option value="local_dir">Folder lokal</option>
              </Select>
            </Field>
            <Field label="Credential" hint="Password atau URL koneksi (db_url) sebagai referensi.">
              <Select value={f.credentialRefId} onChange={(e) => setF({ ...f, credentialRefId: e.target.value })}>
                <option value="">Tanpa credential</option>
                {(creds ?? [])
                  .filter((c) => ['db_password', 'db_url', 'generic'].includes(c.kind) && !c.revokedAt && (c.scope === 'global' || c.projectId === projectId))
                  .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.kind})
                  </option>
                ))}
              </Select>
            </Field>
            {f.kind === 'local_dir' ? (
              <Field label="Path" className="md:col-span-3">
                <Input required value={f.path} onChange={(e) => setF({ ...f, path: e.target.value })} />
              </Field>
            ) : (
              <>
                <Field label="Host">
                  <Input value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} placeholder="kosong bila credential berisi URL" />
                </Field>
                <Field label="Port">
                  <Input value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} />
                </Field>
                <Field label="Database">
                  <Input value={f.database} onChange={(e) => setF({ ...f, database: e.target.value })} />
                </Field>
                <Field label="User">
                  <Input value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} />
                </Field>
                <Field label="Schema (koma)">
                  <Input value={f.schemas} onChange={(e) => setF({ ...f, schemas: e.target.value })} />
                </Field>
                <Field label="Row limit">
                  <Input type="number" value={f.rowLimit} onChange={(e) => setF({ ...f, rowLimit: e.target.value })} />
                </Field>
                <Field label="Kolom yang diredaksi (koma)" className="md:col-span-2">
                  <Input value={f.redactColumns} onChange={(e) => setF({ ...f, redactColumns: e.target.value })} placeholder="email, phone" />
                </Field>
                <Toggle checked={f.sensitive} onChange={(v) => setF({ ...f, sensitive: v })} label="Sensitif (export butuh approval)" />
              </>
            )}
            <div className="md:col-span-3">
              <ErrorBox error={act.error} />
            </div>
            <div className="flex gap-2 md:col-span-3">
              <Button type="submit" variant="primary" busy={act.busy}>
                Simpan
              </Button>
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                Batal
              </Button>
            </div>
          </form>
        </Panel>
      )}
      {!data ? (
        projectId ? <Loading what="data source" /> : null
      ) : data.length === 0 ? (
        <Empty title="Belum ada data source di project ini">Tambahkan koneksi read-only; Data Analyst memakainya lewat tool MCP query_data_source / export_data.</Empty>
      ) : (
        data.map((ds) => (
          <Panel
            key={ds.id}
            title={
              <span className="flex items-center gap-2">
                {ds.name} <Badge>{ds.kind}</Badge> <Badge tone="ok">read-only</Badge>
                {ds.config?.sensitive && <Badge tone="warn">sensitif</Badge>}
              </span>
            }
            actions={
              <>
                <Button size="sm" variant="ghost" onClick={() => setQueryFor(queryFor === ds.id ? null : ds.id)}>
                  {queryFor === ds.id ? 'Tutup query' : 'Coba query'}
                </Button>
                <Button size="sm" variant="ghost" onClick={async () => confirm(`Hapus data source ${ds.name}?`) && (await act.run(() => del(`/data-sources/${ds.id}`))) && reload()}>
                  Hapus
                </Button>
              </>
            }
          >
            <p className="text-xs text-muted">
              {ds.kind === 'local_dir' ? <Mono>{ds.config?.path}</Mono> : `schema: ${(ds.config?.schemas ?? []).join(', ') || 'default'} · limit ${ds.config?.rowLimit ?? '-'} baris · timeout ${ds.config?.timeoutMs ?? '-'} ms · redaksi: ${(ds.config?.redactColumns ?? []).join(', ') || '-'}`}
            </p>
            {queryFor === ds.id && <QueryBox ds={ds} />}
          </Panel>
        ))
      )}
    </div>
  );
}

export default function DataPage() {
  return (
    <Suspense>
      <DataInner />
    </Suspense>
  );
}
