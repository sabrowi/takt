'use client';
import Link from 'next/link';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { COLUMN_LABELS, pathNotation } from '@takt/shared';
import { api, del, post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { HwEvent, useEvents } from '@/lib/realtime';
import { ago, describeEvent, dt, ms, usd } from '@/lib/format';
import { AgentMark, Badge, Button, Empty, ErrorBox, KV, Loading, Mono, Panel, ProgressBar, Select, Tabs, Textarea, cx, tableCls, useAction } from '@/components/ui';
import { ColumnBadge, PriorityBadge, RunBadge, TestBadge, TypeBadge, roleLabel } from '@/components/status';
import { TaskStates } from '@/components/task-row';
import { Icon } from '@/components/icons';
import { PlanView } from '@/components/plan';
import { PrototypePreview } from '@/components/preview';
import { QuestionCard } from '@/components/question';
import { DiffView, TextArtifact } from '@/components/diff';

const VALID_TABS = ['overview', 'plan', 'design', 'changes', 'testing', 'review', 'activity', 'artifacts'] as const;
type Tab = (typeof VALID_TABS)[number];
const isTab = (v: string | null): v is Tab => !!v && (VALID_TABS as readonly string[]).includes(v);

/** Task detail, shown full-page at /tasks/:id and inside the board drawer (`onClose` set). */
export function TaskDetail({ id, onClose }: { id: string; onClose?: () => void }) {
  const compact = !!onClose;
  const tabParam = compact ? 'taskTab' : 'tab';
  const { data, error, loading, reload } = useApi<any>(`/tasks/${id}`, { live: (e) => e.taskId === id && !['agent.activity.unknown', 'agent.message', 'agent.file.reading'].includes(e.type), debounceMs: 800 });
  const [tab, setTabState] = useState<Tab>('overview');
  // deep links: /tasks/:id?tab=design (full page) or ?task=<id>&taskTab=design (board drawer, never collides with page ?tab=)
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get(tabParam);
    setTabState(isTab(t) ? t : 'overview');
  }, [id, tabParam]);
  const setTab = (t: Tab) => {
    setTabState(t);
    const u = new URL(window.location.href);
    u.searchParams.set(tabParam, t);
    window.history.replaceState(null, '', u.toString());
  };

  if (loading && !data) return <Loading what="task" />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const t = data.task;
  const openQ = data.questions.filter((q: any) => q.status === 'open');
  const activeRun = data.runs.find((r: any) => ['leased', 'running', 'stop_requested', 'pause_requested'].includes(r.status));
  const designs = data.artifacts.filter((a: any) => a.kind === 'html_bundle');

  return (
    <div className="space-y-4">
      <div>
        <div className="flex items-center justify-between gap-3 text-xs text-muted">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span>{t.key}</span>
            <span>/</span>
            <Link href={`/projects/${data.project.id}`} className="truncate hover:text-text">
              {data.project.name}
            </Link>
          </span>
          {onClose && (
            <span className="flex items-center gap-1">
              <Link href={`/tasks/${t.id}`} className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 hover:bg-panel-2 hover:text-text">
                <Icon name="external" className="size-3.5" />
                Halaman penuh
              </Link>
              <button type="button" onClick={onClose} aria-label="Tutup detail task" className="grid size-8 place-items-center rounded-md hover:bg-panel-2 hover:text-text" data-autofocus>
                <Icon name="close" />
              </button>
            </span>
          )}
        </div>
        <h1 className="mt-3 mb-2 text-[22px] leading-tight font-semibold tracking-[-0.65px]">{t.title}</h1>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <ColumnBadge column={t.column} />
            <TypeBadge type={t.type} />
            <PriorityBadge priority={t.priority} />
            <TaskStates t={{ ...t, openQuestions: openQ.length }} />
            {t.canceledAt && <Badge>dibatalkan {ago(t.canceledAt)}</Badge>}
            {data.revisions.length > 1 && <Badge tone="warn" title={`${t.revisionCount} kali revisi setelah review`}>revisi ke-{data.revisions.length}</Badge>}
          </div>
          {(activeRun ?? data.runs[0]) && (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted" title={activeRun ? 'Agent yang sedang bekerja' : 'Agent run terakhir'}>
              <AgentMark id={(activeRun ?? data.runs[0]).agentId} />
              {(activeRun ?? data.runs[0]).agentId}
              {activeRun ? '' : ' (terakhir)'}
            </span>
          )}
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 text-[11px] text-muted">
            <span title="Alur kolom untuk tipe ini">Alur {pathNotation(t.type)}</span>
            {t.phase && <span> · {t.phase}</span>}
            {t.progressTotal ? (
              <div className="mt-1.5 w-64 max-w-full">
                <ProgressBar value={t.progressDone ?? 0} max={t.progressTotal} />
                <div className="mt-0.5">
                  {t.progressDone}/{t.progressTotal} langkah (dilaporkan agent)
                </div>
              </div>
            ) : null}
          </div>
          <TaskActions data={data} activeRun={activeRun} onChange={reload} />
        </div>
      </div>

      {openQ.length > 0 && (
        <div className="space-y-2">
          {openQ.map((q: any) => (
            <QuestionCard key={q.id} q={q} task={{ id: t.id, key: t.key, title: t.title }} onDone={reload} />
          ))}
        </div>
      )}

      <div className={compact ? 'min-w-0' : 'grid gap-4 xl:grid-cols-[1fr_320px]'}>
        <div className="min-w-0">
          <Tabs<Tab>
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'overview', label: 'Overview' },
              { id: 'plan', label: 'Plan', count: data.plans.length },
              { id: 'design', label: 'Design', count: designs.length },
              { id: 'changes', label: 'Changes', count: data.reports.length },
              { id: 'testing', label: 'Testing', count: data.tests.length },
              { id: 'review', label: 'Review', count: data.reviews.length },
              { id: 'activity', label: 'Activity' },
              { id: 'artifacts', label: 'Artifacts', count: data.artifacts.length },
            ]}
          />
          {tab === 'overview' && <OverviewTab data={data} onChange={reload} />}
          {tab === 'plan' && <PlanTab data={data} />}
          {tab === 'design' && <DesignTab data={data} designs={designs} />}
          {tab === 'changes' && <ChangesTab data={data} />}
          {tab === 'testing' && <TestingTab data={data} onChange={reload} />}
          {tab === 'review' && <ReviewTab data={data} onChange={reload} />}
          {tab === 'activity' && <ActivityTab taskId={t.id} runs={data.runs} />}
          {tab === 'artifacts' && <ArtifactsTab data={data} />}
          {compact && tab === 'overview' && (
            <div className="mt-4 space-y-4">
              <MetaPanel data={data} onChange={reload} />
              <Comments data={data} onChange={reload} />
            </div>
          )}
        </div>
        {!compact && (
          <aside className="space-y-4">
            <MetaPanel data={data} onChange={reload} />
            <Comments data={data} onChange={reload} />
          </aside>
        )}
      </div>
    </div>
  );
}

function TaskActions({ data, activeRun, onChange }: { data: any; activeRun: any; onChange: () => void }) {
  const t = data.task;
  const act = useAction();
  const [to, setTo] = useState('');
  const run = async (fn: () => Promise<unknown>) => {
    if (await act.run(fn)) onChange();
  };
  if (t.canceledAt) return null;
  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap justify-end gap-2">
        {activeRun && (
          <>
            <Button size="sm" onClick={() => run(() => post(`/runs/${activeRun.id}/pause`))} title="Simpan checkpoint dan hentikan sesi; bisa dilanjutkan">
              Jeda run
            </Button>
            <Button size="sm" variant="danger" onClick={() => run(() => post(`/runs/${activeRun.id}/stop`))}>
              Stop run
            </Button>
          </>
        )}
        {t.execState === 'paused' && (
          <Button size="sm" variant="primary" onClick={() => run(() => post(`/tasks/${t.id}/resume`))}>
            Lanjutkan
          </Button>
        )}
        {(t.execState === 'failed' || t.substatus === 'mr_creation_failed') && (
          <Button size="sm" variant="primary" onClick={() => run(() => post(`/tasks/${t.id}/retry`))}>
            Retry
          </Button>
        )}
        {data.allowedTargets.length > 0 && (
          <span className="flex items-center gap-1">
            <Select value={to} onChange={(e) => setTo(e.target.value)} className="h-7 w-40 text-xs" aria-label="Pindah ke kolom">
              <option value="">Pindah ke…</option>
              {data.allowedTargets.map((c: string) => (
                <option key={c} value={c}>
                  {(COLUMN_LABELS as Record<string, string>)[c]}
                </option>
              ))}
            </Select>
            <Button size="sm" disabled={!to} busy={act.busy} onClick={() => run(() => post(`/tasks/${t.id}/transition`, { to, expectedVersion: t.version }))}>
              Pindah
            </Button>
          </span>
        )}
        {t.column !== 'DONE' && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              if (confirm(`Batalkan ${t.key}? Run aktif dihentikan, pertanyaan ditutup.`)) void run(() => post(`/tasks/${t.id}/cancel`));
            }}
          >
            Batalkan task
          </Button>
        )}
      </div>
      <ErrorBox error={act.error} />
    </div>
  );
}

function OverviewTab({ data, onChange }: { data: any; onChange: () => void }) {
  const t = data.task;
  const triage = t.triage ?? {};
  const report = data.reports[0];
  const g = data.gate ?? {};
  return (
    <div className="space-y-4">
      <Panel title="Deskripsi">
        {t.description ? <p className="whitespace-pre-wrap text-[13px] leading-5">{t.description}</p> : <p className="text-[13px] text-muted">Tanpa deskripsi.</p>}
      </Panel>
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Triage">
          {triage.pending ? (
            <p className="text-[13px] text-muted">Menunggu triage…</p>
          ) : (
            <KV
              items={[
                ['Tipe', <>{t.type}{triage.explicit?.type ? <span className="text-muted"> (ditentukan user)</span> : null}</>],
                ['Prioritas', <>{t.priority}{triage.explicit?.priority ? <span className="text-muted"> (ditentukan user)</span> : null}</>],
                ['Kompleksitas', t.complexity ?? '-'],
                ['UI', t.uiRelated ? 'ya' : 'tidak'],
                [
                  'Sumber',
                  triage.source === 'heuristic'
                    ? 'Heuristik bawaan Takt'
                    : triage.agentId
                      ? `${triage.agentId}${triage.modelId ? ` · ${triage.modelId}` : ''}`
                      : triage.source ?? '-',
                ],
                ['Alasan', triage.rationale ?? '-'],
              ]}
            />
          )}
        </Panel>
        <Panel title="Gate saat ini">
          <KV
            items={[
              ['Dependency', g.depsSatisfied ? 'terpenuhi' : 'menunggu'],
              ['Plan', g.planStatus ?? '-'],
              ['Desain', g.designRequired ? (g.designApproved ? 'disetujui' : 'wajib, belum disetujui') : 'tidak wajib'],
              ['Completion report', g.hasCompletionReport ? 'ada' : 'belum'],
              ['Review', g.reviewState ?? '-'],
              ['MR / PR', g.requiresMr ? (g.mrRecorded ? 'tercatat' : 'wajib, belum ada') : 'tidak wajib'],
              ['Pertanyaan blocking', String(g.openBlockingQuestions ?? 0)],
            ]}
          />
        </Panel>
      </div>
      {report && (
        <Panel title={`Completion report — revisi ${data.revisions.find((r: any) => r.id === report.revisionId)?.number ?? '?'}`}>
          <ReportBody report={report} />
        </Panel>
      )}
      {data.mergeRequests.length > 0 && (
        <Panel title="Merge / pull request">
          {data.mergeRequests.map((m: any) => (
            <div key={m.id} className="flex flex-wrap items-center gap-2 text-[13px]">
              <a href={m.url} target="_blank" rel="noreferrer" className="text-info hover:underline">
                {/\/pull\/\d+/.test(m.url ?? '') ? '#' : '!'}
                {m.iid} {m.sourceBranch} → {m.targetBranch}
              </a>
              <Badge tone={m.status === 'merged' ? 'ok' : 'info'}>{m.status}</Badge>
              {m.ciStatus && <Badge tone={m.ciStatus === 'ci_passed' ? 'ok' : m.ciStatus === 'ci_failed' ? 'bad' : 'warn'}>{m.ciStatus}</Badge>}
              <span className="text-xs text-muted">head {m.headSha?.slice(0, 10)}</span>
            </div>
          ))}
          <p className="mt-2 text-xs text-muted">Merge ke protected branch tetap membutuhkan approval manusia di GitLab/GitHub.</p>
        </Panel>
      )}
      <RunsPanel runs={data.runs} manifests={data.manifests} />
      <Dependencies data={data} onChange={onChange} />
    </div>
  );
}

export function ReportBody({ report }: { report: any }) {
  const n = report.narrative ?? {};
  const f = report.gitFacts ?? {};
  return (
    <div className="space-y-3 text-[13px]">
      <p>{n.summary}</p>
      {n.answer && <div className="whitespace-pre-wrap rounded-md border border-line bg-panel-2 p-3 leading-5">{n.answer}</div>}
      {n.references?.length > 0 && (
        <ul className="list-disc pl-5 text-xs">
          {n.references.map((r: any, i: number) => (
            <li key={i}>
              <Mono>
                {r.file}
                {r.line ? `:${r.line}` : ''}
              </Mono>{' '}
              {r.note}
            </li>
          ))}
        </ul>
      )}
      {f.changedFiles != null && report.kind === 'code' && (
        <p className="text-xs text-muted">
          Fakta git (dihitung platform): {f.changedFiles} file, <span className="text-ok">+{f.additions ?? 0}</span> <span className="text-bad">-{f.deletions ?? 0}</span>, {f.commits?.length ?? 0} commit, base {String(f.baseSha ?? '').slice(0, 10)} → head {String(f.headSha ?? '').slice(0, 10)}
        </p>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        {n.functionalChanges?.length > 0 && (
          <div>
            <h4 className="mb-1 text-xs font-semibold text-muted">Perubahan fungsional</h4>
            <ul className="list-disc pl-5">{n.functionalChanges.map((c: string, i: number) => <li key={i}>{c}</li>)}</ul>
          </div>
        )}
        {n.reasons?.length > 0 && (
          <div>
            <h4 className="mb-1 text-xs font-semibold text-muted">Alasan</h4>
            <ul className="list-disc pl-5">{n.reasons.map((c: string, i: number) => <li key={i}>{c}</li>)}</ul>
          </div>
        )}
      </div>
      {n.acceptanceCriteria?.length > 0 && (
        <div>
          <h4 className="mb-1 text-xs font-semibold text-muted">Acceptance criteria (klaim developer)</h4>
          <ul className="space-y-0.5">
            {n.acceptanceCriteria.map((a: any, i: number) => (
              <li key={i}>
                <Badge tone={a.met ? 'ok' : 'bad'}>{a.met ? 'terpenuhi' : 'belum'}</Badge> {a.criterion}
                {a.evidence ? <span className="text-xs text-muted"> — {a.evidence}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      )}
      <KV
        items={[
          ['Keterbatasan', n.knownLimitations?.length ? n.knownLimitations.join('; ') : 'tidak ada yang dilaporkan'],
          ['Deployment', n.deploymentNotes || '-'],
          ['Dampak security', n.securityImpact || '-'],
          ['Agent', `${report.agentId ?? '-'}${report.modelId ? ` · ${report.modelId}` : ''}`],
          ['Durasi', ms(report.durationMs)],
        ]}
      />
    </div>
  );
}

function RunsPanel({ runs, manifests }: { runs: any[]; manifests: any[] }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!runs.length) return null;
  return (
    <Panel title={`Run (${runs.length})`}>
      <div className="overflow-x-auto">
        <table className={tableCls}>
          <thead>
            <tr>
              <th>Role</th>
              <th>Agent · model</th>
              <th>Status</th>
              <th>Durasi</th>
              <th>Biaya</th>
              <th>Fencing</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => {
              const m = manifests.find((x) => x.runId === r.id);
              const d = r.startedAt && r.endedAt ? new Date(r.endedAt).getTime() - new Date(r.startedAt).getTime() : null;
              return (
                <Fragment key={r.id}>
                  <tr>
                    <td>{roleLabel(r.role)}</td>
                    <td>
                      {r.agentId}
                      {r.modelId ? <span className="text-muted"> · {r.modelId}</span> : null}
                      {r.simulated && <Badge className="ml-1">simulated</Badge>}
                      {(r.degraded ?? []).length > 0 && (
                        <Badge tone="warn" className="ml-1" title={(r.degraded ?? []).join(', ')}>
                          degraded
                        </Badge>
                      )}
                    </td>
                    <td>
                      <RunBadge status={r.status} />
                      {r.errorClass && <span className="ml-1 text-xs text-bad">{r.errorClass}</span>}
                    </td>
                    <td className="text-muted">{ms(d)}</td>
                    <td className="text-muted">{usd(r.costUsd)}</td>
                    <td className="font-mono text-xs text-muted">{r.fencingToken}</td>
                    <td>
                      <button className="text-xs text-muted underline" onClick={() => setOpen(open === r.id ? null : r.id)}>
                        {open === r.id ? 'tutup' : 'detail'}
                      </button>
                    </td>
                  </tr>
                  {open === r.id && (
                    <tr>
                      <td colSpan={7}>
                        <div className="space-y-2 py-1 text-xs">
                          {r.error && <p className="text-bad">{r.error}</p>}
                          <KV
                            items={[
                              ['Run id', <Mono key="i">{r.id}</Mono>],
                              ['Worker', r.workerId ?? '-'],
                              ['Session', r.sessionRef ?? '-'],
                              ['Usage', r.usage ? JSON.stringify(r.usage) : '-'],
                              ['Skills', m ? (m.skills ?? []).map((s: any) => `${s.slug}@${String(s.hash ?? '').slice(0, 8)}`).join(', ') || '-' : '-'],
                              ['MCP', m ? (m.mcp ?? []).map((s: any) => s.name).join(', ') || '-' : '-'],
                              ['Mode adapter', m ? JSON.stringify(m.adapterModes) : '-'],
                              ['Manifest fingerprint', m ? <Mono key="f">{m.fingerprint.slice(0, 16)}</Mono> : '-'],
                            ]}
                          />
                          {r.logArtifactId && (
                            <a className="text-info underline" href={`/api/artifacts/${r.logArtifactId}/download`} target="_blank" rel="noreferrer">
                              Unduh log mentah (sudah diredaksi)
                            </a>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Dependencies({ data, onChange }: { data: any; onChange: () => void }) {
  const t = data.task;
  const [candidates, setCandidates] = useState<any[]>([]);
  const [pick, setPick] = useState('');
  const act = useAction();
  useEffect(() => {
    api(`/tasks?projectId=${t.projectId}`).then((l) => setCandidates(l.filter((x: any) => x.id !== t.id)));
  }, [t.projectId, t.id]);
  return (
    <Panel title="Dependency & task terkait">
      <div className="space-y-3 text-[13px]">
        <div>
          <h4 className="mb-1 text-xs font-semibold text-muted">Menunggu task ini selesai</h4>
          {data.dependencies.length === 0 ? (
            <p className="text-xs text-muted">Tidak ada.</p>
          ) : (
            <ul className="space-y-1">
              {data.dependencies.map((d: any) => (
                <li key={d.id} className="flex items-center gap-2">
                  <Link href={`/tasks/${d.id}`} className="hover:underline">
                    TASK-{d.number} {d.title}
                  </Link>
                  <ColumnBadge column={d.column} />
                  <button className="text-xs text-muted underline" onClick={async () => (await act.run(() => del(`/tasks/${t.id}/dependencies/${d.id}`))) !== undefined && onChange()}>
                    hapus
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-2 flex gap-2">
            <Select value={pick} onChange={(e) => setPick(e.target.value)} className="h-7 text-xs" aria-label="Tambah dependency">
              <option value="">Tambah dependency…</option>
              {candidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.key} {c.title.slice(0, 50)}
                </option>
              ))}
            </Select>
            <Button size="sm" disabled={!pick} busy={act.busy} onClick={async () => (await act.run(() => post(`/tasks/${t.id}/dependencies`, { dependsOnId: pick }))) !== undefined && (setPick(''), onChange())}>
              Tambah
            </Button>
          </div>
          <ErrorBox error={act.error} />
        </div>
        {data.dependents.length > 0 && (
          <div>
            <h4 className="mb-1 text-xs font-semibold text-muted">Diblokir oleh task ini</h4>
            <ul className="space-y-1">
              {data.dependents.map((d: any) => (
                <li key={d.id}>
                  <Link href={`/tasks/${d.id}`} className="hover:underline">
                    TASK-{d.number} {d.title}
                  </Link>{' '}
                  <ColumnBadge column={d.column} />
                </li>
              ))}
            </ul>
          </div>
        )}
        {data.children.length > 0 && (
          <div>
            <h4 className="mb-1 text-xs font-semibold text-muted">Subtask (per repository)</h4>
            <ul className="space-y-1">
              {data.children.map((c: any) => (
                <li key={c.id}>
                  <Link href={`/tasks/${c.id}`} className="hover:underline">
                    TASK-{c.number} {c.title}
                  </Link>{' '}
                  <ColumnBadge column={c.column} />
                </li>
              ))}
            </ul>
          </div>
        )}
        {data.links.length > 0 && (
          <div>
            <h4 className="mb-1 text-xs font-semibold text-muted">Link</h4>
            <ul className="space-y-1 text-xs">
              {data.links.map((l: any) => {
                const other = l.taskId === t.id ? l.linkedId : l.taskId;
                return (
                  <li key={l.id}>
                    {l.kind}:{' '}
                    <Link href={`/tasks/${other}`} className="underline">
                      buka task
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </Panel>
  );
}

function PlanTab({ data }: { data: any }) {
  const [v, setV] = useState<number | null>(null);
  if (!data.plans.length) return <Empty title="Belum ada plan">Plan dibuat oleh planner (read-only) saat task masuk kolom Plan. Tipe tanpa plan wajib: {pathNotation(data.task.type)}.</Empty>;
  const plan = data.plans.find((p: any) => p.version === v) ?? data.plans[0];
  return (
    <div className="space-y-3">
      {data.plans.length > 1 && (
        <div className="flex flex-wrap gap-1">
          {data.plans.map((p: any) => (
            <Button key={p.id} size="sm" variant={p.id === plan.id ? 'primary' : 'default'} onClick={() => setV(p.version)}>
              v{p.version} · {p.status}
            </Button>
          ))}
        </div>
      )}
      <Panel>
        <PlanView plan={plan} />
      </Panel>
      {data.approvals.filter((a: any) => a.targetId === plan.id).map((a: any) => (
        <p key={a.id} className="text-xs text-muted">
          {a.decision} oleh {a.decidedByName ?? a.decidedById} · {dt(a.createdAt)}
          {a.comment ? ` — ${a.comment}` : ''}
        </p>
      ))}
    </div>
  );
}

function DesignTab({ data, designs }: { data: any; designs: any[] }) {
  const versions = designs.flatMap((a) => a.versions.map((v: any) => ({ ...v, artifactName: a.name })));
  const [sel, setSel] = useState<string | null>(null);
  if (!versions.length) return <Empty title="Belum ada desain">Desain dibuat bila task terkait UI dan mode desain project mengizinkan (atau diminta saat membuat task).</Empty>;
  const cur = versions.find((v: any) => v.id === sel) ?? versions[0];
  const approved = data.task.approvedDesignVersionId;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-1">
        {versions.map((v: any) => (
          <Button key={v.id} size="sm" variant={v.id === cur.id ? 'primary' : 'default'} onClick={() => setSel(v.id)}>
            v{v.version}
            {v.id === approved ? ' · approved' : v.approvalStatus ? ` · ${v.approvalStatus}` : ''}
          </Button>
        ))}
      </div>
      <p className="text-xs text-muted">
        Checksum <Mono>{String(cur.checksum).slice(0, 16)}</Mono>
        {cur.id === approved ? ' — versi ini terkunci sebagai desain yang disetujui; developer dan reviewer memakainya.' : ''}
      </p>
      <PrototypePreview versionId={cur.id} />
    </div>
  );
}

function ChangesTab({ data }: { data: any }) {
  const [rid, setRid] = useState<string | null>(null);
  if (!data.reports.length) return <Empty title="Belum ada perubahan">Diff, file berubah, dan commit dihitung platform dari git setelah developer selesai (bukan dari klaim agent).</Empty>;
  const report = data.reports.find((r: any) => r.id === rid) ?? data.reports[0];
  const f = report.gitFacts ?? {};
  const rev = data.revisions.find((r: any) => r.id === report.revisionId);
  return (
    <div className="space-y-3">
      {data.reports.length > 1 && (
        <div className="flex flex-wrap gap-1">
          {data.reports.map((r: any) => (
            <Button key={r.id} size="sm" variant={r.id === report.id ? 'primary' : 'default'} onClick={() => setRid(r.id)}>
              Revisi {data.revisions.find((x: any) => x.id === r.revisionId)?.number ?? '?'}
            </Button>
          ))}
        </div>
      )}
      <Panel title={`Revisi ${rev?.number ?? '?'} · ${rev?.status ?? ''}`}>
        <KV
          items={[
            ['Branch', rev?.branch ? <Mono key="b">{rev.branch}</Mono> : '-'],
            ['Base (dipin)', f.baseSha ? <Mono key="bs">{String(f.baseSha).slice(0, 12)}</Mono> : '-'],
            ['Head (frozen)', f.headSha ? <Mono key="hs">{String(f.headSha).slice(0, 12)}</Mono> : '-'],
            ['Commit', (f.commits ?? []).map((c: any) => `${c.sha.slice(0, 8)} ${c.subject}`).join(' · ') || '-'],
            ['Feedback revisi', rev?.feedback ?? '-'],
          ]}
        />
      </Panel>
      {report.fileChanges?.length > 0 && (
        <Panel title={`File berubah (${report.fileChanges.length})`}>
          <table className={tableCls}>
            <tbody>
              {report.fileChanges.map((fc: any) => (
                <tr key={fc.id}>
                  <td className="w-8">
                    <Badge tone={fc.status === 'A' ? 'ok' : fc.status === 'D' ? 'bad' : 'info'}>{fc.status}</Badge>
                  </td>
                  <td className="font-mono text-xs">
                    {fc.oldPath ? `${fc.oldPath} → ` : ''}
                    {fc.path}
                  </td>
                  <td className="w-24 text-right text-xs">
                    <span className="text-ok">+{fc.additions}</span> <span className="text-bad">-{fc.deletions}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}
      {f.diffArtifactVersionId ? <DiffView versionId={f.diffArtifactVersionId} /> : <p className="text-[13px] text-muted">Tidak ada diff (perubahan non-git atau tidak ada file berubah).</p>}
    </div>
  );
}

function TestingTab({ data, onChange }: { data: any; onChange: () => void }) {
  const act = useAction();
  const [log, setLog] = useState<string | null>(null);
  if (!data.tests.length) return <Empty title="Belum ada hasil test">Platform menjalankan command repository (install/build/lint/test) setelah developer dan lagi oleh reviewer. Repo tanpa test command dicatat “not run”, tidak pernah “passed”.</Empty>;
  return (
    <div className="space-y-3">
      <table className={tableCls}>
        <thead>
          <tr>
            <th>Command</th>
            <th>Status</th>
            <th>Sumber</th>
            <th>Exit</th>
            <th>Durasi</th>
            <th>Revisi</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {data.tests.map((x: any) => (
            <tr key={x.id}>
              <td>
                {x.name} {x.command && <Mono>{x.command}</Mono>}
              </td>
              <td>
                <TestBadge status={x.status} />
              </td>
              <td className="text-muted">{x.source === 'reviewer' ? 'verifikasi reviewer' : 'runner'}</td>
              <td className="font-mono text-xs">{x.exitCode ?? '-'}</td>
              <td className="text-muted">{ms(x.durationMs)}</td>
              <td className="text-muted">{data.revisions.find((r: any) => r.id === x.revisionId)?.number ?? '-'}</td>
              <td className="space-x-2 whitespace-nowrap text-xs">
                {x.logArtifactId && (
                  <button className="underline" onClick={() => setLog(log === x.logArtifactId ? null : x.logArtifactId)}>
                    log
                  </button>
                )}
                {['failed', 'not_run', 'error'].includes(x.status) && (
                  <button
                    className="text-warn underline"
                    onClick={async () => {
                      const reason = prompt('Alasan waiver (dicatat di audit):');
                      if (reason && (await act.run(() => post(`/tasks/${data.task.id}/tests/${x.id}/waive`, { reason })))) onChange();
                    }}
                  >
                    waive
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorBox error={act.error} />
      {log && <TextArtifact versionId={log} />}
    </div>
  );
}

function ReviewTab({ data, onChange }: { data: any; onChange: () => void }) {
  const act = useAction();
  if (!data.reviews.length && !data.findings.length) return <Empty title="Belum ada review">Reviewer berjalan di sesi terpisah (agent berbeda bila tersedia) pada checkout head yang dibekukan. Approval ditentukan gate deterministik, bukan skor AI.</Empty>;
  return (
    <div className="space-y-3">
      {data.reviews.map((r: any) => {
        const gate = r.gate ?? {};
        return (
          <Panel key={r.id} title={<span className="flex items-center gap-2">Review revisi {data.revisions.find((x: any) => x.id === r.revisionId)?.number ?? '?'} <Badge tone={r.status === 'approved' ? 'ok' : r.status === 'rejected' ? 'bad' : 'neutral'}>{r.status}</Badge></span>} actions={<span className="text-xs text-muted">{r.agentId}{r.modelId ? ` · ${r.modelId}` : ''} · {ago(r.createdAt)}</span>}>
            <p className="mb-2 text-[13px]">{r.summary}</p>
            <div className="mb-2 flex flex-wrap gap-1">
              {[
                ['Acceptance criteria', gate.acceptanceCriteriaMet],
                ['Test', gate.testsOk],
                ['Tanpa blocking finding', gate.blockingFindingsOpen === 0],
                ['Security', gate.securityChecksPassed],
                ['Head tidak berubah', gate.headUnchanged],
              ].map(([k, ok]) => (
                <Badge key={String(k)} tone={ok === undefined ? 'neutral' : ok ? 'ok' : 'bad'}>
                  {String(k)}: {ok === undefined ? '-' : ok ? 'lolos' : 'gagal'}
                </Badge>
              ))}
              {r.score != null && <Badge title="Skor AI hanya advisory">skor {r.score} (advisory)</Badge>}
            </div>
            {(r.acResults ?? []).length > 0 && (
              <ul className="space-y-0.5 text-[13px]">
                {r.acResults.map((a: any, i: number) => (
                  <li key={i}>
                    <Badge tone={a.met ? 'ok' : 'bad'}>{a.met ? 'met' : 'not met'}</Badge> {a.criterion}
                    {a.evidence && <span className="text-xs text-muted"> — {a.evidence}</span>}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        );
      })}
      {data.findings.length > 0 && (
        <Panel title={`Findings (${data.findings.length})`}>
          <ul className="divide-y divide-line/60">
            {data.findings.map((f: any) => (
              <li key={f.id} className="py-2 text-[13px]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={f.severity === 'critical' ? 'bad' : f.severity === 'major' ? 'warn' : 'neutral'}>{f.severity}</Badge>
                  {f.blocking && <Badge tone="bad">blocking</Badge>}
                  <Badge>{f.source}</Badge>
                  <Badge tone={f.status === 'open' ? 'warn' : 'ok'}>{f.status}</Badge>
                  <span className="font-medium">{f.title}</span>
                </div>
                {f.file && (
                  <Mono className="mt-1 inline-block">
                    {f.file}
                    {f.line ? `:${f.line}` : ''}
                  </Mono>
                )}
                <p className="mt-1 text-muted">{f.evidence}</p>
                {f.suggestedFix && <p className="mt-0.5 text-xs">Saran: {f.suggestedFix}</p>}
                {f.status === 'open' && f.source !== 'secret_scan' && (
                  <button
                    className="mt-1 text-xs text-warn underline"
                    onClick={async () => {
                      const reason = prompt('Alasan waiver finding (dicatat di audit):');
                      if (reason && (await act.run(() => post(`/tasks/${data.task.id}/findings/${f.id}/waive`, { reason })))) onChange();
                    }}
                  >
                    waive
                  </button>
                )}
              </li>
            ))}
          </ul>
          <ErrorBox error={act.error} />
        </Panel>
      )}
    </div>
  );
}

function ActivityTab({ taskId, runs }: { taskId: string; runs: any[] }) {
  const { data, loading } = useApi<any[]>(`/tasks/${taskId}/events?limit=2000`);
  const [live, setLive] = useState<HwEvent[]>([]);
  const [filter, setFilter] = useState<'all' | 'agent' | 'workflow'>('all');
  useEvents((e) => {
    if (e.taskId === taskId) setLive((l) => [...l, e]);
  }, [taskId]);
  const events = useMemo(() => {
    const seen = new Set<number>();
    return [...(data ?? []).map((e) => ({ ...e, sequence: Number(e.sequence) })), ...live].filter((e) => (seen.has(e.sequence) ? false : (seen.add(e.sequence), true))).filter((e) => filter === 'all' || (filter === 'agent' ? e.type.startsWith('agent.') : !e.type.startsWith('agent.')));
  }, [data, live, filter]);
  if (loading) return <Loading what="aktivitas" />;
  const runAgent = new Map(runs.map((r) => [r.id, `${r.agentId}`]));
  return (
    <div>
      <div className="mb-2 flex gap-1">
        {(['all', 'workflow', 'agent'] as const).map((f) => (
          <Button key={f} size="sm" variant={filter === f ? 'primary' : 'default'} onClick={() => setFilter(f)}>
            {f === 'all' ? 'Semua' : f === 'agent' ? 'Agent' : 'Workflow'}
          </Button>
        ))}
      </div>
      {events.length === 0 ? (
        <Empty title="Belum ada aktivitas" />
      ) : (
        <ol className="max-h-[640px] overflow-y-auto rounded-md border border-line bg-panel font-mono text-[12px] scroll-thin">
          {[...events].reverse().map((e) => (
            <li key={e.sequence} className="flex gap-3 border-b border-line/50 px-3 py-1">
              <span className="shrink-0 text-muted">{new Date(e.occurredAt).toLocaleTimeString('id-ID')}</span>
              <span className={cx('shrink-0 w-24 truncate', e.type.startsWith('agent.') ? 'text-info' : 'text-muted')}>{e.runId ? runAgent.get(e.runId) ?? 'agent' : 'system'}</span>
              <span className="min-w-0 break-words">{describeEvent(e)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function ArtifactsTab({ data }: { data: any }) {
  const act = useAction();
  const [view, setView] = useState<string | null>(null);
  const upload = async (file: File) => {
    const form = new FormData();
    form.append('file', file);
    if (await act.run(() => api(`/tasks/${data.task.id}/artifacts`, { form }))) location.reload();
  };
  return (
    <div className="space-y-3">
      <label className="inline-flex cursor-pointer items-center gap-2 text-[13px]">
        <span className="rounded-md border border-line bg-panel-2 px-3 py-1">Unggah lampiran</span>
        <input type="file" className="sr-only" onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
        <span className="text-xs text-muted">Maks 25 MB; teks diredaksi otomatis.</span>
      </label>
      <ErrorBox error={act.error} />
      {data.artifacts.length === 0 ? (
        <Empty title="Belum ada artifact" />
      ) : (
        <table className={tableCls}>
          <thead>
            <tr>
              <th>Nama</th>
              <th>Jenis</th>
              <th>Stage</th>
              <th>Versi</th>
              <th>Dibuat</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.artifacts.map((a: any) => {
              const v = a.versions[0];
              return (
                <tr key={a.id}>
                  <td className="font-mono text-xs">{a.name}</td>
                  <td>{a.kind}</td>
                  <td className="text-muted">{a.stage ?? '-'}</td>
                  <td>
                    v{v?.version}
                    {v?.purgedAt && <Badge className="ml-1">konten dihapus (retensi)</Badge>}
                    {v?.approvalStatus && <Badge className="ml-1">{v.approvalStatus}</Badge>}
                  </td>
                  <td className="text-muted">{ago(a.createdAt)}</td>
                  <td className="space-x-2 whitespace-nowrap text-xs">
                    {v && !v.purgedAt && ['markdown', 'json', 'csv', 'log', 'test_log', 'diff'].includes(a.kind) && (
                      <button className="underline" onClick={() => setView(view === v.id ? null : v.id)}>
                        lihat
                      </button>
                    )}
                    {v && !v.purgedAt && (
                      <a className="underline" href={`/api/artifacts/${v.id}/download`} target="_blank" rel="noreferrer">
                        unduh
                      </a>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {view && <TextArtifact versionId={view} />}
    </div>
  );
}

function MetaPanel({ data }: { data: any; onChange: () => void }) {
  const t = data.task;
  return (
    <Panel title="Detail">
      <KV
        items={[
          ['Project', `${data.project.key} · ${data.project.name}`],
          ['Repository', data.repositories.map((r: any) => `${r.name} (${r.kind})`).join(', ') || 'tanpa repo'],
          ['Branch', t.branchName ? <Mono key="b">{t.branchName}</Mono> : '-'],
          ['Pin', t.pinnedAgentId ? `${t.pinnedAgentId}${t.pinnedModelId ? ` · ${t.pinnedModelId}` : ''}${t.allowModelOverride ? ' (fallback diizinkan)' : ' (wajib)'}` : 'routing role'],
          ['Desain diminta', t.designRequested ? 'ya' : 'tidak'],
          ['Checkpoint', data.checkpoints.length ? `#${data.checkpoints[0].seq} (${data.checkpoints[0].reason}) ${ago(data.checkpoints[0].createdAt)}` : '-'],
          ['Dibuat', dt(t.createdAt)],
          ['Selesai', t.completedAt ? dt(t.completedAt) : '-'],
          ['Versi', String(t.version)],
        ]}
      />
    </Panel>
  );
}

function Comments({ data, onChange }: { data: any; onChange: () => void }) {
  const [body, setBody] = useState('');
  const act = useAction();
  return (
    <Panel title={`Komentar (${data.comments.length})`}>
      <ul className="mb-3 max-h-96 space-y-2 overflow-y-auto scroll-thin">
        {data.comments.map((c: any) => (
          <li key={c.id} className="text-[13px]">
            <div className="text-xs text-muted">
              {c.authorKind === 'orchestrator' ? 'Takt' : c.authorKind === 'hermes' ? 'Hermes' : c.authorName ?? c.authorKind} · {ago(c.createdAt)}
            </div>
            <p className="whitespace-pre-wrap">{c.body}</p>
          </li>
        ))}
        {data.comments.length === 0 && <li className="text-xs text-muted">Belum ada komentar.</li>}
      </ul>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (await act.run(() => post(`/tasks/${data.task.id}/comments`, { body }))) {
            setBody('');
            onChange();
          }
        }}
        className="space-y-2"
      >
        <Textarea rows={2} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Tulis komentar" />
        <Button size="sm" type="submit" disabled={!body.trim()} busy={act.busy}>
          Kirim
        </Button>
        <ErrorBox error={act.error} />
      </form>
    </Panel>
  );
}

