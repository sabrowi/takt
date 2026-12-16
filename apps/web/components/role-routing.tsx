'use client';
import { useEffect, useState } from 'react';
import { ROLES } from '@takt/shared';
import { put } from '@/lib/api';
import { Badge, Button, ErrorBox, Select, useAction } from './ui';
import { roleLabel } from './status';

type Entry = { agentId: string; modelId?: string | null };

function RoleRow({ role, entries, inherited, agents, save, editable }: { role: string; entries: Entry[]; inherited: Entry[] | null; agents: any[]; save: (e: Entry[]) => Promise<unknown>; editable: boolean }) {
  const [list, setList] = useState<Entry[]>(entries);
  const [agentId, setAgentId] = useState('');
  const [modelId, setModelId] = useState('');
  const act = useAction();
  useEffect(() => setList(entries), [entries]);
  const dirty = JSON.stringify(list) !== JSON.stringify(entries);
  const agent = agents.find((a) => a.id === agentId);
  const label = (e: Entry) => {
    const a = agents.find((x) => x.id === e.agentId);
    return `${a?.name ?? e.agentId}${e.modelId ? ` · ${e.modelId}` : ''}`;
  };
  const move = (i: number, d: -1 | 1) => {
    const n = [...list];
    const j = i + d;
    if (j < 0 || j >= n.length) return;
    [n[i], n[j]] = [n[j], n[i]];
    setList(n);
  };
  return (
    <div className="border-b border-line/60 py-2.5">
      <div className="mb-1 flex items-center justify-between">
        <span className="text-[13px] font-medium">{roleLabel(role)}</span>
        {dirty && editable && (
          <span className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => setList(entries)}>
              Batal
            </Button>
            <Button size="sm" variant="primary" busy={act.busy} onClick={() => act.run(() => save(list))}>
              Simpan
            </Button>
          </span>
        )}
      </div>
      {list.length === 0 && inherited && <p className="text-xs text-muted">Mengikuti routing global: {inherited.map(label).join(' → ') || (role === 'orchestrator' ? 'heuristik bawaan Takt' : 'kosong')}</p>}
      {list.length === 0 && !inherited && role === 'orchestrator' && <p className="text-xs text-muted">Memakai triage heuristik bawaan Takt (deterministik, tanpa LLM). Tambahkan agent jika ingin triage memakai AI.</p>}
      {list.length === 0 && !inherited && role !== 'orchestrator' && <p className="text-xs text-warn">Belum ada agent untuk role ini.</p>}
      <ol className="flex flex-wrap items-center gap-1.5">
        {list.map((e, i) => {
          const a = agents.find((x) => x.id === e.agentId);
          return (
            <li key={`${e.agentId}-${e.modelId}-${i}`} className="flex items-center gap-1 rounded-sm border border-line bg-panel-2 px-1.5 py-0.5 text-xs">
              <span className="text-muted">{i + 1}.</span> {label(e)}
              {a && !a.enabled && <Badge tone="warn">nonaktif</Badge>}
              {editable && (
                <>
                  <button aria-label="Naikkan" className="px-0.5 text-muted hover:text-text" onClick={() => move(i, -1)}>
                    ↑
                  </button>
                  <button aria-label="Turunkan" className="px-0.5 text-muted hover:text-text" onClick={() => move(i, 1)}>
                    ↓
                  </button>
                  <button aria-label="Hapus" className="px-0.5 text-muted hover:text-bad" onClick={() => setList(list.filter((_, j) => j !== i))}>
                    ✕
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ol>
      {editable && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <Select value={agentId} onChange={(e) => (setAgentId(e.target.value), setModelId(''))} className="h-7 w-44 text-xs" aria-label={`Agent untuk ${role}`}>
            <option value="">Tambah agent…</option>
            {agents
              .filter((a) => a.runtime !== 'hermes' || role === 'orchestrator')
              .map((a) => (
                <option key={a.id} value={a.id} disabled={!a.enabled}>
                  {a.name}
                  {a.enabled ? '' : ' (nonaktif)'}
                </option>
              ))}
          </Select>
          <Select value={modelId} onChange={(e) => setModelId(e.target.value)} className="h-7 w-48 text-xs" disabled={!agent} aria-label="Model">
            <option value="">Model default</option>
            {(agent?.models ?? []).map((m: any) => (
              <option key={m.modelId} value={m.modelId}>
                {m.label}
                {m.verified ? '' : ' (belum diverifikasi)'}
              </option>
            ))}
          </Select>
          <Button size="sm" disabled={!agentId} onClick={() => (setList([...list, { agentId, modelId: modelId || null }]), setAgentId(''), setModelId(''))}>
            Tambah
          </Button>
        </div>
      )}
      <ErrorBox error={act.error} />
    </div>
  );
}

/** Ordered fallback per role. Project scope overrides global when it has entries. */
export function RoleRouting({ projectId, configs, agents, editable, onSaved }: { projectId?: string; configs: any[]; agents: any[]; editable: boolean; onSaved: () => void }) {
  const scope = projectId ? `project:${projectId}` : 'global';
  const roles = projectId ? ROLES.filter((r) => r !== 'orchestrator') : ROLES;
  return (
    <div>
      {roles.map((role) => {
        const own = configs.find((c) => c.scopeKey === scope && c.role === role);
        const global = configs.find((c) => c.scopeKey === 'global' && c.role === role);
        return (
          <RoleRow
            key={role}
            role={role}
            editable={editable}
            entries={(own?.fallback ?? []) as Entry[]}
            inherited={projectId ? ((global?.fallback ?? []) as Entry[]) : null}
            agents={agents}
            save={async (list) => {
              await put(projectId ? `/projects/${projectId}/roles/${role}` : `/roles/${role}`, { fallback: list });
              onSaved();
            }}
          />
        );
      })}
    </div>
  );
}
