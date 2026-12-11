'use client';
import { useState } from 'react';
import { post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { isAdmin, useMe } from '@/lib/me';
import { ago } from '@/lib/format';
import { Badge, Button, ErrorBox, Field, Input, Loading, Mono, PageHeader, Panel, Select, Textarea, tableCls, useAction } from '@/components/ui';
import { Grants } from '@/components/grants';

const empty = { slug: '', name: '', description: '', transport: 'stdio', command: '', args: '', url: '', envRefs: '', headerRefs: '', timeoutMs: '30000' };

function parseRefs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of s.split('\n')) {
    const [k, v] = line.split('=').map((x) => x?.trim());
    if (k && v) out[k] = v;
  }
  return out;
}

function NewServer({ creds, onDone }: { creds: any[]; onDone: () => void }) {
  const [f, setF] = useState({ ...empty });
  const act = useAction();
  const set = (k: keyof typeof empty, v: string) => setF((x) => ({ ...x, [k]: v }));
  return (
    <Panel title="Tambah MCP server">
      <form
        className="grid gap-3 md:grid-cols-2"
        onSubmit={async (e) => {
          e.preventDefault();
          const body = { slug: f.slug, name: f.name, description: f.description, transport: f.transport, command: f.transport === 'stdio' ? f.command : undefined, args: f.args ? f.args.split('\n').map((s) => s.trim()).filter(Boolean) : [], url: f.transport === 'http' ? f.url : undefined, envRefs: parseRefs(f.envRefs), headerRefs: parseRefs(f.headerRefs), timeoutMs: Number(f.timeoutMs) };
          if (await act.run(() => post('/mcp-servers', body))) {
            setF({ ...empty });
            onDone();
          }
        }}
      >
        <Field label="Slug">
          <Input required value={f.slug} onChange={(e) => set('slug', e.target.value)} placeholder="gitlab-readonly" />
        </Field>
        <Field label="Nama">
          <Input required value={f.name} onChange={(e) => set('name', e.target.value)} />
        </Field>
        <Field label="Transport">
          <Select value={f.transport} onChange={(e) => set('transport', e.target.value)}>
            <option value="stdio">stdio (proses lokal)</option>
            <option value="http">Streamable HTTP</option>
          </Select>
        </Field>
        {f.transport === 'stdio' ? (
          <Field label="Command">
            <Input required value={f.command} onChange={(e) => set('command', e.target.value)} placeholder="npx" />
          </Field>
        ) : (
          <Field label="URL" hint="Remote wajib HTTPS; localhost boleh HTTP.">
            <Input required value={f.url} onChange={(e) => set('url', e.target.value)} placeholder="https://mcp.example.com/mcp" />
          </Field>
        )}
        {f.transport === 'stdio' && (
          <Field label="Argumen (satu per baris)" className="md:col-span-2">
            <Textarea rows={2} value={f.args} onChange={(e) => set('args', e.target.value)} placeholder="-y\n@modelcontextprotocol/server-filesystem" />
          </Field>
        )}
        <Field label={f.transport === 'stdio' ? 'Env dari credential (NAMA=credentialId per baris)' : 'Header dari credential (Header=credentialId per baris)'} className="md:col-span-2" hint={`Secret tidak pernah disimpan di konfigurasi; hanya referensi. Credential tersedia: ${creds.map((c) => `${c.name}=${c.id}`).join(', ') || 'belum ada'}`}>
          <Textarea rows={2} value={f.transport === 'stdio' ? f.envRefs : f.headerRefs} onChange={(e) => set(f.transport === 'stdio' ? 'envRefs' : 'headerRefs', e.target.value)} />
        </Field>
        <Field label="Deskripsi" className="md:col-span-2">
          <Input value={f.description} onChange={(e) => set('description', e.target.value)} />
        </Field>
        <div className="md:col-span-2">
          <ErrorBox error={act.error} />
        </div>
        <div className="md:col-span-2">
          <Button type="submit" variant="primary" busy={act.busy}>
            Simpan (versi 1 menunggu approval)
          </Button>
        </div>
      </form>
    </Panel>
  );
}

export default function McpPage() {
  const me = useMe();
  const admin = isAdmin(me);
  const { data, error, loading, reload } = useApi<any[]>('/mcp-servers', { live: (e) => e.type === 'registry.changed' });
  const { data: grants, reload: reloadGrants } = useApi<any[]>('/capability-grants');
  const { data: creds } = useApi<any[]>(admin ? '/credentials' : null);
  const act = useAction();
  const refresh = () => {
    void reload();
    void reloadGrants();
  };
  if (loading && !data) return <Loading what="MCP server" />;
  return (
    <div className="space-y-4">
      <PageHeader title="MCP Servers" subtitle="Konfigurasi sekali, bind lewat grant (scope, role, agent, tools), dimaterialisasi per sesi dengan secret di-resolve saat runtime. Server bawaan hermes-workspace selalu tersedia." />
      {admin && <NewServer creds={creds ?? []} onDone={refresh} />}
      <ErrorBox error={error ?? act.error} onRetry={reload} />
      {(data ?? []).map((s) => {
        const active = s.versions.find((v: any) => v.id === s.activeVersionId);
        return (
          <Panel
            key={s.id}
            title={
              <span className="flex flex-wrap items-center gap-2">
                {s.name} <Mono>{s.slug}</Mono> <Badge tone={s.status === 'active' ? 'ok' : s.status === 'revoked' ? 'bad' : 'neutral'}>{s.status}</Badge>
                {s.builtin && <Badge tone="info">bawaan</Badge>}
                <Badge tone={s.health === 'ok' ? 'ok' : s.health === 'error' ? 'bad' : 'neutral'}>health: {s.health}</Badge>
              </span>
            }
            actions={
              admin &&
              !s.builtin && (
                <>
                  <Button size="sm" busy={act.busy} onClick={async () => (await act.run(() => post(`/mcp-servers/${s.id}/test`, {}))) && refresh()}>
                    Test koneksi
                  </Button>
                  {s.status !== 'revoked' && (
                    <Button size="sm" variant="danger" onClick={async () => confirm(`Emergency revoke ${s.slug}? Sesi aktif yang memakai server ini dihentikan.`) && (await act.run(() => post(`/mcp-servers/${s.id}/status`, { status: 'revoked', emergency: true }))) && refresh()}>
                      Emergency revoke
                    </Button>
                  )}
                </>
              )
            }
          >
            {s.description && <p className="mb-2 text-[13px]">{s.description}</p>}
            {s.healthDetail && <p className="mb-2 text-xs text-muted">{s.healthDetail} · dicek {ago(s.healthCheckedAt)}</p>}
            {(s.tools ?? []).length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1">
                {(s.tools as any[]).map((t) => (
                  <Mono key={typeof t === 'string' ? t : t.name}>{typeof t === 'string' ? t : t.name}</Mono>
                ))}
              </div>
            )}
            <table className={tableCls}>
              <tbody>
                {s.versions.map((v: any) => (
                  <tr key={v.id}>
                    <td>v{v.version}</td>
                    <td className="font-mono text-xs">{v.transport === 'stdio' ? `${v.command} ${(v.args ?? []).join(' ')}`.slice(0, 80) : v.url}</td>
                    <td>
                      <Badge tone={v.status === 'approved' ? 'ok' : v.status === 'pending_approval' ? 'warn' : 'neutral'}>{v.status}</Badge>
                      {v.id === active?.id && <Badge tone="info" className="ml-1">aktif</Badge>}
                    </td>
                    <td className="text-right text-xs">
                      {admin && v.status === 'pending_approval' && (
                        <span className="space-x-2">
                          <button className="text-ok underline" onClick={async () => (await act.run(() => post(`/mcp-servers/versions/${v.id}/decision`, { decision: 'approved' }))) && refresh()}>
                            approve
                          </button>
                          <button className="text-bad underline" onClick={async () => (await act.run(() => post(`/mcp-servers/versions/${v.id}/decision`, { decision: 'rejected' }))) && refresh()}>
                            reject
                          </button>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!s.builtin && (
              <>
                <h4 className="mb-1 mt-3 text-xs font-semibold text-muted">Grant</h4>
                <Grants kind="mcp" targetId={s.id} grants={(grants ?? []).filter((g) => g.mcpServerId === s.id)} tools={(s.tools ?? []).map((t: any) => (typeof t === 'string' ? t : t.name))} onChange={refresh} />
              </>
            )}
          </Panel>
        );
      })}
    </div>
  );
}
