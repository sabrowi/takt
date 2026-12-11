'use client';
import { useMemo } from 'react';
import { Background, Controls, MarkerType, ReactFlow, type Edge, type Node } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useApi } from '@/lib/hooks';
import { Empty, ErrorBox, Loading, PageHeader } from '@/components/ui';

const COL: Record<string, number> = { orchestrator: 0, worker: 0, agent: 1, task: 2, repository: 3, mcp: 3 };
const STATUS_COLOR: Record<string, string> = { busy: 'var(--accent)', running: 'var(--accent)', leased: 'var(--info)', idle: 'var(--muted)', online: 'var(--ok)', ok: 'var(--ok)', offline: 'var(--bad)' };

/** Network View (P1): who works on what right now — Hermes → agents → tasks → repositories / MCP servers. */
export default function NetworkPage() {
  const { data, error, loading, reload } = useApi<any>('/network', { live: (e) => ['run.leased', 'agent.started', 'agent.completed', 'agent.failed', 'agent.stopped', 'worker.status'].includes(e.type), debounceMs: 1500 });
  const { nodes, edges } = useMemo(() => {
    if (!data) return { nodes: [] as Node[], edges: [] as Edge[] };
    const rows: Record<number, number> = {};
    const nodes: Node[] = data.nodes.map((n: any) => {
      const col = n.type === 'worker' ? 0 : COL[n.type] ?? 2;
      const row = (rows[col] = (rows[col] ?? -1) + 1);
      const y = n.type === 'worker' ? 260 + row * 90 : row * 90;
      return {
        id: n.id,
        position: { x: col * 280, y },
        data: { label: `${n.label}${n.status ? ` · ${n.status}` : ''}` },
        style: { background: 'var(--panel)', color: 'var(--text)', border: `1px solid ${STATUS_COLOR[n.status] ?? 'var(--line)'}`, borderRadius: 6, fontSize: 12, width: 220 },
      };
    });
    const edges: Edge[] = data.edges.map((e: any) => ({ id: e.id, source: e.source, target: e.target, label: e.label ?? e.kind, animated: !!e.animated, markerEnd: { type: MarkerType.ArrowClosed }, style: { stroke: e.kind === 'blocks' ? 'var(--warn)' : 'var(--muted)' }, labelStyle: { fill: 'var(--muted)', fontSize: 10 }, labelBgStyle: { fill: 'var(--bg)' } }));
    return { nodes, edges };
  }, [data]);

  if (loading && !data) return <Loading what="graph" />;
  return (
    <div>
      <PageHeader title="Network View" subtitle="Graf live: orchestrator, agent, worker, task aktif, repository, dan MCP server yang dipakai sesi. Panah kuning = dependency antar task." />
      <ErrorBox error={error} onRetry={reload} />
      {data && data.nodes.length <= 1 ? (
        <Empty title="Graf kosong">Belum ada agent aktif.</Empty>
      ) : (
        <div className="h-[calc(100vh-180px)] rounded-md border border-line bg-panel">
          <ReactFlow nodes={nodes} edges={edges} fitView proOptions={{ hideAttribution: true }} nodesConnectable={false}>
            <Background gap={24} size={1} color="var(--line)" />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
      )}
    </div>
  );
}
