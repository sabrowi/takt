'use client';
import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { post } from '@/lib/api';
import { Button, ErrorBox, Field, Input } from '@/components/ui';

function LoginForm() {
  const router = useRouter();
  const sp = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post('/auth/login', { email, password });
      const next = sp.get('next');
      router.replace(next && next.startsWith('/') && !next.startsWith('//') ? next : '/');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-xl border border-line bg-panel p-6">
      <div className="flex items-center gap-2.5">
        <span aria-hidden className="grid size-[35px] place-items-center rounded-[10px] bg-accent text-[22px] font-extrabold text-accent-ink">T</span>
        <span>
          <strong className="block text-[15px] tracking-[-0.3px]">
            Takt<span className="text-accent">.</span>
          </strong>
          <small className="block text-[10px] tracking-[0.4px] text-muted uppercase">Engineering workspace</small>
        </span>
      </div>
      <div>
        <h1 className="text-[19px] font-[680] tracking-[-0.5px]">Masuk</h1>
        <p className="text-xs text-muted">Kelola task, agent, dan approval di workspace Anda.</p>
      </div>
      <Field label="Email">
        <Input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="email@example.com" />
      </Field>
      <Field label="Password">
        <Input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      <ErrorBox error={error} />
      <Button type="submit" variant="primary" busy={busy} className="w-full">
        Masuk
      </Button>
    </form>
  );
}

export default function LoginPage() {
  return (
    <main className="flex min-h-full items-center justify-center p-4">
      <Suspense>
        <LoginForm />
      </Suspense>
    </main>
  );
}
