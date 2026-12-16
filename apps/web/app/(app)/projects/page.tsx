'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { isAdmin, useMe } from '@/lib/me';
import { Badge, Button, Dot, Empty, ErrorBox, Field, Input, LinkButton, ListRow, Loading, Modal, PageHeader, Panel, RowText, Textarea, useAction } from '@/components/ui';
import { Icon } from '@/components/icons';
import { projectColor } from '@/lib/palette';

const REPO_KIND: Record<string, string> = { remote_git: 'Git remote', local_git: 'Git lokal', local_dir: 'Folder lokal' };

export default function ProjectsPage() {
  const me = useMe();
  const router = useRouter();
  const { data, error, loading, reload } = useApi<any[]>('/projects', { live: (e) => e.type.startsWith('task.'), debounceMs: 2000 });
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ key: '', name: '', description: '' });
  const act = useAction();

  return (
    <div>
      <PageHeader title="Projects" subtitle="Setiap project punya board, repository, konteks, dan aturan sendiri." actions={isAdmin(me) && <Button variant="primary" onClick={() => setOpen(true)}><Icon name="plus" />Project baru</Button>} />
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? (
        <Loading what="project" />
      ) : (data ?? []).length === 0 ? (
        <Empty title="Belum ada project">{isAdmin(me) ? 'Buat project lalu tambahkan repository.' : 'Minta admin menambahkan Anda ke project.'}</Empty>
      ) : (
        <div className="grid gap-3.5">
          {(data ?? []).map((p) => {
            const need = p.columns.NEED_RESPONSE ?? 0;
            const active = (p.columns.PLAN ?? 0) + (p.columns.IN_PROGRESS ?? 0) + (p.columns.REVIEW ?? 0);
            return (
              <Panel
                key={p.id}
                title={
                  <>
                    <Dot color={projectColor(p.key)} />
                    {p.name}
                    <span className="text-xs font-normal text-muted">{p.key}</span>
                  </>
                }
                actions={
                  <>
                    <LinkButton href={`/projects/${p.id}`} icon="board">
                      Board
                    </LinkButton>
                    <LinkButton href={`/projects/${p.id}?tab=settings`} icon="settings">
                      Pengaturan
                    </LinkButton>
                    <LinkButton href={`/projects/${p.id}?tab=repos`} icon="git">
                      Repositories
                    </LinkButton>
                  </>
                }
              >
                <p className="text-xs text-muted">
                  {p.description ? `${p.description} · ` : ''}
                  {p._count.tasks} task · {active} aktif · {p.columns.DONE ?? 0} selesai
                  {need > 0 && <span className="text-warn"> · {need} butuh respons</span>}
                </p>
                {p.repositories.length === 0 ? (
                  <p className="mt-3 text-xs text-muted">
                    Belum ada repository. Tambahkan repository Git atau folder lokal di tab{' '}
                    <Link className="text-accent underline" href={`/projects/${p.id}?tab=repos`}>
                      Repositories
                    </Link>{' '}
                    agar task bisa dikerjakan agent.
                  </p>
                ) : (
                  <div className="mt-1">
                    {p.repositories.map((r: any) => (
                      <ListRow key={r.id}>
                        <Icon name={r.kind === 'local_dir' ? 'folder' : 'git'} className="text-muted" />
                        <RowText title={r.name} sub={`${REPO_KIND[r.kind] ?? r.kind} · ${r.localPath} · base ${r.baseBranch}`} />
                        <Badge color="var(--ok)">Terkonfigurasi</Badge>
                      </ListRow>
                    ))}
                  </div>
                )}
              </Panel>
            );
          })}
        </div>
      )}
      <Modal open={open} onClose={() => setOpen(false)} title="Project baru">
        <form
          className="space-y-3"
          onSubmit={async (e) => {
            e.preventDefault();
            const p = await act.run(() => post('/projects', form));
            if (p) router.push(`/projects/${p.id}?tab=repos`);
          }}
        >
          <Field label="Key" hint="2-10 huruf kapital/angka, diawali huruf. Contoh: SHOP">
            <Input required value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value.toUpperCase() })} pattern="[A-Z][A-Z0-9]{1,9}" />
          </Field>
          <Field label="Nama">
            <Input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Deskripsi">
            <Textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </Field>
          <ErrorBox error={act.error} />
          <div className="flex justify-end">
            <Button type="submit" variant="primary" busy={act.busy}>
              Buat project
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
