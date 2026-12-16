'use client';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useApi } from '@/lib/hooks';
import { QuestionCard } from '@/components/question';
import { Empty, ErrorBox, Loading, PageHeader, Tabs, cx } from '@/components/ui';

type Filter = 'all' | 'approval' | 'clarification' | 'escalation';
const match = (f: Filter, kind: string) => f === 'all' || (f === 'approval' && kind.startsWith('approval_')) || (f === 'clarification' && ['clarification', 'scope_change'].includes(kind)) || (f === 'escalation' && kind === 'escalation');

function Inbox() {
  const sp = useSearchParams();
  const focus = sp.get('q');
  const { data, error, loading, reload } = useApi<any[]>('/inbox', { live: (e) => e.type.startsWith('question.') || e.type === 'approval.decided' || e.type === 'agent.question' || e.type === 'plan.created' });
  const [filter, setFilter] = useState<Filter>('all');

  useEffect(() => {
    if (focus && data) document.getElementById(`q-${focus}`)?.scrollIntoView({ block: 'start' });
  }, [focus, data]);

  if (loading && !data) return <Loading what="inbox" />;
  const list = data ?? [];
  const items = list.filter((q) => match(filter, q.kind));

  return (
    <div>
      <PageHeader title="Need Response" subtitle="Pertanyaan agent, approval plan/desain, izin, dan eskalasi. Task kembali ke stage asal setelah semua pertanyaan blocking terjawab." />
      <ErrorBox error={error} onRetry={reload} />
      <Tabs
        value={filter}
        onChange={setFilter}
        tabs={[
          { id: 'all', label: 'Semua', count: list.length },
          { id: 'approval', label: 'Approval', count: list.filter((q) => match('approval', q.kind)).length },
          { id: 'clarification', label: 'Klarifikasi', count: list.filter((q) => match('clarification', q.kind)).length },
          { id: 'escalation', label: 'Eskalasi', count: list.filter((q) => match('escalation', q.kind)).length },
        ]}
      />
      {items.length === 0 ? (
        <Empty title={list.length ? 'Tidak ada item di filter ini' : 'Inbox kosong'}>Item baru muncul otomatis saat agent bertanya atau plan/desain siap disetujui.</Empty>
      ) : (
        <div className="grid items-start gap-3.5 xl:grid-cols-2">
          {items.map((q) => (
            <div key={q.id} id={`q-${q.id}`} className={cx('min-w-0 rounded-lg', focus === q.id && 'ring-2 ring-accent', (q.kind === 'approval_design' || q.kind === 'approval_plan') && 'xl:col-span-2')}>
              <QuestionCard q={q} task={q.task} onDone={reload} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function InboxPage() {
  return (
    <Suspense>
      <Inbox />
    </Suspense>
  );
}
