'use client';
import { COLUMNS, COLUMN_LABELS, TASK_TYPES, WORKFLOWS, pathNotation } from '@takt/shared';
import { Badge, PageHeader, Panel, tableCls } from '@/components/ui';
import { roleLabel } from '@/components/status';

const REQ: Record<string, { label: string; tone: 'ok' | 'neutral' | 'warn' }> = { required: { label: 'wajib', tone: 'ok' }, optional: { label: 'opsional', tone: 'neutral' }, skip: { label: 'dilewati', tone: 'warn' } };

const GATES: Array<[string, string]> = [
  ['Backlog → Plan', 'Task punya tipe (dari triage otomatis atau dipilih manual) dan semua dependency blocking sudah Done.'],
  ['Plan → In Progress', 'Plan disetujui bila tipe mewajibkan; desain disetujui bila task UI membutuhkan desain; tidak ada pertanyaan blocking terbuka.'],
  ['→ Need Response', 'Hanya sistem: pertanyaan klarifikasi agent, approval plan/desain, izin tulis folder non-git, eskalasi revisi. Tidak bisa di-drag manual.'],
  ['In Progress → Review', 'Completion report tersimpan, perubahan dibekukan (commit di worktree), test dijalankan runner (exit code asli; tanpa command = not run).'],
  ['Review → Done', 'Acceptance criteria terpenuhi, test lulus (not run hanya boleh bila project tidak mewajibkan test atau di-waive dengan alasan), tidak ada finding blocking terbuka, tidak ada secret di diff, head commit tidak berubah sejak review.'],
  ['Done (tipe kode)', 'MR dibuat setelah Done. Gagal membuat MR tidak membatalkan Done; status MR dicatat terpisah dan bisa diulang secara idempotent.'],
  ['Revisi', 'Review menolak → revisi baru di Backlog (substatus revision_required). Melewati batas revisi project (default 3) → eskalasi ke manusia di Need Response.'],
];

export default function WorkflowsPage() {
  return (
    <div className="space-y-4">
      <PageHeader title="Workflows" subtitle="Alur per tipe task dan gate deterministik yang divalidasi server di setiap perpindahan kolom (drag manual maupun otomatis). Hanya-baca: aturan per project diatur di Settings project." />
      <Panel title="Kolom">
        <ol className="flex flex-wrap gap-2 text-[13px]">
          {COLUMNS.map((c, i) => (
            <li key={c} className="flex items-center gap-2">
              <Badge>{COLUMN_LABELS[c]}</Badge>
              {i < COLUMNS.length - 1 && <span className="text-muted">·</span>}
            </li>
          ))}
        </ol>
      </Panel>
      <Panel title="Tipe task">
        <div className="overflow-x-auto">
          <table className={tableCls}>
            <thead>
              <tr>
                <th>Tipe</th>
                <th>Plan</th>
                <th>Kerja</th>
                <th>Review</th>
                <th>Role kerja</th>
                <th>Tulis repo</th>
                <th>MR</th>
                <th>Output</th>
                <th>Jalur</th>
              </tr>
            </thead>
            <tbody>
              {TASK_TYPES.map((t) => {
                const w = WORKFLOWS[t];
                return (
                  <tr key={t}>
                    <td className="font-medium">{w.label}</td>
                    {(['plan', 'implement', 'review'] as const).map((k) => (
                      <td key={k}>
                        <Badge tone={REQ[w[k]].tone}>{REQ[w[k]].label}</Badge>
                      </td>
                    ))}
                    <td>{roleLabel(w.workRole)}</td>
                    <td>{w.writesRepo ? 'ya' : 'tidak'}</td>
                    <td>{w.mr === 'always' ? 'selalu' : w.mr === 'if_repo_changed' ? 'bila repo berubah' : 'tidak'}</td>
                    <td className="text-xs text-muted">{w.output}</td>
                    <td className="font-mono text-[11px] text-muted">{pathNotation(t)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
      <Panel title="Gate">
        <dl className="space-y-2 text-[13px]">
          {GATES.map(([k, v]) => (
            <div key={k} className="grid gap-1 sm:grid-cols-[200px_1fr]">
              <dt className="font-medium">{k}</dt>
              <dd className="text-muted">{v}</dd>
            </div>
          ))}
        </dl>
      </Panel>
    </div>
  );
}
