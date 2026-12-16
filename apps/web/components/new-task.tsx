'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { PRIORITIES, TASK_TYPES, pathNotation } from '@takt/shared';
import { api, post } from '@/lib/api';
import { Button, ErrorBox, Field, Input, Modal, Select, Textarea, Toggle, useAction } from './ui';
import { typeLabel } from './status';

export function NewTaskDialog({ open, onClose, projectId: fixedProject, presetProjectId }: { open: boolean; onClose: () => void; projectId?: string; presetProjectId?: string }) {
  const router = useRouter();
  const [projects, setProjects] = useState<any[]>([]);
  const [projectId, setProjectId] = useState(fixedProject ?? '');
  const [project, setProject] = useState<any | null>(null);
  const [tasks, setTasks] = useState<any[]>([]);
  const [agents, setAgents] = useState<any[]>([]);
  const [form, setForm] = useState({ title: '', description: '', type: '', priority: '', designRequested: false, repositoryIds: [] as string[], dependsOn: [] as string[], pinnedAgentId: '', pinnedModelId: '', allowModelOverride: true, requiredSkillIds: [] as string[] });
  const [advanced, setAdvanced] = useState(false);
  const [skills, setSkills] = useState<any[]>([]);
  const act = useAction();

  useEffect(() => {
    if (!open) return;
    if (presetProjectId) setProjectId(presetProjectId);
    api('/projects').then((p) => {
      setProjects(p);
      if (!fixedProject && !projectId && p[0]) setProjectId(p[0].id);
    });
    api('/agents').then((a) => setAgents(a.agents.filter((x: any) => x.enabled && x.runtime !== 'hermes')));
    api('/skills').then((s) => setSkills(s.filter((x: any) => x.status === 'active')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!projectId) return;
    api(`/projects/${projectId}`).then((p) => {
      setProject(p);
      const repos = (p.repositories ?? []).filter((r: any) => !r.archivedAt);
      setForm((f) => ({ ...f, repositoryIds: repos.length === 1 ? [repos[0].id] : [] }));
    });
    api(`/tasks?projectId=${projectId}`).then((t) => setTasks(t.filter((x: any) => x.column !== 'DONE' && !x.canceledAt)));
  }, [projectId]);

  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));
  const toggleIn = (k: 'repositoryIds' | 'dependsOn' | 'requiredSkillIds', id: string) => set(k, form[k].includes(id) ? form[k].filter((x) => x !== id) : [...form[k], id]);
  const pinnedAgent = agents.find((a) => a.id === form.pinnedAgentId);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const t = await act.run(() =>
      post('/tasks', {
        projectId,
        title: form.title,
        description: form.description,
        type: form.type || undefined,
        priority: form.priority || undefined,
        repositoryIds: form.repositoryIds,
        dependsOn: form.dependsOn,
        designRequested: form.designRequested,
        pinnedAgentId: form.pinnedAgentId || undefined,
        pinnedModelId: form.pinnedModelId || undefined,
        allowModelOverride: form.allowModelOverride,
        requiredSkillIds: form.requiredSkillIds,
      }),
    );
    if (t) {
      onClose();
      setForm((f) => ({ ...f, title: '', description: '', dependsOn: [] }));
      router.push(`/tasks/${t.id}`);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Task baru" wide>
      <form onSubmit={submit} className="grid gap-3 md:grid-cols-2">
        {!fixedProject && (
          <Field label="Project">
            <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} required>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.key} — {p.name}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Field label="Judul" className={fixedProject ? 'md:col-span-2' : ''}>
          <Input required minLength={3} maxLength={200} value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="Apa yang perlu dikerjakan" />
        </Field>
        <Field label="Deskripsi" className="md:col-span-2" hint="Tulis konteks dan acceptance criteria. Baris yang diawali “AC:” dibaca sebagai kriteria.">
          <Textarea rows={6} value={form.description} onChange={(e) => set('description', e.target.value)} placeholder={'Konteks, perilaku yang diharapkan, batasan.\nAC: kriteria yang bisa diuji'} />
        </Field>
        <Field label="Tipe" hint={form.type ? `Alur: ${pathNotation(form.type as any)}` : 'Kosongkan agar Takt melakukan triage otomatis.'}>
          <Select value={form.type} onChange={(e) => set('type', e.target.value)}>
            <option value="">Otomatis (triage)</option>
            {TASK_TYPES.map((t) => (
              <option key={t} value={t}>
                {typeLabel(t)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Prioritas">
          <Select value={form.priority} onChange={(e) => set('priority', e.target.value)}>
            <option value="">Otomatis (triage)</option>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </Select>
        </Field>
        <fieldset className="md:col-span-2">
          <legend className="mb-1 text-[13px] font-medium">Repository / workspace</legend>
          <div className="flex flex-wrap gap-3">
            {(project?.repositories ?? []).filter((r: any) => !r.archivedAt).length === 0 && <span className="text-xs text-muted">Project ini belum punya repository. Task tetap bisa dibuat untuk pertanyaan atau riset tanpa repo.</span>}
            {(project?.repositories ?? [])
              .filter((r: any) => !r.archivedAt)
              .map((r: any) => (
                <Toggle key={r.id} checked={form.repositoryIds.includes(r.id)} onChange={() => toggleIn('repositoryIds', r.id)} label={`${r.name} (${r.kind})`} />
              ))}
          </div>
          {form.repositoryIds.length > 1 && <p className="mt-1 text-xs text-muted">Lebih dari satu repo: planner membuat breakdown per repo; child task dibuat setelah plan disetujui, dengan urutan dependency.</p>}
        </fieldset>
        <Toggle checked={form.designRequested} onChange={(v) => set('designRequested', v)} label="Minta desain/prototype sebelum implementasi" />
        <button type="button" className="justify-self-start text-[13px] text-muted underline md:justify-self-end" onClick={() => setAdvanced(!advanced)}>
          {advanced ? 'Sembunyikan opsi lanjutan' : 'Opsi lanjutan (dependency, pin model, skill)'}
        </button>
        {advanced && (
          <>
            <fieldset className="md:col-span-2">
              <legend className="mb-1 text-[13px] font-medium">Bergantung pada task</legend>
              <div className="flex max-h-28 flex-wrap gap-3 overflow-y-auto">
                {tasks.length === 0 && <span className="text-xs text-muted">Tidak ada task terbuka di project ini.</span>}
                {tasks.map((t) => (
                  <Toggle key={t.id} checked={form.dependsOn.includes(t.id)} onChange={() => toggleIn('dependsOn', t.id)} label={`${t.key} ${t.title.slice(0, 40)}`} />
                ))}
              </div>
            </fieldset>
            <Field label="Pin agent" hint="Kosong = ikuti routing role.">
              <Select value={form.pinnedAgentId} onChange={(e) => setForm((f) => ({ ...f, pinnedAgentId: e.target.value, pinnedModelId: '' }))}>
                <option value="">Tidak dipin</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Pin model">
              <Select value={form.pinnedModelId} onChange={(e) => set('pinnedModelId', e.target.value)} disabled={!pinnedAgent}>
                <option value="">Default agent</option>
                {(pinnedAgent?.models ?? []).map((m: any) => (
                  <option key={m.modelId} value={m.modelId}>
                    {m.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Toggle checked={form.allowModelOverride} onChange={(v) => set('allowModelOverride', v)} label="Izinkan fallback ke agent lain jika agent/model pin tidak tersedia" />
            {skills.length > 0 && (
              <fieldset className="md:col-span-2">
                <legend className="mb-1 text-[13px] font-medium">Skill wajib</legend>
                <div className="flex flex-wrap gap-3">
                  {skills.map((s) => (
                    <Toggle key={s.id} checked={form.requiredSkillIds.includes(s.id)} onChange={() => toggleIn('requiredSkillIds', s.id)} label={s.slug} />
                  ))}
                </div>
              </fieldset>
            )}
          </>
        )}
        <div className="md:col-span-2">
          <ErrorBox error={act.error} />
        </div>
        <div className="flex justify-end gap-2 md:col-span-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Batal
          </Button>
          <Button type="submit" variant="primary" busy={act.busy} disabled={!projectId}>
            Buat task
          </Button>
        </div>
      </form>
    </Modal>
  );
}
