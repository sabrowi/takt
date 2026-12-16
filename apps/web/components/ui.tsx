'use client';
import clsx from 'clsx';
import { twMerge } from 'tailwind-merge';
import Link from 'next/link';
import { forwardRef, useEffect, useRef, useState } from 'react';
import { Icon, type IconName } from './icons';
import { agentColor, agentInitials } from '@/lib/palette';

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
        'inline-flex items-center justify-center gap-[7px] rounded-md border font-semibold whitespace-nowrap transition-[filter,background-color,border-color] disabled:opacity-45 disabled:cursor-not-allowed',
        size === 'sm' ? 'h-7 px-2.5 text-[11px]' : 'h-8 px-[11px] text-xs',
        variant === 'primary' && 'bg-accent text-accent-ink border-accent hover:brightness-110',
        variant === 'default' && 'bg-panel border-line-strong text-text hover:brightness-125',
        variant === 'ghost' && 'border-transparent bg-transparent text-muted hover:text-text hover:bg-panel-2',
        variant === 'danger' && 'bg-panel border-line-strong text-bad hover:bg-bad/10',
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
const TONE_VAR: Record<Tone, string> = { neutral: 'var(--muted)', ok: 'var(--ok)', warn: 'var(--warn)', bad: 'var(--bad)', info: 'var(--info)', accent: 'var(--accent)' };

/** Tinted label; `color` (any CSS color or var) wins over `tone`. */
export function Badge({ tone = 'neutral', color, children, className, title }: { tone?: Tone; color?: string; children: React.ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={cx('tag', className)} style={{ '--c': color ?? TONE_VAR[tone] } as React.CSSProperties}>
      {children}
    </span>
  );
}

/** Colored dot for a real state (stage, live connection, project color). */
export function Dot({ color, className, title }: { color: string; className?: string; title?: string }) {
  return <span className={cx('dot', className)} style={{ '--c': color } as React.CSSProperties} title={title} aria-hidden={title ? undefined : true} />;
}

/** Square agent mark (T = Takt, C = Claude Code, X = Codex, H = Hermes). */
export function AgentMark({ id, name, className }: { id?: string | null; name?: string | null; className?: string }) {
  const c = agentColor(id);
  return (
    <span
      aria-hidden
      className={cx('grid size-[19px] shrink-0 place-items-center rounded-[5px] text-[10px] font-extrabold', className)}
      style={{ color: c, background: `color-mix(in srgb, ${c} 15%, transparent)` }}
    >
      {agentInitials(id, name)}
    </span>
  );
}

/** Stat card: label + icon on top, one real number, a short qualifier. */
export function Stat({ label, value, sub, icon, color }: { label: string; value: React.ReactNode; sub?: React.ReactNode; icon?: IconName; color?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-line bg-panel px-[15px] py-[13px]">
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted">
        <span className="truncate">{label}</span>
        {icon && <Icon name={icon} />}
      </div>
      <strong className="text-[26px] leading-[1.1] font-[650] tracking-[-1px]" style={color ? { color } : undefined}>
        {value}
      </strong>
      {sub && <small className="text-[11px] text-muted">{sub}</small>}
    </div>
  );
}

export function StatGrid({ children, cols = 4 }: { children: React.ReactNode; cols?: 3 | 4 }) {
  return <div className={cx('mb-6 grid grid-cols-2 gap-2 sm:gap-3', cols === 4 ? 'lg:grid-cols-4' : 'lg:grid-cols-3')}>{children}</div>;
}

export function Panel({ title, actions, children, className, bodyClass }: { title?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; className?: string; bodyClass?: string }) {
  return (
    <section className={cx('min-w-0 rounded-lg border border-line bg-panel', className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 pt-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold tracking-[-0.2px]">{title}</h2>
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        </header>
      )}
      <div className={cx('overflow-x-auto p-4', (title || actions) && 'pt-3', bodyClass)}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: React.ReactNode; subtitle?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
      <div className="min-w-0">
        <h1 className="mb-1.5 text-[22px] leading-tight font-[680] tracking-[-0.9px] sm:text-[25px]">{title}</h1>
        {subtitle && <p className="max-w-3xl text-xs text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Field({ label, hint, children, className }: { label: string; hint?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <label className={cx('flex flex-col gap-1.5 text-[13px]', className)}>
      <span className="text-[11px] font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </label>
  );
}

const inputCls = 'h-8 w-full rounded-[6px] border border-line bg-bg px-2.5 text-[13px] text-text placeholder:text-muted/80 focus:border-accent focus:outline-none';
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
    <div role="tablist" className="mb-[18px] flex gap-[17px] overflow-x-auto border-b border-line scroll-thin">
      {tabs.map((t) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={value === t.id}
          onClick={() => onChange(t.id)}
          className={cx('-mb-px border-b-2 px-px pt-[9px] pb-[11px] text-xs font-semibold whitespace-nowrap', value === t.id ? 'border-accent text-accent' : 'border-transparent text-muted hover:text-text')}
        >
          {t.label}
          {t.count ? <span className="ml-1.5 rounded-[4px] bg-panel-2 px-1.5 text-[10px] text-muted">{t.count}</span> : null}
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
      className={cx('m-auto max-h-[92vh] w-[calc(100%-2rem)] rounded-xl border border-line-strong bg-panel p-0 text-text shadow-2xl backdrop:bg-[#06070ab0]', wide ? 'max-w-4xl' : 'max-w-[510px]')}
    >
      <header className="flex items-center justify-between px-[22px] pt-5 pb-1">
        <h2 className="text-[19px] font-semibold tracking-[-0.4px]">{title}</h2>
        <button aria-label="Tutup" className="grid size-8 place-items-center rounded-md text-muted hover:bg-panel-2 hover:text-text" onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>
      <div className="max-h-[calc(92vh-60px)] overflow-y-auto px-[22px] pt-3 pb-[22px]">{open ? children : null}</div>
    </dialog>
  );
}

export function Empty({ title, children, action }: { title: string; children?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-line px-4 py-6 text-center">
      <p className="text-[13px] font-medium">{title}</p>
      {children && <p className="mx-auto mt-1 max-w-md text-xs text-muted">{children}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

/** A navigation link styled as a button (reference .btn): use for "Buka board", "Periksa", page-header jumps. */
export function LinkButton({ href, children, icon, primary, className, title }: { href: string; children?: React.ReactNode; icon?: IconName; primary?: boolean; className?: string; title?: string }) {
  return (
    <Link
      href={href}
      title={title}
      className={cx(
        'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-[11px] text-xs font-semibold whitespace-nowrap',
        primary ? 'bg-accent text-accent-ink hover:bg-accent-strong' : 'border border-line-strong bg-panel hover:bg-panel-2',
        className,
      )}
    >
      {icon && <Icon name={icon} />}
      {children}
    </Link>
  );
}

/** One row of a panel list (reference .listrow): leading mark, growing text block, trailing action. */
export function ListRow({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cx('flex min-w-0 items-center gap-2.5 border-b border-line py-3 last:border-b-0', className)}>{children}</div>;
}
export function RowText({ title, sub, children }: { title: React.ReactNode; sub?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="min-w-0 flex-1">
      <strong className="block truncate text-xs font-semibold">{title}</strong>
      {sub && <small className="block truncate text-[11px] text-muted">{sub}</small>}
      {children}
    </div>
  );
}

/** Tinted callout for a real condition (quota blocked, no worker online). Always carries text, never color alone. */
export function Notice({ tone = 'warn', children, className }: { tone?: 'warn' | 'bad' | 'info' | 'ok'; children: React.ReactNode; className?: string }) {
  const c = `var(--${tone})`;
  return (
    <div className={cx('rounded-lg border px-3 py-2.5 text-xs', className)} style={{ color: c, borderColor: `color-mix(in srgb, ${c} 35%, transparent)`, background: `color-mix(in srgb, ${c} 9%, transparent)` }}>
      {children}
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

export const tableCls = 'w-full text-xs [&_th]:px-3 [&_th]:py-3 [&_th]:text-left [&_th]:text-[10px] [&_th]:font-semibold [&_th]:uppercase [&_th]:tracking-[0.6px] [&_th]:text-muted [&_td]:px-3 [&_td]:py-3 [&_td]:border-t [&_td]:border-line [&_td]:align-top';

export function Mono({ children, className }: { children: React.ReactNode; className?: string }) {
  return <code className={cx('rounded-sm bg-code px-1 py-px font-mono text-[12px]', className)}>{children}</code>;
}

export function ProgressBar({ value, max, tone = 'accent' }: { value: number; max: number; tone?: 'accent' | 'ok' | 'warn' | 'bad' }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return (
    <div className="h-[5px] w-full overflow-hidden rounded-full bg-line-strong" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className={cx('h-full rounded-full', tone === 'accent' && 'bg-accent', tone === 'ok' && 'bg-ok', tone === 'warn' && 'bg-warn', tone === 'bad' && 'bg-bad')} style={{ width: `${pct}%` }} />
    </div>
  );
}
