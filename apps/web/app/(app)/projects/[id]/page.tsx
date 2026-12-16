'use client';
import Link from 'next/link';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { CONTEXT_DOC_LIMIT, DESIGN_MODES, forgeDefaults, parseRemoteUrl } from '@takt/shared';
import { ApiError, del, patch, post, put } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { Badge, Button, Dot, Empty, ErrorBox, Field, Input, KV, Loading, Mono, PageHeader, Panel, Select, Tabs, Textarea, Toggle, tableCls, useAction } from '@/components/ui';
import { BoardStats, Kanban } from '@/components/kanban';
import { TaskDrawer, useTaskDrawer } from '@/components/task-drawer';
import { Icon } from '@/components/icons';
import { projectColor } from '@/lib/palette';
import { NewTaskDialog } from '@/components/new-task';
import { TextDiff } from '@/components/diff';
import { RoleRouting } from '@/components/role-routing';

const PROJECT_TABS = ['board', 'repos', 'context', 'settings'] as const;
type Tab = (typeof PROJECT_TABS)[number];

function ProjectInner() {
  const { id } = useParams<{ id: string }>();
  const sp = useSearchParams();
  const router = useRouter();
  const rawTab = sp.get('tab');
  const tab: Tab = rawTab && (PROJECT_TABS as readonly string[]).includes(rawTab) ? (rawTab as Tab) : 'board';
  const { data: p, error, loading, reload } = useApi<any>(`/projects/${id}`);
  const [newOpen, setNewOpen] = useState(false);
  if (loading && !p) return <Loading what="project" />;
  if (!p) return <ErrorBox error={error} onRetry={reload} />;
  const owner = p.myRole === 'owner' || p.myRole === 'admin';
  return (
    <div>
      <PageHeader
        title={
          <span className="flex items-center gap-2.5">
            <Dot color={projectColor(p.key)} className="size-2.5" />
            {p.name}
            <span className="text-sm font-normal tracking-normal text-muted">{p.key}</span>
          </span>
        }
        subtitle={`${p.description ? `${p.description} · ` : ''}${p.repositories.filter((r: any) => !r.archivedAt).length} repository`}
        actions={
          <>
            {owner && (
              <Button onClick={() => router.replace(`/projects/${id}?tab=settings`)}>
                <Icon name="settings" />
                Pengaturan project
              </Button>
            )}
            {p.myRole !== 'viewer' && (
              <Button variant="primary" onClick={() => setNewOpen(true)}>
                <Icon name="plus" />
                Task baru di {p.key}
              </Button>
            )}
          </>
        }
      />
      <Tabs<Tab>
        value={tab}
        onChange={(t) => router.replace(`/projects/${id}?tab=${t}`)}
        tabs={[
          { id: 'board', label: 'Kanban' },
          { id: 'repos', label: 'Repositories', count: p.repositories.length },
          { id: 'context', label: 'Context' },
          { id: 'settings', label: 'Settings' },
        ]}
      />
      {tab === 'board' && <Board projectId={id} />}
      {tab === 'repos' && <Repos project={p} owner={owner} onChange={reload} />}
      {tab === 'context' && <Context projectId={id} editable={p.myRole !== 'viewer'} />}
      {tab === 'settings' && <Settings project={p} owner={owner} onChange={reload} />}
      <NewTaskDialog open={newOpen} onClose={() => setNewOpen(false)} projectId={id} />
    </div>
  );
}

function Board({ projectId }: { projectId: string }) {
  const { data, error, reload } = useApi<any[]>(`/tasks?projectId=${projectId}`, { live: (e) => e.projectId === projectId && (e.type.startsWith('task.') || e.type.startsWith('question.') || e.type.startsWith('mr.') || e.type === 'run.leased' || e.type === 'agent.started' || e.type === 'agent.completed'), debounceMs: 600 });
  const [q, setQ] = useState('');
  const drawer = useTaskDrawer();
  if (!data) return error ? <ErrorBox error={error} onRetry={reload} /> : <Loading what="board" />;
  const list = data.filter((t) => !t.canceledAt && (!q || `${t.key} ${t.title}`.toLowerCase().includes(q.toLowerCase())));
  return (
    <div>
      <BoardStats tasks={data} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter kartu (judul / TASK-12)" className="h-8 max-w-xs text-xs" aria-label="Filter kartu" />
        <span className="text-[11px] text-muted">{list.length} task</span>
      </div>
      {data.length === 0 ? (
        <div className="mt-3">
          <Empty title="Board masih kosong">Buat task pertama dengan tombol di kanan atas. Takt akan melakukan triage dan memulai alur sesuai tipe task.</Empty>
        </div>
      ) : (
        <Kanban tasks={list} onMoved={reload} onOpen={drawer.open} projectId={projectId} />
      )}
      <TaskDrawer taskId={drawer.taskId} onClose={drawer.close} />
    </div>
  );
}

const emptyForge = { forge: 'auto', gitlabBaseUrl: '', gitlabProjectPath: '', githubApiUrl: '', githubOwner: '', githubRepo: '' };
const emptyRepo = { name: '', kind: 'remote_git', remoteUrl: '', localPath: '', baseBranch: 'main', targetBranch: 'main', credentialRefId: '', test: '', build: '', install: '', lint: '', protectedPaths: '.gitlab-ci.yml, .github/workflows/**, infra/**, .env*', allowedCommands: '', timeoutMin: '30', ...emptyForge };
type ForgeForm = typeof emptyForge;
const TOKEN_KINDS = ['github_token', 'gitlab_token', 'api_key', 'generic'];

/** Body fields for the chosen platform; `auto` lets the server read it from the remote URL or the repo's origin. */
function forgeBody(f: ForgeForm) {
  if (f.forge === 'github') return { forge: 'github', github: { apiUrl: f.githubApiUrl || undefined, owner: f.githubOwner || undefined, repo: f.githubRepo || undefined }, gitlab: {} };
  if (f.forge === 'gitlab') return { forge: 'gitlab', gitlab: { baseUrl: f.gitlabBaseUrl || undefined, projectPath: f.gitlabProjectPath || undefined }, github: {} };
  return { forge: f.forge, gitlab: {}, github: {} };
}

/** Prefill the platform fields from a remote URL (only fields still empty). */
function prefillForge<T extends ForgeForm>(f: T, remoteUrl: string | null | undefined, kind?: 'gitlab' | 'github'): T {
  if (!remoteUrl) return f;
  const d = forgeDefaults(remoteUrl, kind);
  return {
    ...f,
    gitlabBaseUrl: f.gitlabBaseUrl || d.gitlab.baseUrl || '',
    gitlabProjectPath: f.gitlabProjectPath || d.gitlab.projectPath || '',
    githubApiUrl: f.githubApiUrl || d.github.apiUrl || '',
    githubOwner: f.githubOwner || d.github.owner || '',
    githubRepo: f.githubRepo || d.github.repo || '',
  };
}

/** What `auto` will pick for this URL, in words. */
function detected(remoteUrl: string) {
  const r = parseRemoteUrl(remoteUrl);
  if (!r) return null;
  if (r.forge === 'github') return `GitHub ${r.path}: PR dibuat otomatis setelah review.`;
  if (r.forge === 'gitlab') return `GitLab ${r.path} di ${r.webBase}: MR dibuat otomatis setelah review.`;
  return `Host ${r.host} tidak dikenali. Pilih GitLab atau GitHub kalau ini self-hosted, atau biarkan: branch tetap di server.`;
}

function ForgeFields({ f, set, remoteUrl, isLocalGit }: { f: ForgeForm; set: (patch: Partial<ForgeForm>) => void; remoteUrl?: string | null; isLocalGit?: boolean }) {
  const hint =
    f.forge === 'auto'
      ? remoteUrl
        ? detected(remoteUrl) ?? 'URL ini bukan remote GitLab/GitHub: branch hasil review tetap di server.'
        : isLocalGit
          ? 'Dideteksi dari remote origin repo saat disimpan. Tanpa origin GitLab/GitHub, branch hasil review tetap di server untuk di-merge manual.'
          : 'Isi URL remote untuk deteksi otomatis.'
      : f.forge === 'none'
        ? 'Tidak ada push dan tidak ada MR/PR. Branch hasil review tetap di server dan Anda di-notifikasi untuk merge manual.'
        : 'Butuh token di kolom Credential agar MR/PR bisa dibuat.';
  return (
    <>
      <Field label="Koneksi MR/PR" className="md:col-span-2" hint={hint}>
        <Select value={f.forge} onChange={(e) => set(e.target.value === 'gitlab' || e.target.value === 'github' ? { ...prefillForge(f, remoteUrl, e.target.value), forge: e.target.value } : { forge: e.target.value })}>
          <option value="auto">Otomatis (dari URL remote / origin)</option>
          <option value="github">GitHub: pull request</option>
          <option value="gitlab">GitLab: merge request</option>
          <option value="none">Tanpa: branch tetap di server</option>
        </Select>
      </Field>
      {f.forge === 'gitlab' && (
        <>
          <Field label="GitLab base URL">
            <Input required value={f.gitlabBaseUrl} onChange={(e) => set({ gitlabBaseUrl: e.target.value })} placeholder="https://gitlab.example.com" />
          </Field>
          <Field label="GitLab project path">
            <Input required value={f.gitlabProjectPath} onChange={(e) => set({ gitlabProjectPath: e.target.value })} placeholder="group/repo" />
          </Field>
        </>
      )}
      {f.forge === 'github' && (
        <>
          <Field label="GitHub owner">
            <Input required value={f.githubOwner} onChange={(e) => set({ githubOwner: e.target.value })} placeholder="organisasi atau user" />
          </Field>
          <Field label="GitHub repo">
            <Input required value={f.githubRepo} onChange={(e) => set({ githubRepo: e.target.value })} placeholder="nama-repo" />
          </Field>
          <Field label="GitHub API URL" className="md:col-span-2" hint="Kosongkan untuk github.com. GitHub Enterprise: https://host/api/v3">
            <Input value={f.githubApiUrl} onChange={(e) => set({ githubApiUrl: e.target.value })} placeholder="https://api.github.com" />
          </Field>
        </>
      )}
    </>
  );
}

function CredentialSelect({ value, onChange, creds }: { value: string; onChange: (v: string) => void; creds: any[] | null | undefined }) {
  const tokens = (creds ?? []).filter((c) => TOKEN_KINDS.includes(c.kind));
  return (
    <Field label="Credential (token GitHub/GitLab)" hint={tokens.length ? 'Wajib untuk repo private dan untuk membuat MR/PR.' : 'Belum ada token. Tambahkan di menu Credentials (jenis github_token / gitlab_token).'}>
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Tanpa credential</option>
        {tokens.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name} ({c.kind}
            {c.scope === 'project' ? ', project' : ''})
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** One line on where a reviewed change goes for this repository. */
function connectionLabel(r: any): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  if (r.kind === 'local_dir') return { text: 'Folder non-git: tanpa branch dan tanpa MR/PR', tone: 'muted' };
  const gh = r.github ?? {};
  const gl = r.gitlab ?? {};
  const target = gh.owner && gh.repo ? `GitHub ${gh.owner}/${gh.repo}` : gl.projectPath ? `GitLab ${gl.projectPath}` : null;
  if (!target) return { text: 'Tidak terhubung: branch hasil review tetap di server, merge manual', tone: 'muted' };
  if (!r.credentialRefId) return { text: `${target}, tapi token belum dipasang: branch tetap di server`, tone: 'warn' };
  return { text: `${target}: ${gh.owner ? 'PR' : 'MR'} otomatis setelah review`, tone: 'ok' };
}

function FsBrowser({ onPick }: { onPick: (p: string) => void }) {
  const [path, setPath] = useState<string | null>(null);
  const { data, error } = useApi<any>(`/workers/fs/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`);
  return (
    <div className="rounded-md border border-line bg-panel-2 p-2 text-xs">
      <div className="mb-1 flex items-center justify-between">
        <span className="truncate font-mono">{data?.path ?? 'Allowed roots'}</span>
        {data?.path && (
          <Button size="sm" variant="primary" onClick={() => onPick(data.path)}>
            Pilih folder ini
          </Button>
        )}
      </div>
      <ErrorBox error={error} />
      <ul className="max-h-48 overflow-y-auto">
        {(data?.path ? data.entries : (data?.roots ?? []).map((r: string) => ({ name: r, path: r }))).map((e: any) => (
          <li key={e.path}>
            <button className="w-full truncate rounded-sm px-1 py-0.5 text-left hover:bg-panel" onClick={() => setPath(e.path)}>
              {e.name} {e.isGit && <Badge>git</Badge>}
            </button>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-muted">Hanya folder di dalam allowed roots worker yang bisa dipilih (realpath divalidasi server).</p>
    </div>
  );
}

function Repos({ project, owner, onChange }: { project: any; owner: boolean; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ ...emptyRepo });
  const [browse, setBrowse] = useState(false);
  const { data: creds } = useApi<any[]>(owner ? '/credentials' : null);
  const act = useAction();
  const set = (k: keyof typeof emptyRepo, v: string) => setF((x) => ({ ...x, [k]: v }));
  const setForge = (p: Partial<ForgeForm>) => setF((x) => ({ ...x, ...p }));
  const split = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const r = await act.run(() =>
      post(`/projects/${project.id}/repositories`, {
        name: f.name,
        kind: f.kind,
        remoteUrl: f.kind === 'remote_git' ? f.remoteUrl : undefined,
        localPath: f.kind !== 'remote_git' ? f.localPath : undefined,
        baseBranch: f.baseBranch,
        targetBranch: f.targetBranch,
        credentialRefId: f.credentialRefId || null,
        commands: { test: f.test || undefined, build: f.build || undefined, install: f.install || undefined, lint: f.lint || undefined },
        protectedPaths: split(f.protectedPaths),
        allowedCommands: split(f.allowedCommands),
        ...(f.kind !== 'local_dir' ? forgeBody(f) : {}),
        resourceLimits: { timeoutMin: Number(f.timeoutMin) || 30 },
      }),
    );
    if (r) {
      setOpen(false);
      setF({ ...emptyRepo });
      onChange();
    }
  };
  return (
    <div className="space-y-3">
      {owner && !open && (
        <Button variant="primary" onClick={() => setOpen(true)}>
          Tambah repository / folder
        </Button>
      )}
      {open && (
        <Panel title="Repository baru">
          <form onSubmit={submit} className="grid gap-3 md:grid-cols-2">
            <Field label="Nama">
              <Input required value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="nama-repo" />
            </Field>
            <Field label="Jenis">
              <Select value={f.kind} onChange={(e) => set('kind', e.target.value)}>
                <option value="remote_git">Remote Git (clone di worker)</option>
                <option value="local_git">Git lokal di worker</option>
                <option value="local_dir">Folder lokal non-git</option>
              </Select>
            </Field>
            {f.kind === 'remote_git' ? (
              <Field label="Remote URL" className="md:col-span-2" hint="https://github.com/…, https://gitlab…/…, git@host:… atau path bare repo lokal. Di-clone ke folder server saat run pertama; akses diuji dengan git ls-remote memakai credential di bawah.">
                <Input
                  required
                  value={f.remoteUrl}
                  onChange={(e) => {
                    const url = e.target.value;
                    setF((x) => ({ ...x, remoteUrl: url, name: x.name || (parseRemoteUrl(url)?.path.split('/').pop() ?? '') }));
                  }}
                  placeholder="https://github.com/organisasi/repo.git"
                />
              </Field>
            ) : (
              <div className="space-y-2 md:col-span-2">
                <Field label="Path di worker" hint={f.kind === 'local_dir' ? 'Folder non-git: perubahan agent butuh izin eksplisit per task, snapshot backup dibuat, tanpa MR.' : 'Repository git yang sudah ada; agent bekerja di git worktree terpisah.'}>
                  <div className="flex gap-2">
                    <Input required value={f.localPath} onChange={(e) => set('localPath', e.target.value)} placeholder="/root/hw-projects/nama" />
                    <Button type="button" onClick={() => setBrowse(!browse)}>
                      Telusuri
                    </Button>
                  </div>
                </Field>
                {browse && <FsBrowser onPick={(p) => (set('localPath', p), setBrowse(false))} />}
              </div>
            )}
            <Field label="Base branch">
              <Input value={f.baseBranch} onChange={(e) => set('baseBranch', e.target.value)} />
            </Field>
            <Field label="Target branch MR">
              <Input value={f.targetBranch} onChange={(e) => set('targetBranch', e.target.value)} />
            </Field>
            {f.kind !== 'local_dir' ? <CredentialSelect value={f.credentialRefId} onChange={(v) => set('credentialRefId', v)} creds={creds} /> : <div />}
            <Field label="Timeout run (menit)">
              <Input type="number" min={1} max={240} value={f.timeoutMin} onChange={(e) => set('timeoutMin', e.target.value)} />
            </Field>
            <Field label="Test command" hint="Kosong = test dicatat “not run”.">
              <Input value={f.test} onChange={(e) => set('test', e.target.value)} placeholder="npm test" />
            </Field>
            <Field label="Build command">
              <Input value={f.build} onChange={(e) => set('build', e.target.value)} placeholder="npm run build" />
            </Field>
            <Field label="Install command">
              <Input value={f.install} onChange={(e) => set('install', e.target.value)} placeholder="npm ci" />
            </Field>
            <Field label="Lint command">
              <Input value={f.lint} onChange={(e) => set('lint', e.target.value)} placeholder="npm run lint" />
            </Field>
            <Field label="Protected paths (koma)" className="md:col-span-2">
              <Input value={f.protectedPaths} onChange={(e) => set('protectedPaths', e.target.value)} />
            </Field>
            <Field label="Command tambahan yang diizinkan (koma)" className="md:col-span-2">
              <Input value={f.allowedCommands} onChange={(e) => set('allowedCommands', e.target.value)} placeholder="npm run e2e, make check" />
            </Field>
            {f.kind !== 'local_dir' && <ForgeFields f={f} set={setForge} remoteUrl={f.kind === 'remote_git' ? f.remoteUrl : null} isLocalGit={f.kind === 'local_git'} />}
            <div className="md:col-span-2">
              <ErrorBox error={act.error} />
            </div>
            <div className="flex justify-end gap-2 md:col-span-2">
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                Batal
              </Button>
              <Button type="submit" variant="primary" busy={act.busy}>
                Simpan repository
              </Button>
            </div>
          </form>
        </Panel>
      )}
      {project.repositories.length === 0 && !open ? (
        <Empty title="Belum ada repository">Tambahkan remote Git, repository lokal, atau folder non-git. Task tanpa repo tetap bisa untuk pertanyaan/riset.</Empty>
      ) : (
        project.repositories.map((r: any) => <RepoCard key={r.id} r={r} owner={owner} onChange={onChange} />)
      )}
    </div>
  );
}

function RepoCard({ r, owner, onChange }: { r: any; owner: boolean; onChange: () => void }) {
  const act = useAction();
  const [edit, setEdit] = useState(false);
  const [test, setTest] = useState(r.commands?.test ?? '');
  const [conn, setConn] = useState(false);
  const conn0 = () => ({
    ...emptyForge,
    forge: r.github?.owner ? 'github' : r.gitlab?.projectPath ? 'gitlab' : 'none',
    gitlabBaseUrl: r.gitlab?.baseUrl ?? '',
    gitlabProjectPath: r.gitlab?.projectPath ?? '',
    githubApiUrl: r.github?.apiUrl ?? '',
    githubOwner: r.github?.owner ?? '',
    githubRepo: r.github?.repo ?? '',
    credentialRefId: r.credentialRefId ?? '',
  });
  const [cf, setCf] = useState(conn0);
  const { data: creds } = useApi<any[]>(owner && conn ? '/credentials' : null);
  const link = connectionLabel(r);
  return (
    <Panel
      title={
        <span className="flex items-center gap-2">
          {r.name} <Badge>{r.kind}</Badge>
        </span>
      }
      actions={
        owner && (
          <>
            {r.kind !== 'local_dir' && (
              <Button size="sm" variant="ghost" onClick={() => (setCf(conn0()), setConn(!conn))}>
                {conn ? 'Tutup' : 'Ubah koneksi'}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setEdit(!edit)}>
              {edit ? 'Tutup' : 'Ubah command'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                if (confirm(`Arsipkan repository ${r.name}? Task lama tetap tersimpan.`) && (await act.run(() => del(`/repositories/${r.id}`))) !== undefined) onChange();
              }}
            >
              Arsipkan
            </Button>
          </>
        )
      }
    >
      <KV
        items={[
          ['Sumber', r.remoteUrl ? <Mono key="u">{r.remoteUrl}</Mono> : '-'],
          ['Path worker', <Mono key="p">{r.localPath}</Mono>],
          ['Branch', `${r.baseBranch} → ${r.github?.owner ? 'PR' : 'MR'} ke ${r.targetBranch}`],
          ['Pola branch', <Mono key="b">{r.branchPattern}</Mono>],
          ['Command', Object.entries(r.commands ?? {}).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'tidak ada (test = not run)'],
          ['Protected paths', r.protectedPaths.join(', ') || '-'],
          ['MR / PR', <Badge key="c" tone={link.tone === 'muted' ? 'neutral' : link.tone}>{link.text}</Badge>],
          ['Credential', r.credentialRefId ? 'terpasang (referensi)' : '-'],
        ]}
      />
      {conn && (
        <form
          className="mt-3 grid gap-3 rounded-md border border-line p-3 md:grid-cols-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act.run(() => patch(`/repositories/${r.id}`, { ...forgeBody(cf), credentialRefId: cf.credentialRefId || null }))) (setConn(false), onChange());
          }}
        >
          <ForgeFields f={cf} set={(p) => setCf((x) => ({ ...x, ...p }))} remoteUrl={r.remoteUrl} isLocalGit={r.kind === 'local_git'} />
          <CredentialSelect value={cf.credentialRefId} onChange={(v) => setCf((x) => ({ ...x, credentialRefId: v }))} creds={creds} />
          <div className="flex items-end justify-end gap-2">
            <Button type="submit" size="sm" variant="primary" busy={act.busy}>
              Simpan koneksi
            </Button>
          </div>
        </form>
      )}
      {edit && (
        <div className="mt-3 flex gap-2">
          <Input value={test} onChange={(e) => setTest(e.target.value)} placeholder="test command" aria-label="Test command" />
          <Button size="sm" variant="primary" busy={act.busy} onClick={async () => (await act.run(() => patch(`/repositories/${r.id}`, { commands: { ...r.commands, test: test || undefined } }))) && (setEdit(false), onChange())}>
            Simpan
          </Button>
        </div>
      )}
      <ErrorBox error={act.error} />
    </Panel>
  );
}

function Context({ projectId, editable }: { projectId: string; editable: boolean }) {
  const { data, reload } = useApi<any[]>(`/projects/${projectId}/context`, { live: (e) => e.projectId === projectId && e.type === 'context.updated' });
  // proposals refresh on context events and on any event of the refresh task (progress, failure, done)
  const refreshTask = useRef<string | null>(null);
  const ai = useApi<{ refresh: any | null; proposals: any[] }>(`/projects/${projectId}/context/proposals`, {
    live: (e) => e.projectId === projectId && (e.type.startsWith('context.') || (!!e.taskId && e.taskId === refreshTask.current)),
  });
  refreshTask.current = ai.data?.refresh?.id ?? null;
  const [sel, setSel] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [newName, setNewName] = useState('');
  const act = useAction();
  const proposals = ai.data?.proposals ?? [];
  const doc = data?.find((d) => d.name === sel) ?? data?.find((d) => proposals.some((p) => p.name === d.name)) ?? data?.[0];
  const proposal = proposals.find((p) => p.name === doc?.name);
  useEffect(() => setText(doc?.content ?? ''), [doc?.name, doc?.version]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data) return <Loading what="context" />;
  const reloadAll = () => {
    void reload();
    void ai.reload();
  };
  return (
    <div className="space-y-4">
      <AiFill projectId={projectId} editable={editable} refresh={ai.data?.refresh ?? null} pending={proposals.length} onStarted={() => void ai.reload()} />
      <div className="grid gap-4 md:grid-cols-[220px_1fr]">
        <div className="space-y-1">
          {data.map((d) => (
            <button key={d.name} onClick={() => setSel(d.name)} className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-[13px] ${doc?.name === d.name ? 'bg-panel-2 font-medium' : 'text-muted hover:text-text'}`}>
              <span className="truncate font-mono text-xs">{d.name}</span>
              {proposals.some((p) => p.name === d.name) ? <Badge tone="info">usulan</Badge> : !d.content.trim() && <span className="text-[10px] text-muted">kosong</span>}
            </button>
          ))}
          {editable && (
            <form
              className="flex gap-1 pt-2"
              onSubmit={async (e) => {
                e.preventDefault();
                const name = newName.trim().toUpperCase().replace(/\.MD$/i, '') + '.md';
                if (await act.run(() => put(`/projects/${projectId}/context/${name}`, { content: `# ${name}\n` }))) {
                  setNewName('');
                  setSel(name);
                  void reload();
                }
              }}
            >
              <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="DOC_BARU" className="h-7 text-xs" aria-label="Nama dokumen baru" />
              <Button size="sm" type="submit" disabled={!newName.trim()}>
                Tambah
              </Button>
            </form>
          )}
        </div>
        {doc && (
          <div className="min-w-0 space-y-4">
            {proposal && <ContextProposal key={proposal.id} proposal={proposal} current={doc.content} editable={editable} onDecided={reloadAll} />}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-muted">
                <span>
                  {doc.name} · versi {doc.version}
                </span>
                <span>Disertakan di prompt setiap sesi agent (snapshot di manifest).</span>
              </div>
              <Textarea rows={22} value={text} onChange={(e) => setText(e.target.value)} readOnly={!editable} className="font-mono text-[12px]" />
              <ErrorBox error={act.error} />
              {editable && (
                <Button variant="primary" busy={act.busy} disabled={text === doc.content} onClick={async () => (await act.run(() => put(`/projects/${projectId}/context/${doc.name}`, { content: text }))) && reload()}>
                  Simpan {doc.name}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** "Isi dengan AI": starts a read-only task that proposes the context documents, and shows how far it is. */
function AiFill({ projectId, editable, refresh, pending, onStarted }: { projectId: string; editable: boolean; refresh: any | null; pending: number; onStarted: () => void }) {
  const start = useAction();
  const failed = refresh && !refresh.active && !refresh.completedAt && !refresh.canceledAt;
  const taskLink = refresh && (
    <Link href={`/tasks/${refresh.id}`} className="text-text underline underline-offset-2">
      TASK-{refresh.number}
    </Link>
  );
  return (
    <div className="space-y-2 rounded-md border border-line bg-panel px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 text-[13px] text-muted">
          {refresh?.active ? (
            <>
              AI sedang membaca repository ({taskLink}
              {refresh.phase ? ` · ${refresh.phase}` : ''}). Usulan muncul di sini setelah selesai.
            </>
          ) : pending ? (
            <>{pending} usulan dari AI menunggu keputusan. Dokumen yang punya usulan ditandai di daftar.</>
          ) : failed ? (
            <>Pengisian terakhir belum selesai ({taskLink}). Cek atau ulangi dari task itu, atau mulai baru.</>
          ) : (
            <>AI membaca semua repository project dan mengusulkan isi tiap dokumen. Tidak ada yang tersimpan sebelum kamu terapkan.</>
          )}
        </p>
        {editable && (
          <Button
            size="sm"
            busy={start.busy}
            disabled={!!refresh?.active}
            title={refresh?.active ? 'Masih berjalan' : undefined}
            onClick={async () => {
              if (await start.run(() => post(`/projects/${projectId}/context/refresh`))) onStarted();
            }}
          >
            Isi dengan AI
          </Button>
        )}
      </div>
      <ErrorBox error={start.error} />
    </div>
  );
}

/** One AI proposal for a document: diff against the current content, optional edit, then apply or reject. */
function ContextProposal({ proposal: p, current, editable, onDecided }: { proposal: any; current: string; editable: boolean; onDecided: () => void }) {
  const [draft, setDraft] = useState<string>(p.content);
  const [view, setView] = useState<'diff' | 'edit'>('diff');
  const act = useAction();
  const over = draft.length > CONTEXT_DOC_LIMIT;
  const decide = async (apply: boolean) => {
    const ok = await act.run(async () => {
      if (!apply) return post(`/context-proposals/${p.id}/reject`);
      try {
        return await post(`/context-proposals/${p.id}/accept`, { content: draft });
      } catch (e) {
        // someone saved the document after the proposal was made: overwrite only when asked to
        if (e instanceof ApiError && e.status === 409 && (e.body as { code?: string } | null)?.code === 'context_changed' && window.confirm(`${e.message}\n\nTimpa dengan usulan ini?`)) {
          return post(`/context-proposals/${p.id}/accept`, { content: draft, force: true });
        }
        throw e;
      }
    });
    if (ok) onDecided();
  };
  return (
    <Panel
      title={
        <>
          Usulan AI <span className="font-normal text-muted">· TASK-{p.taskNumber}</span>
        </>
      }
    >
      <div className="space-y-3">
        {p.note && <p className="text-[13px]">{p.note}</p>}
        {p.stale && (
          <p className="text-[13px] text-warn">
            {p.name} sudah diubah setelah usulan ini dibuat (versi {p.baseVersion ?? '-'} → {p.currentVersion ?? '-'}). Perubahan di bawah dibandingkan dengan isi sekarang.
          </p>
        )}
        <Tabs
          tabs={[
            { id: 'diff', label: 'Perubahan' },
            { id: 'edit', label: draft !== p.content ? 'Edit usulan (diubah)' : 'Edit usulan' },
          ]}
          value={view}
          onChange={setView}
        />
        {view === 'diff' ? <TextDiff before={current} after={draft} /> : <Textarea rows={20} value={draft} onChange={(e) => setDraft(e.target.value)} readOnly={!editable} className="font-mono text-[12px]" aria-label={`Usulan ${p.name}`} />}
        <p className={`text-xs ${over ? 'text-bad' : 'text-muted'}`}>
          {draft.length.toLocaleString('id-ID')} / {CONTEXT_DOC_LIMIT.toLocaleString('id-ID')} karakter{over ? ' · bagian akhirnya akan terpotong di prompt agent' : ''}
        </p>
        {p.sources?.length > 0 && (
          <details className="text-xs">
            <summary className="cursor-pointer text-muted">Sumber yang dibaca ({p.sources.length})</summary>
            <ul className="mt-1 space-y-0.5">
              {p.sources.map((s: string) => (
                <li key={s}>
                  <Mono>{s}</Mono>
                </li>
              ))}
            </ul>
          </details>
        )}
        <ErrorBox error={act.error} />
        {editable && (
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" busy={act.busy} onClick={() => void decide(true)}>
              Terapkan ke {p.name}
            </Button>
            <Button variant="ghost" disabled={act.busy} onClick={() => void decide(false)}>
              Tolak
            </Button>
          </div>
        )}
      </div>
    </Panel>
  );
}

function Settings({ project, owner, onChange }: { project: any; owner: boolean; onChange: () => void }) {
  const [s, setS] = useState(project.settings);
  const act = useAction();
  const { data: agents } = useApi<any>('/agents');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('member');
  const members = useAction();
  useEffect(() => setS(project.settings), [project.settings]);
  const set = (k: string, v: unknown) => setS((x: any) => ({ ...x, [k]: v }));
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Panel title="Aturan workflow">
        <div className="grid gap-3 sm:grid-cols-2">
          <Toggle checked={s.autoStart} onChange={(v) => set('autoStart', v)} label="Mulai otomatis setelah triage" disabled={!owner} />
          <Toggle checked={s.requireTests} onChange={(v) => set('requireTests', v)} label="Wajib test (not run = gagal gate)" disabled={!owner} />
          <Field label="Approval plan">
            <Select value={s.planApprovalMode} onChange={(e) => set('planApprovalMode', e.target.value)} disabled={!owner}>
              <option value="manual">Manual oleh owner</option>
              <option value="auto">Otomatis (tanpa approval)</option>
            </Select>
          </Field>
          <Field label="Mode desain">
            <Select value={s.designMode} onChange={(e) => set('designMode', e.target.value)} disabled={!owner}>
              {DESIGN_MODES.map((m) => (
                <option key={m} value={m}>
                  {m === 'auto' ? 'auto (bila terkait UI)' : m === 'always' ? 'selalu' : m === 'manual' ? 'hanya bila diminta' : 'nonaktif'}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Review untuk Question">
            <Select value={s.questionReview} onChange={(e) => set('questionReview', e.target.value)} disabled={!owner}>
              <option value="skip">Lewati review</option>
              <option value="required">Wajib review</option>
            </Select>
          </Field>
          <Field label="Maks revisi sebelum eskalasi">
            <Input type="number" min={1} max={10} value={s.maxRevisions} onChange={(e) => set('maxRevisions', Number(e.target.value))} disabled={!owner} />
          </Field>
          <Field label="Maks run paralel project">
            <Input type="number" min={1} max={20} value={s.maxConcurrency} onChange={(e) => set('maxConcurrency', Number(e.target.value))} disabled={!owner} />
          </Field>
          <Field label="Budget per task (USD)" hint="Kosong = tanpa batas. Dihitung dari biaya tercatat.">
            <Input type="number" min={0} step="0.5" value={s.perTaskBudgetUsd ?? ''} onChange={(e) => set('perTaskBudgetUsd', e.target.value === '' ? null : Number(e.target.value))} disabled={!owner} />
          </Field>
        </div>
        <ErrorBox error={act.error} />
        {owner && (
          <div className="mt-3">
            <Button variant="primary" busy={act.busy} onClick={async () => (await act.run(() => put(`/projects/${project.id}/settings`, s))) && onChange()}>
              Simpan aturan
            </Button>
          </div>
        )}
      </Panel>
      <Panel title="Routing role (override project)">
        <p className="mb-1 text-xs text-muted">Urutan fallback per role. Kosong = mengikuti routing global di Agents & Models.</p>
        {agents ? <RoleRouting projectId={project.id} configs={project.roleConfigs} agents={agents.agents} editable={owner} onSaved={onChange} /> : <Loading what="agent" />}
      </Panel>
      <Panel title="Anggota">
        <table className={tableCls}>
          <tbody>
            {project.memberships.map((m: any) => (
              <tr key={m.id}>
                <td>{m.user.name}</td>
                <td className="text-muted">{m.user.email}</td>
                <td>
                  <Badge>{m.role}</Badge>
                </td>
                <td className="text-right">
                  {owner && (
                    <button className="text-xs text-muted underline" onClick={async () => (await members.run(() => del(`/projects/${project.id}/members/${m.user.id}`))) !== undefined && onChange()}>
                      hapus
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {owner && (
          <form
            className="mt-3 flex flex-wrap gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await members.run(() => post(`/projects/${project.id}/members`, { email, role }))) {
                setEmail('');
                onChange();
              }
            }}
          >
            <Input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="email@example.com" className="max-w-60" aria-label="Email anggota" />
            <Select value={role} onChange={(e) => setRole(e.target.value)} className="w-32" aria-label="Role">
              <option value="owner">owner</option>
              <option value="member">member</option>
              <option value="viewer">viewer</option>
            </Select>
            <Button type="submit" busy={members.busy}>
              Tambah anggota
            </Button>
          </form>
        )}
        <ErrorBox error={members.error} />
      </Panel>
      <Panel title="Lainnya">
        <ul className="space-y-1 text-[13px]">
          <li>
            <Link href={`/data?projectId=${project.id}`} className="underline">
              Data sources project ini
            </Link>
          </li>
          <li>
            <Link href={`/skills`} className="underline">
              Grant skill / MCP untuk project
            </Link>
          </li>
          <li>
            <Link href={`/audit?projectId=${project.id}`} className="underline">
              Audit log project
            </Link>
          </li>
        </ul>
      </Panel>
    </div>
  );
}

export default function ProjectPage() {
  return (
    <Suspense>
      <ProjectInner />
    </Suspense>
  );
}

