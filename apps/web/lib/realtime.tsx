'use client';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import { api } from './api';

export interface HwEvent {
  sequence: number;
  type: string;
  occurredAt: string;
  projectId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  workerId?: string | null;
  payload: Record<string, any>;
  /** Filled by /events/recent only: the run's agent and the task key, so ended runs stay attributed. */
  agentId?: string | null;
  taskKey?: string | null;
}

type Listener = (e: HwEvent) => void;

interface RealtimeCtx {
  connected: boolean;
  snapshot: any | null;
  latest: number;
  resyncTick: number;
  subscribe: (l: Listener) => () => void;
  recent: HwEvent[];
}

const Ctx = createContext<RealtimeCtx>({ connected: false, snapshot: null, latest: 0, resyncTick: 0, subscribe: () => () => undefined, recent: [] });

function socketUrl() {
  const port = process.env.NEXT_PUBLIC_HW_API_PORT ?? '4310';
  const explicit = process.env.NEXT_PUBLIC_HW_WS_URL;
  if (explicit) return explicit;
  return `${location.protocol}//${location.hostname}:${port}`;
}

/**
 * Snapshot + delta realtime (PRD §10): on (re)connect the client sends its last sequence; the server
 * replays the gap or signals a resync; events are deduplicated by sequence.
 */
export function RealtimeProvider({ children }: { children: React.ReactNode }) {
  const [connected, setConnected] = useState(false);
  const [snapshot, setSnapshot] = useState<any | null>(null);
  const [latest, setLatest] = useState(0);
  const [resyncTick, setResyncTick] = useState(0);
  const [recent, setRecent] = useState<HwEvent[]>([]);
  const listeners = useRef(new Set<Listener>());
  const lastSeq = useRef(0);
  const snapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshSnapshot = useCallback(() => {
    if (snapTimer.current) return;
    snapTimer.current = setTimeout(async () => {
      snapTimer.current = null;
      try {
        setSnapshot(await api('/mission'));
      } catch {
        /* keep previous */
      }
    }, 1200);
  }, []);

  const deliver = useCallback(
    (e: HwEvent) => {
      if (e.sequence <= lastSeq.current) return;
      lastSeq.current = e.sequence;
      setLatest(e.sequence);
      setRecent((r) => [e, ...r].slice(0, 200));
      for (const l of listeners.current) {
        try {
          l(e);
        } catch {
          /* listener errors must not break delivery */
        }
      }
      if (!e.type.startsWith('worker.heartbeat')) refreshSnapshot();
    },
    [refreshSnapshot],
  );

  useEffect(() => {
    const socket: Socket = io(socketUrl(), { path: '/socket.io', withCredentials: true, transports: ['websocket', 'polling'] });
    let tries = 0;
    const sync = () =>
      socket.emit('subscribe', { cursor: lastSeq.current }, (ack: any) => {
        if (!ack?.ok) {
          if (++tries <= 3) setTimeout(sync, 800 * tries);
          return;
        }
        tries = 0;
        setSnapshot(ack.snapshot);
        if (ack.resync || !lastSeq.current) {
          lastSeq.current = Number(ack.latest ?? 0);
          setLatest(lastSeq.current);
          setResyncTick((t) => t + 1);
        } else for (const e of ack.events ?? []) deliver({ ...e, sequence: Number(e.sequence) });
      });
    socket.on('connect', () => {
      setConnected(true);
      sync();
    });
    socket.on('disconnect', () => setConnected(false));
    socket.on('event', (e: HwEvent) => deliver({ ...e, sequence: Number(e.sequence) }));
    socket.on('auth_error', () => setConnected(false));
    return () => {
      socket.disconnect();
    };
  }, [deliver]);

  const subscribe = useCallback((l: Listener) => {
    listeners.current.add(l);
    return () => {
      listeners.current.delete(l);
    };
  }, []);

  return <Ctx.Provider value={{ connected, snapshot, latest, resyncTick, subscribe, recent }}>{children}</Ctx.Provider>;
}

export const useRealtime = () => useContext(Ctx);

export function useEvents(handler: Listener, deps: unknown[] = []) {
  const { subscribe } = useRealtime();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => subscribe(handler), [subscribe, ...deps]);
}
