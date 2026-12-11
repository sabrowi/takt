'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { COLUMNS, COLUMN_LABELS } from '@hw/shared';
import { post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { isAdmin, useMe } from '@/lib/me';
import { Button, Empty, ErrorBox, Field, Input, Loading, Modal, PageHeader, Textarea, useAction } from '@/components/ui';

export default function ProjectsPage() {
  const me = useMe();
  const router = useRouter();
  const { data, error, loading, reload } = useApi<any[]>('/projects', { live: (e) => e.type.startsWith('task.'), debounceMs: 2000 });
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ key: '', name: '', description: '' });
  const act = useAction();

  return (
    <div>
      <PageHeader title="Projects" subtitle="Setiap project punya board, repository, konteks, dan aturan sendiri." actions={isAdmin(me) && <Button variant="primary" onClick={() => setOpen(true)}>Project baru</Button>} />
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? (
        <Loading what="project" />
      ) : (data ?? []).length === 0 ? (
        <Empty title="Belum ada project">{isAdmin(me) ? 'Buat project lalu tambahkan repository.' : 'Minta admin menambahkan Anda ke project.'}</Empty>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {(data ?? []).map((p) => (
            <Link key={p.id} href={`/projects/${p.id}`} className="block rounded-md border border-line bg-panel p-3 hover:border-muted">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-semibold">{p.name}</span>
                <span className="text-xs text-muted">{p.key}</span>
              </div>
              {p.description && <p className="mt-1 line-clamp-2 text-xs text-muted">{p.description}</p>}
              <div className="mt-3 grid grid-cols-6 gap-1 text-center">
                {COLUMNS.map((c) => (
                  <div key={c}>
                    <div className={`text-sm font-semibold tabular-nums ${c === 'NEED_RESPONSE' && p.columns[c] ? 'text-warn' : ''}`}>{p.columns[c] ?? 0}</div>
                    <div className="truncate text-[10px] text-muted">{COLUMN_LABELS[c]}</div>
                  </div>
                ))}
              </div>
              <div className="mt-2 text-xs text-muted">
                {p._count.repositories} repository · {p._count.tasks} task
              </div>
            </Link>
          ))}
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
