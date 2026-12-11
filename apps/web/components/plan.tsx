'use client';
import { Badge, Mono } from './ui';

function List({ title, items, ordered }: { title: string; items?: string[]; ordered?: boolean }) {
  if (!items?.length) return null;
  const Tag = ordered ? 'ol' : 'ul';
  return (
    <div>
      <h4 className="mb-1 text-xs font-semibold text-muted">{title}</h4>
      <Tag className={`space-y-0.5 pl-5 text-[13px] ${ordered ? 'list-decimal' : 'list-disc'}`}>
        {items.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </Tag>
    </div>
  );
}

export function PlanView({ plan }: { plan: any }) {
  const c = plan?.content ?? plan ?? {};
  return (
    <div className="space-y-3">
      {plan?.version && (
        <div className="flex items-center gap-2 text-xs text-muted">
          Plan v{plan.version} <Badge tone={plan.status === 'approved' ? 'ok' : plan.status === 'pending_approval' ? 'warn' : 'neutral'}>{plan.status}</Badge>
        </div>
      )}
      {c.objective && <p className="text-[13px] leading-5">{c.objective}</p>}
      <div className="grid gap-3 md:grid-cols-2">
        <List title="Scope" items={c.scope} />
        <List title="Non-goals" items={c.nonGoals} />
      </div>
      <List title="Langkah" items={c.steps} ordered />
      <List title="Acceptance criteria" items={c.acceptanceCriteria} />
      {c.affectedFiles?.length > 0 && (
        <div>
          <h4 className="mb-1 text-xs font-semibold text-muted">File/modul terdampak</h4>
          <div className="flex flex-wrap gap-1">
            {c.affectedFiles.map((f: string) => (
              <Mono key={f}>{f}</Mono>
            ))}
          </div>
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        <List title="Risiko" items={c.risks} />
        <List title="Dependency" items={c.dependencies} />
      </div>
      {c.testStrategy && (
        <div>
          <h4 className="mb-1 text-xs font-semibold text-muted">Strategi test</h4>
          <p className="text-[13px]">{c.testStrategy}</p>
        </div>
      )}
      {c.deploymentNotes && (
        <div>
          <h4 className="mb-1 text-xs font-semibold text-muted">Catatan deployment</h4>
          <p className="text-[13px]">{c.deploymentNotes}</p>
        </div>
      )}
      {c.repoBreakdown?.length > 0 && (
        <div>
          <h4 className="mb-1 text-xs font-semibold text-muted">Breakdown per repository</h4>
          <ul className="space-y-1 text-[13px]">
            {c.repoBreakdown.map((r: any) => (
              <li key={r.repo}>
                <Mono>{r.repo}</Mono> {r.summary}
                {r.dependsOn?.length ? <span className="text-muted"> — setelah {r.dependsOn.join(', ')}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      )}
      {c.questions?.length > 0 && (
        <div>
          <h4 className="mb-1 text-xs font-semibold text-muted">Pertanyaan planner</h4>
          <ul className="space-y-1 text-[13px]">
            {c.questions.map((q: any, i: number) => (
              <li key={i}>
                {q.blocking ? <Badge tone="warn">blocking</Badge> : <Badge>non-blocking</Badge>} {q.question}
              </li>
            ))}
          </ul>
        </div>
      )}
      {plan?.feedback && <p className="rounded-md border border-line bg-panel-2 p-2 text-xs text-muted">Feedback: {plan.feedback}</p>}
    </div>
  );
}
