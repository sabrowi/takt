'use client';
import { useEffect, useState } from 'react';
import { patch, post, put } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { isAdmin, useMe } from '@/lib/me';
import { ago } from '@/lib/format';
import { Badge, Button, Empty, ErrorBox, Field, Input, Loading, PageHeader, Panel, Select, tableCls, useAction } from '@/components/ui';

function Users() {
  const me = useMe();
  const { data, error, reload } = useApi<any[]>('/users');
  const [f, setF] = useState({ email: '', name: '', password: '', globalRole: 'user' });
  const act = useAction();
  return (
    <Panel title="Pengguna">
      <ErrorBox error={error ?? act.error} onRetry={reload} />
      {!data ? (
        <Loading what="pengguna" />
      ) : (
        <table className={tableCls}>
          <thead>
            <tr>
              <th>Nama</th>
              <th>Email</th>
              <th>Role global</th>
              <th>Project</th>
              <th>Login terakhir</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.map((u) => (
              <tr key={u.id} className={u.active ? '' : 'opacity-60'}>
                <td>{u.name}</td>
                <td className="text-muted">{u.email}</td>
                <td>
                  <Badge tone={u.globalRole === 'admin' ? 'info' : 'neutral'}>{u.globalRole}</Badge>
                </td>
                <td className="text-xs">{u.memberships.map((m: any) => `${m.project.key}:${m.role}`).join(', ') || '-'}</td>
                <td className="text-xs text-muted">{ago(u.lastLoginAt)}</td>
                <td className="space-x-2 text-right text-xs">
                  {u.id !== me?.id && (
                    <>
                      <button className="underline" onClick={async () => (await act.run(() => patch(`/users/${u.id}`, { globalRole: u.globalRole === 'admin' ? 'user' : 'admin' }))) && reload()}>
                        {u.globalRole === 'admin' ? 'jadikan user' : 'jadikan admin'}
                      </button>
                      <button className="underline" onClick={async () => (await act.run(() => patch(`/users/${u.id}`, { active: !u.active }))) && reload()}>
                        {u.active ? 'nonaktifkan' : 'aktifkan'}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form
        className="mt-3 grid gap-2 sm:grid-cols-5"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await act.run(() => post('/users', f))) {
            setF({ email: '', name: '', password: '', globalRole: 'user' });
            void reload();
          }
        }}
      >
        <Input required type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} placeholder="email@example.com" aria-label="Email" />
        <Input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Nama" aria-label="Nama" />
        <Input required type="password" minLength={10} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} placeholder="Password (min 10)" autoComplete="new-password" aria-label="Password" />
        <Select value={f.globalRole} onChange={(e) => setF({ ...f, globalRole: e.target.value })} aria-label="Role global">
          <option value="user">user</option>
          <option value="admin">admin</option>
        </Select>
        <Button type="submit" busy={act.busy}>
          Tambah pengguna
        </Button>
      </form>
      <p className="mt-2 text-xs text-muted">Role per project (owner/member/viewer) diatur di Settings tiap project.</p>
    </Panel>
  );
}

function Retention() {
  const { data, reload } = useApi<any>('/settings');
  const [r, setR] = useState({ logDays: 30, artifactDays: 180, worktreeDays: 7 });
  const act = useAction();
  useEffect(() => {
    if (data?.retention) setR((x) => ({ ...x, ...data.retention }));
  }, [data]);
  return (
    <Panel title="Retensi">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Log sesi & test (hari)">
          <Input type="number" min={1} value={r.logDays} onChange={(e) => setR({ ...r, logDays: Number(e.target.value) })} />
        </Field>
        <Field label="Artifact belum di-approve (hari)">
          <Input type="number" min={1} value={r.artifactDays} onChange={(e) => setR({ ...r, artifactDays: Number(e.target.value) })} />
        </Field>
        <Field label="Worktree task selesai (hari)">
          <Input type="number" min={1} value={r.worktreeDays} onChange={(e) => setR({ ...r, worktreeDays: Number(e.target.value) })} />
        </Field>
      </div>
      <p className="mt-2 text-xs text-muted">Dijalankan oleh GC worker tiap jam. Artifact yang menjadi bukti approval tidak pernah dihapus; baris metadata tetap ada.</p>
      <ErrorBox error={act.error} />
      <Button className="mt-2" variant="primary" busy={act.busy} onClick={async () => (await act.run(() => put('/settings/retention', r))) && reload()}>
        Simpan retensi
      </Button>
    </Panel>
  );
}

export default function SettingsPage() {
  const me = useMe();
  const { data: health } = useApi<any>('/health');
  if (!isAdmin(me)) return <Empty title="Khusus admin">Pengaturan global hanya untuk admin. Pengaturan project ada di halaman project.</Empty>;
  return (
    <div className="space-y-4">
      <PageHeader title="Settings" subtitle="Pengguna, retensi data, dan status sistem." />
      <Panel title="Sistem">
        <p className="text-[13px]">
          Database: {health ? <Badge tone={health.db === 'up' ? 'ok' : 'bad'}>{health.db}</Badge> : '…'} · worker online: {health?.workersOnline ?? '…'}
        </p>
      </Panel>
      <Users />
      <Retention />
    </div>
  );
}
