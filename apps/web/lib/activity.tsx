'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { HwEvent, useEvents, useRealtime } from './realtime';
import { describeEvent } from './format';
import { agentColor } from './palette';
import { cx } from '@/components/ui';

/** Event types that only refresh counters; they would drown the stream. */
const QUIET = new Set(['worker.heartbeat', 'agent.usage', 'quota.observed', 'agent.activity.unknown']);
const isLoud = (e: HwEvent) => !QUIET.has(e.type) && !e.type.startsWith('worker.heartbeat');

/**
 * The recent normalized events, newest first: a backlog read once from /events/recent (server leaves out
 * heartbeats), then live deltas from the socket. Deduplicated by sequence, so a reconnect replay never
 * shows a line twice. `types` narrows both the backlog and the live feed.
 */
export function useActivityLog(limit = 60, types?: string[]) {
  const { connected } = useRealtime();
  const [events, setEvents] = useState<HwEvent[]>([]);
  const loaded = useRef(false);
  const only = useRef(types ? new Set(types) : null);

  const merge = (incoming: HwEvent[]) =>
    setEvents((cur) => {
      const seen = new Set(cur.map((e) => e.sequence));
      const add = incoming.filter((e) => !seen.has(e.sequence) && isLoud(e) && (!only.current || only.current.has(e.type)));
      if (!add.length) return cur;
      return [...add, ...cur].sort((a, b) => b.sequence - a.sequence).slice(0, limit);
    });

  useEffect(() => {
    if (!connected || loaded.current) return;
    loaded.current = true;
    const q = new URLSearchParams({ limit: String(limit) });
    if (types?.length) q.set('types', types.join(','));
    api<{ events: HwEvent[] }>(`/events/recent?${q}`)
      .then((r) => merge((r.events ?? []).map((e) => ({ ...e, sequence: Number(e.sequence) }))))
      .catch(() => {
        loaded.current = false;
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  useEvents((e) => merge([e]));
  return events;
}

/**
 * runId → agentId and taskId → key for every run seen in a snapshot while the page is open. The maps only
 * grow, so a live event that lands after its run ended is still attributed to the right agent.
 */
export function useRunIndex() {
  const { snapshot } = useRealtime();
  const ref = useRef({ agents: new Map<string, string>(), keys: new Map<string, string>() });
  return useMemo(() => {
    for (const r of snapshot?.activeRuns ?? []) {
      if (r.agentId) ref.current.agents.set(r.runId, r.agentId);
      ref.current.keys.set(r.taskId, r.taskKey);
    }
    return { agents: new Map(ref.current.agents), keys: new Map(ref.current.keys) };
  }, [snapshot]);
}

/** Who a line belongs to: the agent named in the payload or holding the run, else the platform part that emitted it. */
export function eventActor(e: HwEvent, runAgent: Map<string, string>) {
  const p = e.payload ?? {};
  if (typeof p.agentId === 'string' && p.agentId) return p.agentId;
  if (e.agentId) return e.agentId;
  if (e.runId && runAgent.has(e.runId)) return runAgent.get(e.runId)!;
  if (e.runId && e.type.startsWith('agent.')) return 'agent';
  if (e.type.startsWith('mr.')) return 'gitlab';
  if (e.type.startsWith('worker.')) return 'worker';
  if (e.type.startsWith('quota.')) return 'quota';
  if (e.type.startsWith('test.')) return 'test';
  return 'takt';
}

/**
 * Terminal-style stream (reference "Activity stream"): time, actor in its agent color, description.
 * Lines are real events; an empty stream says so instead of inventing activity.
 */
export function ActivityStream({ events, empty = 'Belum ada event. Aktivitas agent muncul di sini secara langsung.', className, taskKeys }: { events: HwEvent[]; empty?: string; className?: string; taskKeys?: Map<string, string> }) {
  const { agents: runAgent, keys: seenKeys } = useRunIndex();
  const keys = useMemo(() => new Map<string, string>([...(taskKeys ?? []), ...seenKeys]), [seenKeys, taskKeys]);
  return (
    <ol className={cx('max-h-[360px] overflow-y-auto rounded-md border border-line bg-terminal px-3 py-2.5 font-mono text-[11px] leading-[1.9] text-muted scroll-thin', className)} aria-live="polite" aria-label="Aliran aktivitas">
      {events.length === 0 && <li className="py-2 text-center font-sans">{empty}</li>}
      {events.map((e) => {
        const actor = eventActor(e, runAgent);
        const key = e.taskKey ?? (e.taskId ? keys.get(e.taskId) : undefined);
        const text = describeEvent(e);
        return (
          <li key={e.sequence} className="flex min-w-0 gap-3" title={`${key ? `${key} · ` : ''}${text}`}>
            <span className="shrink-0 tabular-nums">{new Date(e.occurredAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
            <span className="w-[86px] shrink-0 truncate" style={{ color: ['gitlab', 'worker', 'quota', 'test', 'agent'].includes(actor) ? 'var(--muted)' : agentColor(actor) }}>
              {actor}
            </span>
            <span className={cx('min-w-0 truncate', e.type === 'agent.failed' || e.type === 'mr.failed' ? 'text-bad' : 'text-text/80')}>
              {key && <span className="text-muted">{key} </span>}
              {text}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
