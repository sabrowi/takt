'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { HwEvent, useRealtime } from './realtime';

/**
 * Fetch a resource and keep it fresh: refetches when a matching realtime event arrives (debounced) and
 * after a resync. `live` decides which events are relevant; `true` means any event.
 */
export function useApi<T = any>(path: string | null, opts: { live?: boolean | ((e: HwEvent) => boolean); debounceMs?: number } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(!!path);
  const { subscribe, resyncTick } = useRealtime();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveRef = useRef(opts.live);
  liveRef.current = opts.live;

  const load = useCallback(async () => {
    if (!path) return;
    try {
      const d = await api<T>(path);
      setData(d);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    setLoading(!!path);
    void load();
  }, [load, resyncTick, path]);

  useEffect(() => {
    if (!opts.live) return;
    return subscribe((e) => {
      const live = liveRef.current;
      if (!live) return;
      if (typeof live === 'function' && !live(e)) return;
      if (e.type === 'worker.heartbeat') return;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void load(), opts.debounceMs ?? 700);
    });
  }, [subscribe, load, opts.live, opts.debounceMs]);

  return { data, error, loading, reload: load, setData };
}

export function useLocalStorage<T>(key: string, initial: T) {
  const [v, setV] = useState<T>(initial);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw) setV(JSON.parse(raw));
    } catch {
      /* ignore */
    }
  }, [key]);
  const set = useCallback(
    (nv: T) => {
      setV(nv);
      try {
        localStorage.setItem(key, JSON.stringify(nv));
      } catch {
        /* ignore */
      }
    },
    [key],
  );
  return [v, set] as const;
}
