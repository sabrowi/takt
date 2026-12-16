'use client';
import { useMemo } from 'react';
import { useApi } from '@/lib/hooks';
import { useRealtime } from '@/lib/realtime';
import { ActivityStream, useActivityLog } from '@/lib/activity';
import { agentColor } from '@/lib/palette';
import { AgentMark, Badge, Empty, LinkButton, ListRow, Loading, PageHeader, Panel, RowText } from '@/components/ui';
import { roleLabel, QUOTA_BLOCKED } from '@/components/status';
import { Icon } from '@/components/icons';

interface NetNode {
  a: any;
  run: any;
  blocked: boolean;
  state: string;
  x: number;
  y: number;
}
const DELEGATION = ['run.leased', 'agent.started', 'agent.completed', 'agent.failed', 'agent.stopped', 'agent.handover', 'task.transitioned', 'question.created', 'approval.decided', 'review.approved', 'review.rejected', 'quota.exhausted', 'mr.created'];
/** "Simulator A2 (same pool as A)" → "Simulator A2": the node box fits about 18 characters. */
const shortName = (n: string) => {
  const s = n.replace(/\s*\(.*?\)\s*/g, ' ').trim();
  return s.length > 18 ? `${s.slice(0, 17)}…` : s;
};
const W = 600;
const H = 390;
const CX = 300;
const CY = 190;

/** Agent Network: Takt orchestrator in the middle, each enabled agent on a ring; a solid edge means a live delegation. */
export default function NetworkPage() {
  const { snapshot, connected } = useRealtime();
  const events = useActivityLog(60, DELEGATION);
  const { data: graph } = useApi<any>('/network', { live: (e) => ['run.leased', 'agent.completed', 'agent.failed', 'agent.stopped'].includes(e.type), debounceMs: 1500 });

  const nodes = useMemo((): NetNode[] => {
    if (!snapshot) return [];
    const runs = snapshot.activeRuns ?? [];
    const agents = (snapshot.agents ?? []).filter((a: any) => a.enabled && a.runtime !== 'hermes');
    const n = agents.length;
    return agents.map((a: any, i: number): NetNode => {
      const t = -Math.PI / 2 + (i * 2 * Math.PI) / Math.max(n, 1) + (n % 2 === 0 ? Math.PI / n : 0);
      const run = runs.find((r: any) => r.agentId === a.id);
      const blocked = QUOTA_BLOCKED.includes(a.quotaStatus);
      const state = a.health === 'offline' ? 'Offline' : run ? `${roleLabel(run.role)} · ${run.taskKey}` : blocked ? 'Quota habis' : 'Idle';
      return { a, run, blocked, state, x: CX + 228 * Math.cos(t), y: CY + 138 * Math.sin(t) };
    });
  }, [snapshot]);

  /** Repositories and MCP servers each live session touches, from the server graph. */
  const touches = useMemo(() => {
    const m = new Map<string, string[]>();
    if (!graph) return m;
    const label = new Map<string, any>(graph.nodes.map((n: any) => [n.id, n]));
    for (const e of graph.edges) {
      if (e.kind !== 'touches' && e.kind !== 'uses') continue;
      const target = label.get(e.target);
      if (!target) continue;
      const list = m.get(e.source) ?? [];
      list.push(`${e.kind === 'uses' ? 'MCP ' : ''}${target.label}`);
      m.set(e.source, list);
    }
    return m;
  }, [graph]);

  if (!snapshot) return <Loading what="snapshot" />;
  const runs = snapshot.activeRuns ?? [];
  const summary = `Takt terhubung ke ${nodes.length} agent; ${runs.length} delegasi aktif${runs.length ? `: ${runs.map((r: any) => `${r.agentId} mengerjakan ${r.taskKey}`).join(', ')}` : ''}.`;

  return (
    <div>
      <PageHeader title="Agent Network" subtitle="Delegasi dan koordinasi antara orchestrator Takt dan coding agent. Garis tegas = sesi yang sedang berjalan." actions={<LinkButton href="/office" icon="office">Virtual Office</LinkButton>} />
      <div className="grid gap-3.5 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="grid content-start gap-3.5">
          <Panel title="Peta delegasi" actions={<Badge color={connected ? 'var(--ok)' : 'var(--bad)'}>{connected ? 'Live' : 'Terputus'}</Badge>}>
            {nodes.length === 0 ? (
              <Empty title="Belum ada agent aktif">Aktifkan agent di halaman Agents & Models agar Takt bisa mendelegasikan task.</Empty>
            ) : (
              <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={summary} className="block">
                {nodes.map(({ a, run, x, y }) => (
                  <line key={`e-${a.id}`} x1={CX} y1={CY} x2={x} y2={y} style={{ stroke: agentColor(a.id) }} strokeWidth={run ? 2 : 1} strokeDasharray={run ? undefined : '6 5'} opacity={run ? 0.95 : 0.55} />
                ))}
                {nodes
                  .filter((n) => n.run)
                  .map(({ a, run, x, y }) => {
                    const mx = (CX + x) / 2;
                    const my = (CY + y) / 2;
                    return (
                      <g key={`l-${a.id}`}>
                        <rect x={mx - 34} y={my - 10} width={68} height={20} rx={5} style={{ fill: 'var(--panel)', stroke: agentColor(a.id) }} />
                        <text x={mx} y={my + 4} textAnchor="middle" fontSize={10} fontWeight={600} style={{ fill: agentColor(a.id) }}>
                          {run.taskKey}
                        </text>
                      </g>
                    );
                  })}
                <circle cx={CX} cy={CY} r={53} strokeWidth={2} style={{ fill: 'color-mix(in srgb, var(--accent) 17%, var(--panel))', stroke: 'var(--accent)' }} />
                <text x={CX} y={CY - 3} textAnchor="middle" fontSize={16} fontWeight={700} style={{ fill: 'var(--accent-strong)' }}>
                  TAKT
                </text>
                <text x={CX} y={CY + 16} textAnchor="middle" fontSize={11} style={{ fill: 'var(--accent)' }}>
                  Orchestrator
                </text>
                {nodes.map(({ a, state, blocked, x, y }) => (
                  <g key={a.id} opacity={a.health === 'offline' ? 0.55 : 1}>
                    <rect x={x - 66} y={y - 25} width={132} height={50} rx={9} style={{ fill: 'var(--panel-2)', stroke: agentColor(a.id) }} />
                    <text x={x} y={y - 3} textAnchor="middle" fontSize={12.5} fontWeight={700} style={{ fill: 'var(--text)' }}>
                      {shortName(a.name)}
                    </text>
                    <text x={x} y={y + 14} textAnchor="middle" fontSize={10.5} style={{ fill: blocked ? 'var(--bad)' : agentColor(a.id) }}>
                      {state}
                    </text>
                  </g>
                ))}
              </svg>
            )}
            {nodes.length > 0 && (
              <ul className="mt-2 sm:hidden" aria-label="Status agent">
                {nodes.map(({ a, state, blocked }) => (
                  <li key={a.id}>
                    <ListRow className="py-2">
                      <AgentMark id={a.id} name={a.name} />
                      <RowText title={shortName(a.name)} />
                      <span className="text-[11px]" style={{ color: blocked ? 'var(--bad)' : agentColor(a.id) }}>
                        {state}
                      </span>
                    </ListRow>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <Panel title={`Delegasi aktif (${runs.length})`}>
            {runs.length === 0 ? (
              <p className="text-xs text-muted">Tidak ada sesi berjalan. Saat scheduler memberi lease, garis ke agent berubah tegas dan task muncul di sini.</p>
            ) : (
              runs.map((r: any) => (
                <ListRow key={r.runId}>
                  <AgentMark id={r.agentId} />
                  <RowText
                    title={
                      <>
                        Takt <Icon name="arrow" className="inline size-3 text-muted" /> {r.agentId} · {r.taskKey}
                      </>
                    }
                    sub={`${roleLabel(r.role)} · ${r.title}${(touches.get(`task:${r.taskId}`) ?? []).length ? ` · ${touches.get(`task:${r.taskId}`)!.join(', ')}` : ''}`}
                  />
                  <LinkButton href={`/tasks/${r.taskId}`} icon="chev">
                    Periksa
                  </LinkButton>
                </ListRow>
              ))
            )}
          </Panel>
        </div>
        <Panel title="Aliran delegasi" className="self-start">
          <ActivityStream events={events} empty="Belum ada delegasi sejak data terakhir. Lease, handover, dan hasil agent muncul di sini." className="max-h-[560px]" />
        </Panel>
      </div>
    </div>
  );
}
