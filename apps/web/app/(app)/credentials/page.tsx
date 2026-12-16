'use client';
import { useState } from 'react';
import { del, post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { isAdmin, useMe } from '@/lib/me';
import { ago } from '@/lib/format';
import { Button, Empty, ErrorBox, Field, Input, Loading, Mono, PageHeader, Panel, Select, Textarea, tableCls, useAction } from '@/components/ui';

export default function CredentialsPage() {
  const me = useMe();
  const { data, error, loading, reload } = useApi<any[]>(isAdmin(me) ? '/credentials' : null);
  const { data: projects } = useApi<any[]>('/projects');
  const [f, setF] = useState({ name: '', kind: 'gitlab_token', value: '', scope: 'global', projectId: '' });
  const [rotating, setRotating] = useState<string | null>(null);
  const [newValue, setNewValue] = useState('');
  const act = useAction();
  if (!isAdmin(me)) return <Empty title="Khusus admin">Credential hanya bisa dikelola admin.</Empty>;
  return (
    <div className="space-y-4">
      <PageHeader title="Credentials" subtitle="Disimpan terenkripsi (AES-256-GCM). Nilai tidak pernah dikembalikan API, tidak masuk log/prompt; agent hanya menerima referensi yang di-resolve per sesi lalu dihapus setelah run." />
      <Panel title="Credential baru">
        <form
          className="grid gap-3 md:grid-cols-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act.run(() => post('/credentials', { ...f, projectId: f.scope === 'project' ? f.projectId : undefined }))) {
              setF({ name: '', kind: 'gitlab_token', value: '', scope: 'global', projectId: '' });
              void reload();
            }
          }}
        >
          <Field label="Nama" hint="huruf kecil, angka, _ . -">
            <Input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="gitlab-main" />
          </Field>
          <Field label="Jenis">
            <Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
              {['gitlab_token', 'github_token', 'db_password', 'db_url', 'api_key', 'ssh_key', 'generic'].map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Scope">
            <Select value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value })}>
              <option value="global">global</option>
              <option value="project">project</option>
            </Select>
          </Field>
          {f.scope === 'project' ? (
            <Field label="Project">
              <Select required value={f.projectId} onChange={(e) => setF({ ...f, projectId: e.target.value })}>
                <option value="">Pilih</option>
                {(projects ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.key}
                  </option>
                ))}
              </Select>
            </Field>
          ) : (
            <div />
          )}
          <Field label="Nilai secret" className="md:col-span-4">
            <Textarea required rows={2} value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} autoComplete="off" spellCheck={false} className="font-mono text-[12px]" />
          </Field>
          <div className="md:col-span-4">
            <Button type="submit" variant="primary" busy={act.busy}>
              Simpan credential
            </Button>
          </div>
        </form>
      </Panel>
      <ErrorBox error={error ?? act.error} onRetry={reload} />
      {loading && !data ? (
        <Loading what="credential" />
      ) : (data ?? []).length === 0 ? (
        <Empty title="Belum ada credential">Tambahkan token GitLab atau password database di atas, lalu referensikan dari repository, MCP server, atau data source.</Empty>
      ) : (
        <Panel title="Tersimpan">
          <table className={tableCls}>
            <thead>
              <tr>
                <th>Nama</th>
                <th>Jenis</th>
                <th>Scope</th>
                <th>Fingerprint</th>
                <th>Dibuat / dirotasi</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(data ?? []).map((c) => (
                <tr key={c.id}>
                  <td className="font-medium">{c.name}</td>
                  <td>{c.kind}</td>
                  <td>{c.scope === 'project' ? (projects ?? []).find((p) => p.id === c.projectId)?.key ?? 'project' : 'global'}</td>
                  <td>
                    <Mono>{c.fingerprint}</Mono>
                  </td>
                  <td className="text-xs text-muted">
                    {ago(c.createdAt)}
                    {c.rotatedAt ? ` · rotasi ${ago(c.rotatedAt)}` : ''}
                  </td>
                  <td className="space-x-2 text-right text-xs">
                    {rotating === c.id ? (
                      <span className="inline-flex gap-1">
                        <Input value={newValue} onChange={(e) => setNewValue(e.target.value)} placeholder="nilai baru" className="h-7 w-48 text-xs" autoComplete="off" aria-label="Nilai baru" />
                        <Button size="sm" variant="primary" disabled={!newValue} onClick={async () => (await act.run(() => post(`/credentials/${c.id}/rotate`, { value: newValue }))) && (setRotating(null), setNewValue(''), reload())}>
                          Simpan
                        </Button>
                      </span>
                    ) : (
                      <button className="underline" onClick={() => setRotating(c.id)}>
                        rotasi
                      </button>
                    )}
                    <button className="text-bad underline" onClick={async () => confirm(`Cabut credential ${c.name}? Repository/MCP/data source yang memakainya akan gagal sampai diganti.`) && (await act.run(() => del(`/credentials/${c.id}`))) && reload()}>
                      cabut
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}
    </div>
  );
}
