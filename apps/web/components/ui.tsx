'use client';
import clsx from 'clsx';
import { twMerge } from 'tailwind-merge';
import { forwardRef, useEffect, useRef, useState } from 'react';

/** clsx + tailwind-merge: later classes (from callers) override conflicting base utilities such as w-full. */
export const cx = (...a: Parameters<typeof clsx>) => twMerge(clsx(...a));

type BtnVariant = 'primary' | 'default' | 'ghost' | 'danger';
export const Button = forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: 'sm' | 'md'; busy?: boolean }>(function Button(
  { variant = 'default', size = 'md', busy, className, children, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      disabled={disabled || busy}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-md border font-medium whitespace-nowrap transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
        size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8 px-3 text-[13px]',
        variant === 'primary' && 'bg-accent text-accent-ink border-transparent hover:brightness-110',
        variant === 'default' && 'bg-panel-2 border-line text-text hover:border-muted',
        variant === 'ghost' && 'border-transparent text-muted hover:text-text hover:bg-panel-2',
        variant === 'danger' && 'border-bad/50 text-bad hover:bg-bad/10',
        className,
      )}
      {...rest}
    >
      {busy ? <Spinner /> : null}
      {children}
    </button>
  );
});

export function Spinner({ className }: { className?: string }) {
  return <span aria-hidden className={cx('inline-block size-3 rounded-full border-2 border-current border-r-transparent animate-spin', className)} />;
}

export type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'info' | 'accent';
export function Badge({ tone = 'neutral', children, className, title }: { tone?: Tone; children: React.ReactNode; className?: string; title?: string }) {
  return (
    <span
      title={title}
      className={cx(
        'inline-flex items-center gap-1 rounded-sm border px-1.5 py-px text-[11px] font-medium leading-4 whitespace-nowrap',
        tone === 'neutral' && 'border-line text-muted',
        tone === 'ok' && 'border-ok/40 text-ok bg-ok/10',
        tone === 'warn' && 'border-warn/40 text-warn bg-warn/10',
        tone === 'bad' && 'border-bad/40 text-bad bg-bad/10',
        tone === 'info' && 'border-info/40 text-info bg-info/10',
        tone === 'accent' && 'border-accent/50 text-accent bg-accent/10',
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Panel({ title, actions, children, className, bodyClass }: { title?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; className?: string; bodyClass?: string }) {
  return (
    <section className={cx('min-w-0 rounded-md border border-line bg-panel', className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line px-3 py-2">
          <h2 className="text-[13px] font-semibold">{title}</h2>
          <div className="flex items-center gap-2">{actions}</div>
        </header>
      )}
      <div className={cx('overflow-x-auto p-3', bodyClass)}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: React.ReactNode; subtitle?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-lg font-semibold">{title}</h1>
        {subtitle && <p className="mt-0.5 text-[13px] text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Field({ label, hint, children, className }: { label: string; hint?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <label className={cx('flex flex-col gap-1 text-[13px]', className)}>
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </label>
  );
}

const inputCls = 'h-8 w-full rounded-md border border-line bg-bg px-2 text-[13px] text-text placeholder:text-muted/70 focus:border-accent focus:outline-none';
export const Input = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  return <input ref={ref} className={cx(inputCls, className)} {...rest} />;
});
export const Textarea = forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...rest }, ref) {
  return <textarea ref={ref} className={cx(inputCls, 'h-auto min-h-20 py-1.5 leading-5', className)} {...rest} />;
});
export function Select({ className, children, ...rest }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={cx(inputCls, 'pr-6', className)} {...rest}>
      {children}
    </select>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <label className={cx('inline-flex items-center gap-2 text-[13px]', disabled && 'opacity-50')}>
      <input type="checkbox" className="size-4 accent-[var(--accent)]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: Array<{ id: T; label: React.ReactNode; count?: number | null }>; value: T; onChange: (v: T) => void }) {
  return (
    <div role="tablist" className="mb-3 flex gap-1 overflow-x-auto border-b border-line scroll-thin">
      {tabs.map((t) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={value === t.id}
          onClick={() => onChange(t.id)}
          className={cx('-mb-px border-b-2 px-3 py-1.5 text-[13px] whitespace-nowrap', value === t.id ? 'border-accent text-text font-medium' : 'border-transparent text-muted hover:text-text')}
        >
          {t.label}
          {t.count ? <span className="ml-1.5 rounded-sm bg-panel-2 px-1 text-[11px] text-muted">{t.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function Modal({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: string; children: React.ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onCancel={onClose}
      className={cx('m-auto max-h-[90vh] w-[calc(100%-2rem)] rounded-md border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/60', wide ? 'max-w-4xl' : 'max-w-lg')}
    >
      <header className="flex items-center justify-between border-b border-line px-4 py-2.5">
        <h2 className="text-sm font-semibold">{title}</h2>
        <button aria-label="Tutup" className="text-muted hover:text-text" onClick={onClose}>
          ✕
        </button>
      </header>
      <div className="max-h-[calc(90vh-48px)] overflow-y-auto p-4">{open ? children : null}</div>
    </dialog>
  );
}

export function Empty({ title, children, action }: { title: string; children?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="rounded-md border border-dashed border-line px-4 py-6 text-center">
      <p className="text-[13px] font-medium">{title}</p>
      {children && <p className="mx-auto mt-1 max-w-md text-xs text-muted">{children}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: string | null; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div role="alert" className="flex items-start justify-between gap-3 rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-[13px] text-bad">
      <span>{error}</span>
      {onRetry && (
        <button className="underline" onClick={onRetry}>
          Coba lagi
        </button>
      )}
    </div>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <div className="flex items-center gap-2 py-6 text-[13px] text-muted">
      <Spinner /> Memuat {what}…
    </div>
  );
}

/** Runs an async action with busy state and inline error. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      const r = await fn();
      // success with an empty body still counts as success for `&&` chains
      return (r ?? (true as unknown)) as T;
    } catch (e) {
      setError((e as Error).message);
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}

export function KV({ items }: { items: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-[13px]">
      {items.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words">{v ?? '-'}</dd>
        </div>
      ))}
    </dl>
  );
}

export const tableCls = 'w-full text-[13px] [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-medium [&_th]:text-muted [&_th]:border-b [&_th]:border-line [&_td]:px-2 [&_td]:py-1.5 [&_td]:border-b [&_td]:border-line/60 [&_td]:align-top';

export function Mono({ children, className }: { children: React.ReactNode; className?: string }) {
  return <code className={cx('rounded-sm bg-code px-1 py-px font-mono text-[12px]', className)}>{children}</code>;
}

export function ProgressBar({ value, max, tone = 'accent' }: { value: number; max: number; tone?: 'accent' | 'ok' | 'warn' | 'bad' }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-sm bg-panel-2" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className={cx('h-full', tone === 'accent' && 'bg-accent', tone === 'ok' && 'bg-ok', tone === 'warn' && 'bg-warn', tone === 'bad' && 'bg-bad')} style={{ width: `${pct}%` }} />
    </div>
  );
}
