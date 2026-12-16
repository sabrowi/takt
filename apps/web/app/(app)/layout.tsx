'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from '@/lib/api';
import { MeCtx, Me } from '@/lib/me';
import { RealtimeProvider, useRealtime } from '@/lib/realtime';
import { useApi } from '@/lib/hooks';
import { Button, cx, Dot } from '@/components/ui';
import { Icon, type IconName } from '@/components/icons';
import { projectColor } from '@/lib/palette';
import { NewTaskDialog } from '@/components/new-task';
import { NewTaskCtx } from '@/lib/new-task';
import { ago } from '@/lib/format';

type NavItem = { href: string; label: string; icon: IconName; admin?: boolean; badge?: 'inbox' };
const NAV: Array<{ group: string; items: NavItem[] }> = [
  {
    group: 'Workspace',
    items: [
      { href: '/', label: 'Overview', icon: 'grid' },
      { href: '/tasks', label: 'Semua task', icon: 'board' },
      { href: '/inbox', label: 'Need Response', icon: 'chat', badge: 'inbox' },
      { href: '/mission', label: 'Mission Control', icon: 'pulse' },
      { href: '/office', label: 'Virtual Office', icon: 'office' },
      { href: '/network', label: 'Agent Network', icon: 'network' },
    ],
  },
  {
    group: 'Kelola',
    items: [
      { href: '/agents', label: 'Agents & Models', icon: 'bot' },
      { href: '/quota', label: 'Usage & Quota', icon: 'gauge' },
      { href: '/skills', label: 'Shared Skills', icon: 'puzzle' },
      { href: '/mcp', label: 'MCP Registry', icon: 'plug' },
      { href: '/data', label: 'Data Sources', icon: 'database' },
      { href: '/workflows', label: 'Workflows', icon: 'flow' },
    ],
  },
  {
    group: 'Admin',
    items: [
      { href: '/workers', label: 'Workers', icon: 'server' },
      { href: '/credentials', label: 'Credentials', icon: 'key', admin: true },
      { href: '/audit', label: 'Audit log', icon: 'list' },
      { href: '/settings', label: 'Settings', icon: 'settings' },
    ],
  },
];
const ALL_ITEMS = [...NAV.flatMap((g) => g.items), { href: '/projects', label: 'Projects', icon: 'folder' as IconName }];

const navCls = (on: boolean) => cx('flex w-full items-center gap-2.5 rounded-[6px] px-[9px] py-2 text-left text-[13px] font-medium whitespace-nowrap', on ? 'bg-accent-soft text-accent-strong' : 'text-muted hover:bg-panel-2 hover:text-text');

function useTheme() {
  const [dark, setDark] = useState(true);
  useEffect(() => setDark(document.documentElement.classList.contains('dark')), []);
  const flip = () => {
    const next = !dark;
    document.documentElement.classList.toggle('dark', next);
    localStorage.setItem('takt-theme', next ? 'dark' : 'light');
    setDark(next);
  };
  return { dark, flip };
}

function Notifications() {
  const [open, setOpen] = useState(false);
  const { data, reload } = useApi<any[]>('/notifications', { live: (e) => e.type.startsWith('question.') || e.type.startsWith('review.') || e.type.startsWith('mr.') || e.type.startsWith('quota.') || e.type === 'task.completed' });
  const unread = (data ?? []).filter((n) => !n.readAt).length;
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label={unread ? `Notifikasi, ${unread} belum dibaca` : 'Notifikasi'}
        className="relative grid size-8 place-items-center rounded-md text-muted hover:bg-panel-2 hover:text-text"
      >
        <Icon name="bell" />
        {unread > 0 && <span className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-accent px-1 text-center text-[10px] leading-4 font-semibold text-accent-ink">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-2 w-80 overflow-hidden rounded-lg border border-line-strong bg-panel shadow-2xl">
          <div className="flex items-center justify-between border-b border-line px-4 py-3 text-[13px]">
            <span className="font-semibold">Notifikasi</span>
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
            {(data ?? []).length === 0 && <li className="px-4 py-5 text-center text-xs text-muted">Belum ada notifikasi. Notifikasi muncul saat butuh respons, review selesai, MR dibuat, atau quota bermasalah.</li>}
            {(data ?? []).map((n) => (
              <li key={n.id} className={cx('border-b border-line/70 px-4 py-2.5 text-[13px] last:border-0', !n.readAt && 'bg-panel-2')}>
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
  const { data: projects } = useApi<any[]>('/projects', { live: (e) => e.type.startsWith('project.') });
  const { dark, flip } = useTheme();
  const [q, setQ] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const [newPreset, setNewPreset] = useState<string | undefined>();
  const openNew = useCallback((opts?: { projectId?: string }) => {
    setNewPreset(opts?.projectId);
    setNewOpen(true);
  }, []);
  const [navOpen, setNavOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const inbox = snapshot?.needResponse ?? 0;
  const workersOnline = (snapshot?.workers ?? []).filter((w: any) => w.status === 'online' && !w.stale).length;
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

  useEffect(() => setNavOpen(false), [path]);
  // Ctrl/⌘ K focuses task search, as the hint in the search box says
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const active = (href: string) => (href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`));
  const projectMatch = path.match(/^\/projects\/([^/]+)/);
  const currentProject = projectMatch ? (projects ?? []).find((p) => p.id === projectMatch[1]) : null;
  const crumb = currentProject?.name ?? (path.startsWith('/tasks/') ? 'Detail task' : ALL_ITEMS.filter((i) => active(i.href)).sort((a, b) => b.href.length - a.href.length)[0]?.label ?? 'Workspace');
  const initials = me.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  const logout = async () => {
    await post('/auth/logout', {});
    router.replace('/login');
  };

  return (
    <div className="flex min-h-full">
      <aside className={cx('fixed inset-y-0 left-0 z-40 w-[228px] shrink-0 flex-col overflow-y-auto border-r border-line bg-side px-3 pt-5 pb-3 scroll-thin md:sticky md:top-0 md:flex md:h-screen', navOpen ? 'flex' : 'hidden')}>
        <Link href="/" className="flex items-center gap-2.5 px-2 pb-[23px]">
          <span className="grid size-[35px] place-items-center rounded-[10px] bg-accent text-[22px] font-extrabold text-accent-ink shadow-[0_0_20px_#8c76ed24]">T</span>
          <span>
            <strong className="block text-[15px] tracking-[-0.3px]">
              Takt<span className="text-accent">.</span>
            </strong>
            <small className="block text-[10px] tracking-[0.4px] text-muted uppercase">Engineering workspace</small>
          </span>
        </Link>
        <nav aria-label="Navigasi utama">
          {NAV.slice(0, 1).map((g) => (
            <NavGroup key={g.group} group={g} me={me} active={active} inbox={inbox} />
          ))}
          <div className="mx-[9px] mt-5 mb-1.5 flex items-center justify-between text-[10px] font-bold tracking-[1.1px] text-label uppercase">
            Projects
            <Link href="/projects" aria-label="Kelola atau buat project" className="text-muted hover:text-text">
              <Icon name="plus" className="size-3.5" />
            </Link>
          </div>
          {(projects ?? []).filter((p) => !p.archivedAt).map((p) => (
            <Link key={p.id} href={`/projects/${p.id}`} className={navCls(path.startsWith(`/projects/${p.id}`))} title={p.name}>
              <Dot color={projectColor(p.key)} />
              <span className="truncate">{p.name}</span>
            </Link>
          ))}
          <Link href="/projects" className={navCls(path === '/projects')}>
            <Icon name="folder" />
            Kelola project
          </Link>
          {NAV.slice(1).map((g) => (
            <NavGroup key={g.group} group={g} me={me} active={active} inbox={inbox} />
          ))}
        </nav>
        <div className="mt-auto border-t border-line px-2 pt-3.5">
          <div className={cx('flex items-center gap-[7px] text-[11px]', connected ? 'text-ok' : 'text-warn')}>
            <Dot color={connected ? 'var(--ok)' : 'var(--warn)'} />
            {connected ? 'Realtime tersambung' : 'Realtime terputus, menyambung ulang'}
          </div>
          <p className="mt-1 mb-2.5 text-[10px] text-muted">{snapshot ? `${workersOnline} worker online · ${snapshot.activeRuns.length} run aktif` : 'Memuat status…'}</p>
          <div className="flex items-center gap-2 text-xs">
            <span className="grid size-[27px] shrink-0 place-items-center rounded-[7px] bg-accent-soft text-[11px] font-bold text-accent-strong">{initials}</span>
            <span className="min-w-0 flex-1 leading-tight">
              <span className="block truncate" title={me.email}>
                {me.name}
              </span>
              <small className="text-[11px] text-muted">{me.globalRole === 'admin' ? 'Admin workspace' : 'User'}</small>
            </span>
            <button type="button" onClick={flip} aria-label={dark ? 'Ganti ke tema terang' : 'Ganti ke tema gelap'} title={dark ? 'Tema terang' : 'Tema gelap'} className="grid size-7 place-items-center rounded-md text-muted hover:bg-panel-2 hover:text-text">
              <Icon name={dark ? 'sun' : 'moon'} />
            </button>
            <button type="button" onClick={logout} aria-label="Keluar" title="Keluar" className="grid size-7 place-items-center rounded-md text-muted hover:bg-panel-2 hover:text-bad">
              <Icon name="logout" />
            </button>
          </div>
        </div>
      </aside>
      {navOpen && <div className="fixed inset-0 z-30 bg-black/50 md:hidden" onClick={() => setNavOpen(false)} />}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-[58px] items-center justify-between gap-3 border-b border-line bg-bg px-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-[9px] text-xs text-muted">
            <button type="button" className="grid size-8 place-items-center rounded-md hover:bg-panel-2 md:hidden" onClick={() => setNavOpen(true)} aria-label="Buka menu">
              <Icon name="menu" />
            </button>
            <span className="hidden sm:inline">Workspace</span>
            <Icon name="chev" className="hidden size-3.5 sm:block" />
            <b className="truncate font-medium text-text">{crumb}</b>
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2.5">
            <form
              role="search"
              className="flex w-[120px] items-center gap-2 rounded-[6px] border border-line bg-panel px-[9px] py-[5px] text-muted sm:w-[210px]"
              onSubmit={(e) => {
                e.preventDefault();
                router.push(`/tasks?q=${encodeURIComponent(q)}`);
              }}
            >
              <Icon name="search" className="size-3.5" />
              <input ref={searchRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Cari task…" aria-label="Cari task (judul atau TASK-12)" className="w-full min-w-0 border-0 bg-transparent text-xs text-text outline-none placeholder:text-muted" />
              <kbd className="hidden text-[10px] whitespace-nowrap text-label sm:inline">{isMac ? '⌘ K' : 'Ctrl K'}</kbd>
            </form>
            <Notifications />
            <Button variant="primary" onClick={() => openNew()} aria-label="Task baru">
              <Icon name="plus" />
              <span className="hidden sm:inline">Task baru</span>
            </Button>
          </div>
        </header>
        <main className="min-w-0 flex-1 px-3 pt-5 pb-5 sm:px-6 sm:pt-[25px]">
          <NewTaskCtx.Provider value={openNew}>{children}</NewTaskCtx.Provider>
        </main>
      </div>
      <NewTaskDialog open={newOpen} onClose={() => setNewOpen(false)} presetProjectId={newPreset} />
    </div>
  );
}

function NavGroup({ group, me, active, inbox }: { group: (typeof NAV)[number]; me: Me; active: (href: string) => boolean; inbox: number }) {
  return (
    <>
      <div className="mx-[9px] mt-5 mb-1.5 text-[10px] font-bold tracking-[1.1px] text-label uppercase first:mt-0">{group.group}</div>
      {group.items
        .filter((i) => !i.admin || me.globalRole === 'admin')
        .map((i) => (
          <Link key={i.href} href={i.href} className={navCls(active(i.href))} aria-current={active(i.href) ? 'page' : undefined}>
            <Icon name={i.icon} />
            {i.label}
            {i.badge === 'inbox' && inbox > 0 && <span className="ml-auto rounded-[4px] bg-accent-soft px-1.5 text-[10px] text-accent-strong">{inbox}</span>}
          </Link>
        ))}
    </>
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
