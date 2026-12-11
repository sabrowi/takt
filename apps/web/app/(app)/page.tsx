'use client';
import Link from 'next/link';
import { COLUMNS, COLUMN_LABELS } from '@hw/shared';
import { useApi } from '@/lib/hooks';
import { Badge, Empty, ErrorBox, Loading, PageHeader, Panel, ProgressBar, tableCls } from '@/components/ui';
import { QuotaBadge, roleLabel } from '@/components/status';
import { ago, dt, usd } from '@/lib/format';

const Q_KIND: Record<string, string> = { approval_plan: 'Approval plan', approval_design: 'Approval desain', clarification: 'Klarifikasi', approval_command: 'Izin perintah', escalation: 'Eskalasi', scope_change: 'Perubahan scope' };

export default function OverviewPage() {
  const { data, error, loading, reload } = useApi<any>('/overview', { live: true, debounceMs: 1500 });
  if (loading && !data) return <Loading what="overview" />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const attention = (data.failed ?? 0) + (data.waitingQuota ?? 0);

  return (
    <div className="space-y-4">
      <PageHeader title="Overview" subtitle={`Diperbarui ${ago(data.at)} · ${data.activeRuns.length} run aktif · ${data.needResponse} menunggu respons`} />
      <div className="grid gap-4 xl:grid-cols-[1.4fr_1fr]">
        <Panel title={`Menunggu keputusan Anda (${data.needResponse})`} actions={<Link href="/inbox" className="text-xs text-muted hover:text-text">Buka inbox</Link>}>
          {data.inbox.length === 0 ? (
            <Empty title="Tidak ada yang menunggu">Approval plan/desain, klarifikasi agent, dan eskalasi revisi akan muncul di sini.</Empty>
          ) : (
            <ul className="divide-y divide-line/60">
              {data.inbox.map((q: any) => (
                <li key={q.id} className="flex items-center justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <Link href={`/inbox?q=${q.id}`} className="block truncate text-[13px] font-medium hover:underline">
                      {q.title}
                    </Link>
                    <div className="text-xs text-muted">
                      {q.taskKey} · {q.taskTitle} · {ago(q.createdAt)}
                    </div>
                  </div>
                  <Badge tone={q.kind === 'escalation' ? 'bad' : 'warn'}>{Q_KIND[q.kind] ?? q.kind}</Badge>
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel title="Butuh perhatian">
          {attention === 0 ? (
            <p className="text-[13px] text-muted">Tidak ada task gagal atau tertahan quota.</p>
          ) : (
            <div className="space-y-2 text-[13px]">
              {data.failed > 0 && (
                <Link href="/tasks?blocker=failed" className="flex items-center justify-between hover:underline">
                  <span>Task gagal setelah semua retry</span>
                  <Badge tone="bad">{data.failed}</Badge>
                </Link>
              )}
              {data.waitingQuota > 0 && (
                <Link href="/tasks?blocker=quota" className="flex items-center justify-between hover:underline">
                  <span>Task menunggu quota</span>
                  <Badge tone="warn">{data.waitingQuota}</Badge>
                </Link>
              )}
            </div>
          )}
          <div className="mt-4 space-y-1.5">
            <div className="text-xs font-medium text-muted">Quota pool</div>
            {data.quota.map((p: any) => (
              <div key={p.id} className="flex items-center justify-between gap-2 text-[13px]">
                <span className="truncate">{p.name}</span>
                <span className="flex items-center gap-2">
                  {p.maxUsedPct != null && <span className="text-xs text-muted">{Math.round(p.maxUsedPct)}%</span>}
                  <QuotaBadge status={p.status} title={p.reason} />
                </span>
              </div>
            ))}
          </div>
        </Panel>
      </div>

      <Panel title={`Sedang dikerjakan (${data.activeRuns.length})`} actions={<Link href="/mission" className="text-xs text-muted hover:text-text">Mission Control</Link>}>
        {data.activeRuns.length === 0 ? (
          <Empty title="Tidak ada agent yang bekerja">Task yang lolos gate akan otomatis di-lease ke agent yang eligible.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Role · agent</th>
                  <th>Fase</th>
                  <th className="w-40">Progress</th>
                  <th>Mulai</th>
                </tr>
              </thead>
              <tbody>
                {data.activeRuns.map((r: any) => (
                  <tr key={r.runId}>
                    <td>
                      <Link href={`/tasks/${r.taskId}`} className="hover:underline">
                        <span className="text-muted">{r.taskKey}</span> {r.title}
                      </Link>
                    </td>
                    <td>
                      {roleLabel(r.role)} · {r.agentId}
                      {r.modelId ? <span className="text-muted"> ({r.modelId})</span> : null}
                      {r.simulated && <Badge className="ml-1">simulated</Badge>}
                    </td>
                    <td className="max-w-xs truncate text-muted">{r.phase ?? r.status}</td>
                    <td>{r.progressTotal ? <ProgressBar value={r.progressDone ?? 0} max={r.progressTotal} /> : <span className="text-xs text-muted">tidak dilaporkan</span>}</td>
                    <td className="text-muted">{ago(r.startedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
        <Panel title="Board per project">
          {data.projects.length === 0 ? (
            <Empty title="Belum ada project" action={<Link href="/projects" className="text-[13px] underline">Buat project</Link>} />
          ) : (
            <div className="overflow-x-auto">
              <table className={tableCls}>
                <thead>
                  <tr>
                    <th>Project</th>
                    {COLUMNS.map((c) => (
                      <th key={c} className="text-right">
                        {COLUMN_LABELS[c]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.projects.map((p: any) => (
                    <tr key={p.id}>
                      <td>
                        <Link href={`/projects/${p.id}`} className="hover:underline">
                          <span className="text-muted">{p.key}</span> {p.name}
                        </Link>
                      </td>
                      {COLUMNS.map((c) => (
                        <td key={c} className={`text-right tabular-nums ${c === 'NEED_RESPONSE' && p.columns[c] ? 'font-semibold text-warn' : ''}`}>
                          {p.columns[c] ?? 0}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
        <Panel title="Selesai terakhir">
          {data.recentDone.length === 0 ? (
            <p className="text-[13px] text-muted">Belum ada task selesai.</p>
          ) : (
            <ul className="space-y-1.5 text-[13px]">
              {data.recentDone.map((t: any) => (
                <li key={t.id} className="flex justify-between gap-2">
                  <Link href={`/tasks/${t.id}`} className="truncate hover:underline">
                    <span className="text-muted">{t.key}</span> {t.title}
                  </Link>
                  <span className="shrink-0 text-xs text-muted">{dt(t.completedAt)}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-4 grid grid-cols-2 gap-2 border-t border-line pt-3 text-[13px]">
            <div>
              <div className="text-xs text-muted">Selesai 7 hari</div>
              <div className="font-semibold tabular-nums">{data.completed7d}</div>
            </div>
            <div>
              <div className="text-xs text-muted" title="Estimasi dari usage yang dilaporkan agent; subscription tidak ditagih per token.">Biaya tercatat 7 hari</div>
              <div className="font-semibold tabular-nums">{usd(data.costUsd7d)}</div>
            </div>
          </div>
        </Panel>
      </div>
    </div>
  );
}
