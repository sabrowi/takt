'use client';
import { useEffect, useState } from 'react';
import { api, ApiError, post } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { ago } from '@/lib/format';
import { Badge, Button, ErrorBox, Panel, tableCls, useAction } from '@/components/ui';

type Operation = {
  id: string;
  runtime: string;
  name: string;
  action: 'install' | 'update';
  version: string | null;
  target: string | null;
  fromVersion: string | null;
  toVersion: string | null;
  status: 'running' | 'succeeded' | 'failed';
  steps: string[];
  log: string;
  error: string | null;
  note: string | null;
  startedAt: string;
  finishedAt: string | null;
};

type CliStatus = {
  runtime: string;
  name: string;
  bin: string;
  installed: boolean;
  version: string | null;
  latest: string | null;
  latestError: string | null;
  latestCheckedAt: string | null;
  updateAvailable: boolean;
  validatedMajor: number;
  installedValidated: boolean | null;
  latestLeavesValidated: boolean;
  pinnable: boolean;
  agents: Array<{ id: string; name: string; enabled: boolean }>;
  activeRuns: number;
  operation: Operation | null;
};

const ACTION_LABEL = { install: 'Install', update: 'Update' } as const;

/** The list (server) and the polled copy (local) of the latest operation: the later one, and of one operation the finished state. */
function newer(server: Operation | null, local: Operation | undefined): Operation | null {
  if (!local) return server;
  if (!server) return local;
  if (server.id !== local.id) return server.startedAt > local.startedAt ? server : local;
  return local.status === 'running' && server.status !== 'running' ? server : local;
}

function OperationLog({ op, open }: { op: Operation; open: boolean }) {
  const tone = op.status === 'running' ? 'info' : op.status === 'succeeded' ? 'ok' : 'bad';
  const label = op.status === 'running' ? `${op.action === 'install' ? 'memasang' : 'meng-update'}…` : op.status === 'succeeded' ? 'berhasil' : 'gagal';
  return (
    <details open={open} className="mt-1.5">
      <summary className="cursor-pointer text-[11px] text-muted">
        <Badge tone={tone}>{label}</Badge> {ACTION_LABEL[op.action]} {op.fromVersion ?? '-'} → {op.toVersion ?? op.target ?? '?'} · {ago(op.finishedAt ?? op.startedAt)}
      </summary>
      {op.note && <p className="mt-1 text-[11px] text-warn">{op.note}</p>}
      {op.error && <p className="mt-1 text-[11px] text-bad">{op.error}</p>}
      <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-code p-2 font-mono text-[11px] leading-4">{op.log || op.steps.map((s) => `$ ${s}`).join('\n')}</pre>
    </details>
  );
}

/** Install and update of agent CLIs on the worker host (admin); a version is the one `--version` reports. */
export function AgentCliPanel({ admin, onChange }: { admin: boolean; onChange: () => void }) {
  const { data, error, reload } = useApi<CliStatus[]>('/agent-cli', { live: (e) => e.type === 'registry.changed' && e.payload?.kind === 'cli', debounceMs: 500 });
  const act = useAction();
  const [ops, setOps] = useState<Record<string, Operation>>({});
  const [checking, setChecking] = useState(false);
  const rows = (data ?? []).map((r) => ({ ...r, operation: newer(r.operation, ops[r.runtime]) }));
  const running = rows.find((r) => r.operation?.status === 'running');

  // follow the running operation's log; reload everything when it ends
  useEffect(() => {
    if (!running) return;
    const t = setInterval(async () => {
      try {
        const { operation } = await api<{ operation: Operation | null }>(`/agent-cli/${running.runtime}/operation`);
        if (!operation) return;
        setOps((o) => ({ ...o, [running.runtime]: operation }));
        if (operation.status !== 'running') {
          reload();
          onChange();
        }
      } catch {
        /* next tick */
      }
    }, 1500);
    return () => clearInterval(t);
  }, [running?.runtime, running?.operation?.id]);

  const start = async (r: CliStatus, action: 'install' | 'update', version?: string) => {
    const go = (confirmMajor: boolean) => post<Operation>(`/agent-cli/${r.runtime}/${action}`, { version, confirmMajor });
    const op = await act.run(async () => {
      try {
        return await go(false);
      } catch (e) {
        if (e instanceof ApiError && e.status === 409 && (e.body as { code?: string } | null)?.code === 'confirm_major') {
          if (!confirm(`${e.message}\n\nTetap lanjutkan?`)) return null;
          return go(true);
        }
        throw e;
      }
    });
    if (op) setOps((o) => ({ ...o, [r.runtime]: op }));
  };

  const pickVersion = (r: CliStatus) => {
    const v = prompt(`Versi ${r.name} yang dipasang (x.y.z), misalnya untuk kembali ke versi sebelumnya. Sekarang: ${r.version ?? '-'}.`, r.version ?? '');
    if (v && v.trim() && v.trim() !== r.version) void start(r, 'update', v.trim());
  };

  const refresh = async () => {
    setChecking(true);
    await act.run(async () => {
      await api('/agent-cli?refresh=1');
      reload();
    });
    setChecking(false);
  };

  return (
    <Panel
      title="CLI agent: install & update"
      actions={
        admin && (
          <Button size="sm" variant="ghost" busy={checking} onClick={refresh} title="Cek versi terbaru sekarang (otomatis tiap 6 jam)">
            Cek versi terbaru
          </Button>
        )
      }
    >
      <p className="mb-2 text-xs text-muted">
        CLI dipasang di server worker dengan installer resmi masing-masing. Selama install/update, agent di runtime itu tidak menerima run baru. Update ditolak kalau masih ada run aktif. Update ke major lain dari yang sudah divalidasi harus dikonfirmasi karena bisa merusak adapter.
      </p>
      {!data && !error && <p className="text-xs text-muted">Memeriksa versi…</p>}
      <ErrorBox error={error} onRetry={reload} />
      {data && (
        <table className={tableCls}>
          <thead>
            <tr>
              <th>Runtime</th>
              <th>Terpasang</th>
              <th>Terbaru</th>
              <th>Status</th>
              <th className="text-right">Aksi</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const op = r.operation;
              const busy = op?.status === 'running';
              return (
                <tr key={r.runtime}>
                  <td>
                    <span className="font-medium">{r.name}</span>
                    <div className="font-mono text-[11px] text-muted">{r.bin}</div>
                    {r.agents.length > 0 && <div className="text-[11px] text-muted">agent: {r.agents.map((a) => a.name).join(', ')}</div>}
                  </td>
                  <td className="font-mono">{r.version ?? '-'}</td>
                  <td className="font-mono" title={r.latestCheckedAt ? `dicek ${ago(r.latestCheckedAt)}` : undefined}>
                    {r.latest ?? '-'}
                    {r.latestError && <div className="font-sans text-[11px] text-muted">{r.latestError}</div>}
                  </td>
                  <td>
                    <div className="flex flex-wrap gap-1">
                      {!r.installed ? (
                        <Badge tone="bad">tidak terpasang</Badge>
                      ) : r.updateAvailable ? (
                        <Badge tone="info">update tersedia</Badge>
                      ) : r.latest ? (
                        <Badge tone="ok">terbaru</Badge>
                      ) : (
                        <Badge>versi terbaru tidak diketahui</Badge>
                      )}
                      {r.installedValidated === false && <Badge tone="warn" title={`Adapter divalidasi untuk ${r.validatedMajor}.x`}>major belum divalidasi</Badge>}
                      {r.updateAvailable && r.latestLeavesValidated && <Badge tone="warn" title={`Adapter divalidasi untuk ${r.validatedMajor}.x`}>update ganti major</Badge>}
                      {r.activeRuns > 0 && <Badge tone="info">{r.activeRuns} run aktif</Badge>}
                    </div>
                    {op && <OperationLog op={op} open={busy || op.status === 'failed'} />}
                  </td>
                  <td className="whitespace-nowrap text-right">
                    {admin && !r.installed && (
                      <Button size="sm" disabled={!!running} busy={busy} onClick={() => start(r, 'install')}>
                        Install
                      </Button>
                    )}
                    {admin && r.installed && r.updateAvailable && (
                      <Button size="sm" disabled={!!running || r.activeRuns > 0} busy={busy} onClick={() => start(r, 'update')} title={r.activeRuns > 0 ? 'Tunggu run aktif selesai' : undefined}>
                        Update ke {r.latest}
                      </Button>
                    )}
                    {admin && r.installed && r.pinnable && (
                      <Button size="sm" variant="ghost" disabled={!!running || r.activeRuns > 0} onClick={() => pickVersion(r)} title="Pasang versi tertentu, misalnya rollback">
                        Versi lain…
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <ErrorBox error={act.error} />
    </Panel>
  );
}
