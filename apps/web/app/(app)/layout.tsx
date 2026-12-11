'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import { MeCtx, Me } from '@/lib/me';
import { RealtimeProvider, useRealtime } from '@/lib/realtime';
import { useApi } from '@/lib/hooks';
import { Button, cx, Input } from '@/components/ui';
import { NewTaskDialog } from '@/components/new-task';
import { ago } from '@/lib/format';

const NAV: Array<{ group: string; items: Array<{ href: string; label: string; admin?: boolean; badge?: 'inbox' }> }> = [
  { group: 'Kerja', items: [{ href: '/', label: 'Overview' }, { href: '/inbox', label: 'Need Response', badge: 'inbox' }, { href: '/tasks', label: 'Semua task' }, { href: '/projects', label: 'Projects' }] },
  { group: 'Monitoring', items: [{ href: '/mission', label: 'Mission Control' }, { href: '/office', label: 'Virtual Office' }, { href: '/network', label: 'Network View' }, { href: '/workers', label: 'Workers' }] },
  { group: 'Agent', items: [{ href: '/agents', label: 'Agents & Models' }, { href: '/quota', label: 'Usage & Quota' }] },
  { group: 'Capability', items: [{ href: '/skills', label: 'Shared Skills' }, { href: '/mcp', label: 'MCP Servers' }, { href: '/data', label: 'Data Sources' }, { href: '/workflows', label: 'Workflows' }] },
  { group: 'Admin', items: [{ href: '/credentials', label: 'Credentials', admin: true }, { href: '/audit', label: 'Audit log' }, { href: '/settings', label: 'Settings' }] },
];

function ThemeToggle() {
  const [dark, setDark] = useState(true);
  useEffect(() => setDark(document.documentElement.classList.contains('dark')), []);
  const flip = () => {
    const next = !dark;
    document.documentElement.classList.toggle('dark', next);
    localStorage.setItem('hw-theme', next ? 'dark' : 'light');
    setDark(next);
  };
  return (
    <Button variant="ghost" size="sm" onClick={flip} aria-label="Ganti tema">
      {dark ? 'Tema terang' : 'Tema gelap'}
    </Button>
  );
}

function Notifications() {
  const [open, setOpen] = useState(false);
  const { data, reload } = useApi<any[]>('/notifications', { live: (e) => e.type.startsWith('question.') || e.type.startsWith('review.') || e.type.startsWith('mr.') || e.type.startsWith('quota.') || e.type === 'task.completed' });
  const unread = (data ?? []).filter((n) => !n.readAt).length;
  return (
    <div className="relative">
      <Button variant="ghost" size="sm" onClick={() => setOpen(!open)} aria-expanded={open}>
        Notifikasi{unread ? <span className="rounded-sm bg-accent px-1 text-[11px] text-accent-ink">{unread}</span> : null}
      </Button>
      {open && (
        <div className="absolute right-0 z-30 mt-1 w-80 rounded-md border border-line bg-panel shadow-xl">
          <div className="flex items-center justify-between border-b border-line px-3 py-2 text-[13px]">
            <span className="font-medium">Notifikasi</span>
            <button
              className="text-xs text-muted hover:text-text"
              onClick={async () => {
                await post('/notifications/read', {});
                void reload();
              }}
            >
              Tandai sudah dibaca
            </button>
          </div>
          <ul className="max-h-96 overflow-y-auto">
            {(data ?? []).length === 0 && <li className="px-3 py-4 text-center text-xs text-muted">Belum ada notifikasi. Notifikasi muncul saat butuh respons, review selesai, MR dibuat, atau quota bermasalah.</li>}
            {(data ?? []).map((n) => (
              <li key={n.id} className={cx('border-b border-line/60 px-3 py-2 text-[13px]', !n.readAt && 'bg-panel-2')}>
                <Link href={n.taskId ? `/tasks/${n.taskId}` : '/'} onClick={() => setOpen(false)} className="block">
                  <div className="font-medium">{n.title}</div>
                  {n.body && <div className="truncate text-xs text-muted">{n.body}</div>}
                  <div className="text-[11px] text-muted">{ago(n.createdAt)}</div>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Shell({ me, children }: { me: Me; children: React.ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const { connected, snapshot } = useRealtime();
  const [q, setQ] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const inbox = snapshot?.needResponse ?? 0;

  useEffect(() => setNavOpen(false), [path]);

  const active = (href: string) => (href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`));

  return (
    <div className="flex min-h-full">
      <aside className={cx('fixed inset-y-0 left-0 z-40 w-56 shrink-0 overflow-y-auto border-r border-line bg-panel px-2 py-3 scroll-thin md:sticky md:top-0 md:block md:h-screen', navOpen ? 'block' : 'hidden')}>
        <Link href="/" className="mb-4 block px-2">
          <div className="text-[15px] font-semibold tracking-tight">Hermes Workspace</div>
          <div className="text-[11px] text-muted">orchestration control room</div>
        </Link>
        <nav className="space-y-4">
          {NAV.map((g) => (
            <div key={g.group}>
              <div className="px-2 pb-1 text-[11px] font-medium text-muted">{g.group}</div>
              {g.items
                .filter((i) => !i.admin || me.globalRole === 'admin')
                .map((i) => (
                  <Link key={i.href} href={i.href} className={cx('flex items-center justify-between rounded-md px-2 py-1.5 text-[13px]', active(i.href) ? 'bg-panel-2 font-medium text-text' : 'text-muted hover:text-text')}>
                    <span>{i.label}</span>
                    {i.badge === 'inbox' && inbox > 0 && <span className="rounded-sm bg-warn/15 px-1.5 text-[11px] font-medium text-warn">{inbox}</span>}
                  </Link>
                ))}
            </div>
          ))}
        </nav>
        <div className="mt-4 space-y-2 border-t border-line px-2 pt-3 md:hidden">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setNavOpen(false);
              router.push(`/tasks?q=${encodeURIComponent(q)}`);
            }}
          >
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Cari task" aria-label="Cari task" />
          </form>
          <div className="flex items-center gap-1">
            <ThemeToggle />
            <Button
              variant="ghost"
              size="sm"
              onClick={async () => {
                await post('/auth/logout', {});
                router.replace('/login');
              }}
            >
              Keluar
            </Button>
          </div>
        </div>
      </aside>
      {navOpen && <div className="fixed inset-0 z-30 bg-black/50 md:hidden" onClick={() => setNavOpen(false)} />}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-12 items-center gap-2 border-b border-line bg-bg/95 px-3 backdrop-blur">
          <Button variant="ghost" size="sm" className="md:hidden" onClick={() => setNavOpen(true)} aria-label="Menu">
            Menu
          </Button>
          <form
            className="hidden max-w-sm flex-1 sm:block"
            onSubmit={(e) => {
              e.preventDefault();
              router.push(`/tasks?q=${encodeURIComponent(q)}`);
            }}
          >
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Cari task (judul atau TASK-12)" aria-label="Cari task" />
          </form>
          <div className="ml-auto flex items-center gap-1">
            <span className={cx('hidden items-center gap-1.5 text-xs sm:flex', connected ? 'text-muted' : 'text-warn')} title={connected ? 'Realtime tersambung' : 'Realtime terputus; mencoba menyambung ulang'}>
              <span className={cx('size-2 rounded-full', connected ? 'bg-ok' : 'bg-warn')} />
              {connected ? 'live' : 'offline'}
            </span>
            <Button variant="primary" size="sm" onClick={() => setNewOpen(true)}>
              Task baru
            </Button>
            <Notifications />
            <span className="hidden sm:contents">
              <ThemeToggle />
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="hidden sm:inline-flex"
              onClick={async () => {
                await post('/auth/logout', {});
                router.replace('/login');
              }}
              title={`${me.name} · ${me.email}`}
            >
              Keluar
            </Button>
          </div>
        </header>
        <main className="min-w-0 flex-1 p-4">{children}</main>
      </div>
      <NewTaskDialog open={newOpen} onClose={() => setNewOpen(false)} />
    </div>
  );
}

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  useEffect(() => {
    api<{ user: Me }>('/auth/me')
      .then((r) => setMe(r.user))
      .catch(() => undefined);
  }, []);
  if (!me) return <div className="p-6 text-[13px] text-muted">Memeriksa sesi…</div>;
  return (
    <MeCtx.Provider value={me}>
      <RealtimeProvider>
        <Shell me={me}>{children}</Shell>
      </RealtimeProvider>
    </MeCtx.Provider>
  );
}
