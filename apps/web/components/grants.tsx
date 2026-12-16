'use client';
import { useEffect, useState } from 'react';
import { ROLES } from '@takt/shared';
import { api, del, post } from '@/lib/api';
import { Badge, Button, ErrorBox, Input, Select, Toggle, useAction } from './ui';
import { roleLabel } from './status';

/** Capability grants (PRD §6): bind a skill/MCP server to a scope + role/agent; mandatory grants block runs when unavailable. */
export function Grants({ kind, targetId, grants, tools, onChange }: { kind: 'skill' | 'mcp'; targetId: string; grants: any[]; tools?: string[]; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<any[]>([]);
  const [agents, setAgents] = useState<any[]>([]);
  const [repos, setRepos] = useState<any[]>([]);
  const [g, setG] = useState({ scope: 'project', projectId: '', repositoryId: '', role: '', agentId: '', mandatory: false, access: 'read', approvalPolicy: 'none', allowedTools: '' });
  const act = useAction();
  useEffect(() => {
    if (!open) return;
    api('/projects').then(setProjects);
    api('/agents').then((r) => setAgents(r.agents.filter((a: any) => a.enabled && a.runtime !== 'hermes')));
  }, [open]);
  useEffect(() => {
    if (g.projectId) api(`/projects/${g.projectId}`).then((p) => setRepos(p.repositories));
  }, [g.projectId]);
  const label = (x: any) => {
    const p = projects.find((pp) => pp.id === x.projectId);
    return [x.scope, p ? p.key : null, x.role ? roleLabel(x.role) : 'semua role', x.agentId ?? 'semua agent'].filter(Boolean).join(' · ');
  };
  return (
    <div className="space-y-2">
      <ul className="space-y-1">
        {grants.length === 0 && <li className="text-xs text-muted">Belum ada grant — tidak akan dimuat ke sesi mana pun.</li>}
        {grants.map((x) => (
          <li key={x.id} className="flex flex-wrap items-center gap-1.5 text-xs">
            <Badge>{label(x)}</Badge>
            {x.mandatory && <Badge tone="warn">wajib</Badge>}
            {kind === 'mcp' && <Badge>{x.access}</Badge>}
            {x.allowedTools?.length > 0 && <span className="text-muted">tools: {x.allowedTools.join(', ')}</span>}
            <button className="text-muted underline" onClick={async () => (await act.run(() => del(`/capability-grants/${x.id}`))) !== undefined && onChange()}>
              cabut
            </button>
          </li>
        ))}
      </ul>
      {!open ? (
        <Button size="sm" onClick={() => setOpen(true)}>
          Tambah grant
        </Button>
      ) : (
        <div className="grid gap-2 rounded-md border border-line p-2 sm:grid-cols-3">
          <Select value={g.scope} onChange={(e) => setG({ ...g, scope: e.target.value })} aria-label="Scope">
            <option value="global">global (admin)</option>
            <option value="project">project</option>
            <option value="repository">repository</option>
          </Select>
          {g.scope !== 'global' && (
            <Select value={g.projectId} onChange={(e) => setG({ ...g, projectId: e.target.value, repositoryId: '' })} aria-label="Project">
              <option value="">Pilih project</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.key}
                </option>
              ))}
            </Select>
          )}
          {g.scope === 'repository' && (
            <Select value={g.repositoryId} onChange={(e) => setG({ ...g, repositoryId: e.target.value })} aria-label="Repository">
              <option value="">Pilih repository</option>
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </Select>
          )}
          <Select value={g.role} onChange={(e) => setG({ ...g, role: e.target.value })} aria-label="Role">
            <option value="">Semua role</option>
            {ROLES.filter((r) => r !== 'orchestrator').map((r) => (
              <option key={r} value={r}>
                {roleLabel(r)}
              </option>
            ))}
          </Select>
          <Select value={g.agentId} onChange={(e) => setG({ ...g, agentId: e.target.value })} aria-label="Agent">
            <option value="">Semua agent</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
          {kind === 'mcp' && (
            <>
              <Select value={g.access} onChange={(e) => setG({ ...g, access: e.target.value })} aria-label="Akses">
                <option value="read">read</option>
                <option value="write">write</option>
              </Select>
              <Input value={g.allowedTools} onChange={(e) => setG({ ...g, allowedTools: e.target.value })} placeholder={tools?.length ? `tools (koma): ${tools.slice(0, 3).join(', ')}` : 'tools yang diizinkan (koma), kosong = semua'} aria-label="Tools" />
            </>
          )}
          <Toggle checked={g.mandatory} onChange={(v) => setG({ ...g, mandatory: v })} label="Wajib (run ditahan bila tidak tersedia)" />
          <div className="flex gap-2 sm:col-span-3">
            <Button
              size="sm"
              variant="primary"
              busy={act.busy}
              onClick={async () => {
                const body = {
                  kind,
                  ...(kind === 'skill' ? { skillId: targetId } : { mcpServerId: targetId }),
                  scope: g.scope,
                  projectId: g.scope !== 'global' ? g.projectId || undefined : undefined,
                  repositoryId: g.scope === 'repository' ? g.repositoryId || undefined : undefined,
                  role: g.role || null,
                  agentId: g.agentId || null,
                  mandatory: g.mandatory,
                  access: g.access,
                  allowedTools: g.allowedTools.split(',').map((s) => s.trim()).filter(Boolean),
                };
                if (await act.run(() => post('/capability-grants', body))) {
                  setOpen(false);
                  onChange();
                }
              }}
            >
              Simpan grant
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Batal
            </Button>
          </div>
        </div>
      )}
      <ErrorBox error={act.error} />
    </div>
  );
}
