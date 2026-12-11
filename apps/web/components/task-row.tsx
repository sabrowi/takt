'use client';
import Link from 'next/link';
import { Badge } from './ui';
import { ColumnBadge, ExecBadge, PriorityBadge, SubBadge, TypeBadge } from './status';
import { ago } from '@/lib/format';

export function TaskStates({ t }: { t: any }) {
  if (t.canceledAt || t.execState === 'canceled') return <Badge>dibatalkan</Badge>;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <ExecBadge state={t.execState} />
      <SubBadge sub={t.substatus} />
      {t.openQuestions > 0 && <Badge tone="warn">{t.openQuestions} pertanyaan</Badge>}
    </span>
  );
}

export function TaskTable({ tasks, showProject = true }: { tasks: any[]; showProject?: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px] [&_td]:border-b [&_td]:border-line/60 [&_td]:px-2 [&_td]:py-1.5 [&_td]:align-top [&_th]:border-b [&_th]:border-line [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-medium [&_th]:text-muted">
        <thead>
          <tr>
            <th>Task</th>
            {showProject && <th>Project</th>}
            <th>Kolom</th>
            <th>Status</th>
            <th>Agent terakhir</th>
            <th>MR</th>
            <th>Diperbarui</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((t) => (
            <tr key={t.id} className={t.canceledAt ? 'opacity-60' : ''}>
              <td className="max-w-md">
                <Link href={`/tasks/${t.id}`} className="font-medium hover:underline">
                  <span className="text-muted">{t.key}</span> {t.title}
                </Link>
                <div className="mt-0.5 flex items-center gap-1.5">
                  <TypeBadge type={t.type} />
                  <PriorityBadge priority={t.priority} />
                  {t.repositories?.map((r: any) => (
                    <span key={r.id} className="text-[11px] text-muted">
                      {r.name}
                    </span>
                  ))}
                </div>
              </td>
              {showProject && <td className="text-muted">{t.project?.key}</td>}
              <td>
                <ColumnBadge column={t.column} />
              </td>
              <td>
                <TaskStates t={t} />
              </td>
              <td className="text-muted">
                {t.lastRun ? (
                  <>
                    {t.lastRun.agentId}
                    {t.lastRun.modelId ? ` · ${t.lastRun.modelId}` : ''}
                  </>
                ) : (
                  '-'
                )}
              </td>
              <td>
                {t.mergeRequest ? (
                  <a href={t.mergeRequest.url} target="_blank" rel="noreferrer" className="text-info hover:underline">
                    {t.mergeRequest.ciStatus ?? t.mergeRequest.status}
                  </a>
                ) : (
                  <span className="text-muted">-</span>
                )}
              </td>
              <td className="whitespace-nowrap text-muted">{ago(t.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
