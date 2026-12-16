'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { TaskDetail } from './task-detail';

/** Board drawer state, mirrored in `?task=` so a drawer view can be shared or reloaded. */
export function useTaskDrawer() {
  const [taskId, setTaskId] = useState<string | null>(null);
  useEffect(() => setTaskId(new URLSearchParams(window.location.search).get('task')), []);
  const write = (id: string | null) => {
    const u = new URL(window.location.href);
    if (id) {
      if (u.searchParams.get('task') !== id) u.searchParams.delete('taskTab');
      u.searchParams.set('task', id);
    } else {
      u.searchParams.delete('task');
      u.searchParams.delete('taskTab');
    }
    window.history.replaceState(null, '', u.toString());
  };
  const open = useCallback((id: string) => {
    setTaskId(id);
    write(id);
  }, []);
  const close = useCallback(() => {
    setTaskId(null);
    write(null);
  }, []);
  return { taskId, open, close };
}

/** Right-side task drawer from the reference: modal dialog, Escape or backdrop click closes, focus returns to the card. */
export function TaskDrawer({ taskId, onClose }: { taskId: string | null; onClose: () => void }) {
  const panel = useRef<HTMLElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!taskId) return;
    returnTo.current = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'Tab' && panel.current) {
        // keep keyboard focus inside the dialog
        const f = panel.current.querySelectorAll<HTMLElement>('a[href],button:not([disabled]),input,select,textarea,[tabindex]:not([tabindex="-1"])');
        if (!f.length) return;
        const first = f[0];
        const last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    // focus the close button once the detail has rendered
    const t = setTimeout(() => (panel.current?.querySelector<HTMLElement>('[data-autofocus]') ?? panel.current)?.focus(), 60);
    return () => {
      clearTimeout(t);
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
      returnTo.current?.focus?.();
    };
  }, [taskId, onClose]);

  if (!taskId) return null;
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-[#06070ab0]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Detail task" className="h-full w-full max-w-[780px] overflow-y-auto border-l border-line-strong bg-bg px-4 py-5 shadow-[-14px_0_60px_#0006] outline-none sm:px-6">
        <TaskDetail id={taskId} onClose={onClose} />
      </aside>
    </div>
  );
}
