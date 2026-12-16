'use client';
import Link from 'next/link';
import { useApi } from '@/lib/hooks';
import { AgentMark, Badge, Dot, Empty, ErrorBox, LinkButton, ListRow, Loading, Notice, PageHeader, Panel, ProgressBar, RowText, Stat, StatGrid } from '@/components/ui';
import { QuotaBadge, roleLabel, QUOTA_BLOCKED } from '@/components/status';
import { projectColor } from '@/lib/palette';
import { ago, dt, usd } from '@/lib/format';

const Q_KIND: Record<string, string> = { approval_plan: 'Approval plan', approval_design: 'Approval desain', clarification: 'Klarifikasi', approval_command: 'Izin perintah', escalation: 'Eskalasi', scope_change: 'Perubahan scope' };
const ACTIVE = ['PLAN', 'IN_PROGRESS', 'REVIEW'];

export default function OverviewPage() {
  const { data, error, loading, reload } = useApi<any>('/overview', { live: true, debounceMs: 1500 });
  if (loading && !data) return <Loading what="overview" />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;

  const total = (cols: string[]) => data.projects.reduce((n: number, p: any) => n + cols.reduce((m, c) => m + (p.columns[c] ?? 0), 0), 0);
  const blockedPools = data.quota.filter((p: any) => QUOTA_BLOCKED.includes(p.status));
  const onlineWorkers = data.workers.filter((w: any) => !w.stale && w.status === 'online').length;

  return (
    <div>
      <PageHeader
        title="Overview"
        subtitle={`Ringkasan workspace engineering AI Anda · diperbarui ${ago(data.at)}`}
        actions={<LinkButton href="/mission" icon="pulse">Mission Control</LinkButton>}
      />
      <StatGrid>
        <Stat label="Di antrian" value={total(['BACKLOG'])} sub="Siap atau menunggu quota/dependency" icon="clock" />
        <Stat label="Task aktif" value={total(ACTIVE)} sub={`${data.activeRuns.length} sesi agent berjalan`} icon="bot" />
        <Stat label="Butuh respons Anda" value={data.needResponse} sub="Keputusan manusia tertunda" icon="chat" color="var(--warn)" />
        <Stat label="Selesai 7 hari" value={data.completed7d} sub={`Biaya tercatat ${usd(data.costUsd7d)}`} icon="check" color="var(--ok)" />
      </StatGrid>

      <div className="grid gap-3.5 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="grid content-start gap-3.5">
          <Panel title="Projects" actions={<Link href="/projects" className="text-xs text-muted hover:text-text">Kelola project</Link>}>
            {data.projects.length === 0 ? (
              <Empty title="Belum ada project" action={<LinkButton href="/projects" primary>Buat project</LinkButton>}>
                Project menghubungkan repository Git atau folder lokal ke board.
              </Empty>
            ) : (
              data.projects.map((p: any) => {
                const all = Object.values(p.columns as Record<string, number>).reduce((a, b) => a + b, 0);
                const need = p.columns.NEED_RESPONSE ?? 0;
                return (
                  <ListRow key={p.id}>
                    <Dot color={projectColor(p.key)} />
                    <RowText
                      title={p.name}
                      sub={
                        <>
                          {p.key} · {p.repos} repository · {all} task
                          {need > 0 && <span className="text-warn"> · {need} butuh respons</span>}
                        </>
                      }
                    />
                    <LinkButton href={`/projects/${p.id}`}>Buka board</LinkButton>
                  </ListRow>
                );
              })
            )}
          </Panel>

          <Panel title={`Sesi aktif (${data.activeRuns.length})`} actions={<Link href="/mission" className="text-xs text-muted hover:text-text">Mission Control</Link>}>
            {data.activeRuns.length === 0 ? (
              <Empty title="Tidak ada agent yang bekerja">Task yang lolos gate akan otomatis di-lease ke agent yang eligible.</Empty>
            ) : (
              data.activeRuns.map((r: any) => (
                <ListRow key={r.runId}>
                  <AgentMark id={r.agentId} />
                  <RowText title={`${r.agentId} · ${r.taskKey}`} sub={`${r.title} · ${roleLabel(r.role)}${r.phase ? ` · ${r.phase}` : ''}`}>
                    {r.progressTotal ? (
                      <div className="mt-2 max-w-sm">
                        <ProgressBar value={r.progressDone ?? 0} max={r.progressTotal} />
                      </div>
                    ) : null}
                  </RowText>
                  {r.simulated && <Badge>simulated</Badge>}
                  <LinkButton href={`/tasks/${r.taskId}`} icon="chev">Periksa</LinkButton>
                </ListRow>
              ))
            )}
          </Panel>
        </div>

        <div className="grid content-start gap-3.5">
          <Panel title="Butuh perhatian" actions={<Link href="/inbox" className="text-xs text-muted hover:text-text">Buka inbox</Link>}>
            {data.inbox.length === 0 && !data.failed && !data.waitingQuota && blockedPools.length === 0 && onlineWorkers > 0 && (
              <p className="text-xs text-muted">Tidak ada keputusan tertunda, task gagal, atau quota yang memblokir.</p>
            )}
            {data.inbox.map((q: any) => (
              <ListRow key={q.id}>
                <RowText title={q.title} sub={`${q.taskKey} · ${Q_KIND[q.kind] ?? q.kind} · ${ago(q.createdAt)}`} />
                <LinkButton href={`/inbox?q=${q.id}`} icon="chat">Respons</LinkButton>
              </ListRow>
            ))}
            <div className="mt-2 grid gap-2 empty:hidden">
              {data.failed > 0 && (
                <Link href="/tasks?view=table&blocker=failed" className="block">
                  <Notice tone="bad">{data.failed} task gagal setelah semua retry. Buka daftar untuk retry atau batalkan.</Notice>
                </Link>
              )}
              {data.waitingQuota > 0 && (
                <Link href="/tasks?view=table&blocker=quota" className="block">
                  <Notice>{data.waitingQuota} task menunggu quota. Scheduler melanjutkan saat ada agent yang eligible.</Notice>
                </Link>
              )}
              {blockedPools.map((p: any) => (
                <Notice key={p.id}>
                  {p.name}: {p.label ?? p.status}{p.reason ? ` (${p.reason})` : ''}. Assignment baru ke pool ini diblokir{p.nextResetAt ? ` sampai ${dt(p.nextResetAt)}` : ''}.
                </Notice>
              ))}
              {onlineWorkers === 0 && <Notice tone="bad">Tidak ada worker online. Task tetap antri sampai proses takt-worker berjalan.</Notice>}
            </div>
          </Panel>

          <Panel title="Quota pool" actions={<Link href="/quota" className="text-xs text-muted hover:text-text">Usage & Quota</Link>}>
            {data.quota.map((p: any) => (
              <ListRow key={p.id} className="py-2.5">
                <RowText title={p.name} />
                {p.maxUsedPct != null && <span className="text-xs tabular-nums text-muted">{Math.round(p.maxUsedPct)}%</span>}
                <QuotaBadge status={p.status} title={p.reason} />
              </ListRow>
            ))}
          </Panel>

          <Panel title="Selesai terakhir">
            {data.recentDone.length === 0 ? (
              <p className="text-xs text-muted">Belum ada task selesai.</p>
            ) : (
              data.recentDone.map((t: any) => (
                <ListRow key={t.id} className="py-2">
                  <RowText
                    title={
                      <Link href={`/tasks/${t.id}`} className="hover:underline">
                        <span className="font-normal text-muted">{t.key}</span> {t.title}
                      </Link>
                    }
                  />
                  <span className="shrink-0 text-[11px] text-muted">{dt(t.completedAt)}</span>
                </ListRow>
              ))
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
