'use client';
import Link from 'next/link';
import { Suspense, useEffect, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { DESIGN_MODES } from '@hw/shared';
import { del, patch, post, put } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { Badge, Button, Empty, ErrorBox, Field, Input, KV, Loading, Mono, PageHeader, Panel, Select, Tabs, Textarea, Toggle, tableCls, useAction } from '@/components/ui';
import { Kanban } from '@/components/kanban';
import { NewTaskDialog } from '@/components/new-task';
import { RoleRouting } from '@/components/role-routing';

type Tab = 'board' | 'repos' | 'context' | 'settings';

function ProjectInner() {
  const { id } = useParams<{ id: string }>();
  const sp = useSearchParams();
  const router = useRouter();
  const tab = (sp.get('tab') as Tab) ?? 'board';
  const { data: p, error, loading, reload } = useApi<any>(`/projects/${id}`);
  const [newOpen, setNewOpen] = useState(false);
  if (loading && !p) return <Loading what="project" />;
  if (!p) return <ErrorBox error={error} onRetry={reload} />;
  const owner = p.myRole === 'owner' || p.myRole === 'admin';
  return (
    <div>
      <PageHeader
        title={
          <>
            {p.name} <span className="text-sm font-normal text-muted">{p.key}</span>
          </>
        }
        subtitle={p.description}
        actions={
          p.myRole !== 'viewer' && (
            <Button variant="primary" onClick={() => setNewOpen(true)}>
              Task baru di {p.key}
            </Button>
          )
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
  if (!data) return error ? <ErrorBox error={error} onRetry={reload} /> : <Loading what="board" />;
  const list = data.filter((t) => !t.canceledAt && (!q || `${t.key} ${t.title}`.toLowerCase().includes(q.toLowerCase())));
  return (
    <div>
      <div className="flex items-center gap-2">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter kartu" className="max-w-xs" aria-label="Filter kartu" />
        <span className="text-xs text-muted">Seret kartu untuk memindah; gate divalidasi server. Kolom Need Response diisi sistem.</span>
      </div>
      {data.length === 0 ? (
        <div className="mt-3">
          <Empty title="Board masih kosong">Buat task pertama dengan tombol di kanan atas. Hermes akan melakukan triage dan memulai alur sesuai tipe task.</Empty>
        </div>
      ) : (
        <Kanban tasks={list} onMoved={reload} />
      )}
    </div>
  );
}

const emptyRepo = { name: '', kind: 'remote_git', remoteUrl: '', localPath: '', baseBranch: 'main', targetBranch: 'main', credentialRefId: '', test: '', build: '', install: '', lint: '', protectedPaths: '.gitlab-ci.yml, infra/**, .env*', allowedCommands: '', gitlabBaseUrl: '', gitlabProjectPath: '', timeoutMin: '30' };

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
        gitlab: { baseUrl: f.gitlabBaseUrl || undefined, projectPath: f.gitlabProjectPath || undefined },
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
              <Field label="Remote URL" className="md:col-span-2" hint="https://, ssh://, git@ atau path bare repo lokal. Akses diuji dengan git ls-remote.">
                <Input required value={f.remoteUrl} onChange={(e) => set('remoteUrl', e.target.value)} placeholder="https://gitlab.example.com/group/repo.git" />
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
            <Field label="Credential (token Git/GitLab)">
              <Select value={f.credentialRefId} onChange={(e) => set('credentialRefId', e.target.value)}>
                <option value="">Tanpa credential</option>
                {(creds ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.kind})
                  </option>
                ))}
              </Select>
            </Field>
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
            {f.kind !== 'local_dir' && (
              <>
                <Field label="GitLab base URL">
                  <Input value={f.gitlabBaseUrl} onChange={(e) => set('gitlabBaseUrl', e.target.value)} placeholder="https://gitlab.example.com" />
                </Field>
                <Field label="GitLab project path">
                  <Input value={f.gitlabProjectPath} onChange={(e) => set('gitlabProjectPath', e.target.value)} placeholder="group/repo" />
                </Field>
              </>
            )}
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
          ['Branch', `${r.baseBranch} → MR ke ${r.targetBranch}`],
          ['Pola branch', <Mono key="b">{r.branchPattern}</Mono>],
          ['Command', Object.entries(r.commands ?? {}).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'tidak ada (test = not run)'],
          ['Protected paths', r.protectedPaths.join(', ') || '-'],
          ['GitLab', r.gitlab?.projectPath ? `${r.gitlab.baseUrl} · ${r.gitlab.projectPath}` : 'tidak dikonfigurasi (MR tidak dibuat)'],
          ['Credential', r.credentialRefId ? 'terpasang (referensi)' : '-'],
        ]}
      />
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
  const { data, reload } = useApi<any[]>(`/projects/${projectId}/context`);
  const [sel, setSel] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [newName, setNewName] = useState('');
  const act = useAction();
  const doc = data?.find((d) => d.name === sel) ?? data?.[0];
  useEffect(() => setText(doc?.content ?? ''), [doc?.name, doc?.version]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data) return <Loading what="context" />;
  return (
    <div className="grid gap-4 md:grid-cols-[220px_1fr]">
      <div className="space-y-1">
        {data.map((d) => (
          <button key={d.name} onClick={() => setSel(d.name)} className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[13px] ${doc?.name === d.name ? 'bg-panel-2 font-medium' : 'text-muted hover:text-text'}`}>
            <span className="truncate font-mono text-xs">{d.name}</span>
            {!d.content.trim() && <span className="text-[10px] text-muted">kosong</span>}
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
      )}
    </div>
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

