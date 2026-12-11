'use client';
import { useState } from 'react';
import { api, patch, post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { isAdmin, useMe } from '@/lib/me';
import { ago } from '@/lib/format';
import { Badge, Button, Empty, ErrorBox, Field, Input, Loading, Mono, PageHeader, Panel, Select, Tabs, tableCls, useAction } from '@/components/ui';
import { Grants } from '@/components/grants';

function ImportPanel({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<'local' | 'git' | 'upload'>('local');
  const [path, setPath] = useState('');
  const [url, setUrl] = useState('');
  const [subdir, setSubdir] = useState('');
  const act = useAction();
  const submit = async (file?: File) => {
    let r;
    if (mode === 'local') r = await act.run(() => post('/skills/import/local', { path }));
    else if (mode === 'git') r = await act.run(() => post('/skills/import/git', { url, subdir: subdir || undefined }));
    else if (file) {
      const form = new FormData();
      form.append('file', file);
      r = await act.run(() => api('/skills/import/upload', { form }));
    }
    if (r) {
      setPath('');
      setUrl('');
      onDone();
    }
  };
  return (
    <Panel title="Import skill (format Agent Skills: folder dengan SKILL.md)">
      <Tabs
        value={mode}
        onChange={setMode}
        tabs={[
          { id: 'local', label: 'Path lokal' },
          { id: 'git', label: 'Repository Git' },
          { id: 'upload', label: 'Upload zip' },
        ]}
      />
      <div className="flex flex-wrap items-end gap-2">
        {mode === 'local' && (
          <Field label="Path folder skill" hint="Harus di dalam root yang diizinkan (mis. ~/.claude/skills, ~/.agents/skills, data/skill-imports)." className="min-w-80 flex-1">
            <Input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/root/.claude/skills/nama-skill" />
          </Field>
        )}
        {mode === 'git' && (
          <>
            <Field label="URL Git" className="min-w-72 flex-1">
              <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/org/skills.git" />
            </Field>
            <Field label="Subfolder (opsional)">
              <Input value={subdir} onChange={(e) => setSubdir(e.target.value)} placeholder="skills/nama-skill" />
            </Field>
          </>
        )}
        {mode === 'upload' ? (
          <label className="inline-flex cursor-pointer items-center gap-2 text-[13px]">
            <span className="rounded-md border border-line bg-panel-2 px-3 py-1.5">Pilih file .zip</span>
            <input type="file" accept=".zip" className="sr-only" onChange={(e) => e.target.files?.[0] && submit(e.target.files[0])} />
          </label>
        ) : (
          <Button variant="primary" busy={act.busy} onClick={() => submit()} disabled={mode === 'local' ? !path : !url}>
            Scan & import
          </Button>
        )}
      </div>
      <p className="mt-2 text-xs text-muted">Skill disalin read-only, di-hash, dan discan (executable, pola mencurigakan, dependency). Versi baru berstatus menunggu approval admin sebelum bisa dipakai sesi.</p>
      <ErrorBox error={act.error} />
    </Panel>
  );
}

function SkillCard({ s, admin, onChange }: { s: any; admin: boolean; onChange: () => void }) {
  const act = useAction();
  const active = s.versions.find((v: any) => v.id === s.activeVersionId);
  return (
    <Panel
      title={
        <span className="flex flex-wrap items-center gap-2">
          {s.slug} <Badge tone={s.status === 'active' ? 'ok' : s.status === 'revoked' ? 'bad' : 'neutral'}>{s.status}</Badge>
          <Badge>{s.trust}</Badge>
          {s.pinnedVersionId && <Badge tone="info">dipin</Badge>}
        </span>
      }
      actions={
        admin && (
          <>
            {s.status === 'active' ? (
              <Button size="sm" variant="ghost" onClick={async () => (await act.run(() => post(`/skills/${s.id}/status`, { status: 'disabled' }))) && onChange()}>
                Nonaktifkan
              </Button>
            ) : (
              s.status !== 'revoked' && (
                <Button size="sm" variant="ghost" onClick={async () => (await act.run(() => post(`/skills/${s.id}/status`, { status: 'active' }))) && onChange()}>
                  Aktifkan
                </Button>
              )
            )}
            {s.status !== 'revoked' && (
              <Button size="sm" variant="danger" onClick={async () => confirm(`Emergency revoke ${s.slug}? Sesi yang sedang memakai skill ini dihentikan.`) && (await act.run(() => post(`/skills/${s.id}/status`, { status: 'revoked', emergency: true }))) && onChange()}>
                Emergency revoke
              </Button>
            )}
          </>
        )
      }
    >
      <p className="text-[13px]">{s.description}</p>
      <div className="mt-1 text-xs text-muted">
        sumber {s.source}
        {s.sourceRef ? ` · ${s.sourceRef}` : ''} · dipakai terakhir {ago(s.lastUsedAt)}
        {s.compatibleAgents?.length ? ` · kompatibel: ${s.compatibleAgents.join(', ')}` : ''}
      </div>
      <h4 className="mb-1 mt-3 text-xs font-semibold text-muted">Versi</h4>
      <table className={tableCls}>
        <tbody>
          {s.versions.map((v: any) => (
            <tr key={v.id}>
              <td className="font-mono text-xs">{v.hash.slice(0, 12)}</td>
              <td>
                <Badge tone={v.status === 'approved' ? 'ok' : v.status === 'pending_approval' ? 'warn' : 'neutral'}>{v.status}</Badge>
                {v.id === s.activeVersionId && <Badge tone="info" className="ml-1">aktif</Badge>}
              </td>
              <td className="text-xs text-muted">
                {(v.files ?? []).length} file{v.hasExecutables ? ' · berisi executable' : ''}
                {(v.scanReport?.warnings ?? []).length > 0 && <span className="text-warn"> · {(v.scanReport.warnings ?? []).length} peringatan scan</span>}
              </td>
              <td className="text-xs text-muted">{ago(v.createdAt)}</td>
              <td className="space-x-2 text-right text-xs">
                {admin && v.status === 'pending_approval' && (
                  <>
                    <button className="text-ok underline" onClick={async () => (await act.run(() => post(`/skills/versions/${v.id}/decision`, { decision: 'approved' }))) && onChange()}>
                      approve
                    </button>
                    <button className="text-bad underline" onClick={async () => (await act.run(() => post(`/skills/versions/${v.id}/decision`, { decision: 'rejected' }))) && onChange()}>
                      reject
                    </button>
                  </>
                )}
                {admin && v.status === 'approved' && v.id !== s.activeVersionId && (
                  <button className="underline" onClick={async () => (await act.run(() => post(`/skills/${s.id}/activate`, { versionId: v.id, pin: true }))) && onChange()}>
                    rollback/pin ke versi ini
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {active?.scanReport?.warnings?.length > 0 && (
        <ul className="mt-2 list-disc pl-5 text-xs text-warn">
          {active.scanReport.warnings.slice(0, 6).map((w: string, i: number) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
      {admin && (
        <div className="mt-3 flex items-center gap-2 text-xs">
          <span className="text-muted">Trust:</span>
          <Select value={s.trust} onChange={async (e) => (await act.run(() => patch(`/skills/${s.id}`, { trust: e.target.value }))) && onChange()} className="h-7 w-36 text-xs" aria-label="Trust">
            <option value="untrusted">untrusted</option>
            <option value="reviewed">reviewed</option>
            <option value="trusted">trusted</option>
          </Select>
        </div>
      )}
      <h4 className="mb-1 mt-3 text-xs font-semibold text-muted">Grant</h4>
      <Grants kind="skill" targetId={s.id} grants={s.grants} onChange={onChange} />
      <ErrorBox error={act.error} />
    </Panel>
  );
}

export default function SkillsPage() {
  const me = useMe();
  const admin = isAdmin(me);
  const { data, error, loading, reload } = useApi<any[]>('/skills', { live: (e) => e.type === 'registry.changed' });
  return (
    <div className="space-y-4">
      <PageHeader title="Shared Skills" subtitle="Skill dikonfigurasi sekali, di-grant ke scope/role/agent, lalu dimuat sebagai salinan read-only per sesi. Agent tanpa dukungan skill native menerima instruksi lewat prompt (mode degraded, ditandai di run)." />
      {admin && <ImportPanel onDone={reload} />}
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Loading what="skill" /> : (data ?? []).length === 0 ? <Empty title="Belum ada skill">Import folder skill yang berisi SKILL.md (frontmatter name + description).</Empty> : (data ?? []).map((s) => <SkillCard key={s.id} s={s} admin={admin} onChange={reload} />)}
      <p className="text-xs text-muted">
        Format: <Mono>SKILL.md</Mono> dengan frontmatter <Mono>name</Mono> (huruf kecil, angka, tanda hubung; sama dengan nama folder) dan <Mono>description</Mono> (≤1024 karakter).
      </p>
    </div>
  );
}
