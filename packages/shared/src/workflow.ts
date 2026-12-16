import type { Column, TaskType } from './enums';

/**
 * Deterministic workflow definition (PRD §3, FR-01).
 * The workflow engine is the only component allowed to move a task between columns.
 * LLM output (any orchestrator or worker agent) can only *request* a transition; these rules decide.
 */

export type StageReq = 'required' | 'optional' | 'skip';

export interface WorkflowDef {
  type: TaskType;
  label: string;
  plan: StageReq;
  implement: StageReq;
  review: StageReq;
  /** Final output description shown to users. */
  output: string;
  /** 'always' → must have MR to reach Done; 'if_repo_changed' → MR only when the diff is non-empty; 'never'. */
  mr: 'always' | 'if_repo_changed' | 'never';
  /** Role that does the main work in In Progress. */
  workRole: 'developer' | 'researcher' | 'data_analyst' | 'reviewer';
  /** Whether In Progress may write to the repository. */
  writesRepo: boolean;
}

export const WORKFLOWS: Record<TaskType, WorkflowDef> = {
  FEATURE: { type: 'FEATURE', label: 'Feature', plan: 'required', implement: 'required', review: 'required', output: 'Kode + MR', mr: 'always', workRole: 'developer', writesRepo: true },
  BUG_FIX: { type: 'BUG_FIX', label: 'Bug fix', plan: 'optional', implement: 'required', review: 'required', output: 'Root cause + fix + MR', mr: 'always', workRole: 'developer', writesRepo: true },
  HOTFIX: { type: 'HOTFIX', label: 'Hotfix', plan: 'optional', implement: 'required', review: 'required', output: 'Root cause + fix + MR', mr: 'always', workRole: 'developer', writesRepo: true },
  QUESTION: { type: 'QUESTION', label: 'Question', plan: 'skip', implement: 'required', review: 'optional', output: 'Jawaban + referensi', mr: 'never', workRole: 'researcher', writesRepo: false },
  DATA_REQUEST: { type: 'DATA_REQUEST', label: 'Data request', plan: 'optional', implement: 'required', review: 'required', output: 'Data / CSV / XLSX / JSON', mr: 'never', workRole: 'data_analyst', writesRepo: false },
  INVESTIGATION: { type: 'INVESTIGATION', label: 'Investigation', plan: 'required', implement: 'optional', review: 'required', output: 'Findings, bukti, opsi child task', mr: 'never', workRole: 'researcher', writesRepo: false },
  REFACTOR: { type: 'REFACTOR', label: 'Refactor', plan: 'required', implement: 'required', review: 'required', output: 'Kode + MR', mr: 'always', workRole: 'developer', writesRepo: true },
  DOCUMENTATION: { type: 'DOCUMENTATION', label: 'Documentation', plan: 'optional', implement: 'required', review: 'required', output: 'Artifact atau MR jika ada perubahan repo', mr: 'if_repo_changed', workRole: 'developer', writesRepo: true },
  MAINTENANCE: { type: 'MAINTENANCE', label: 'Maintenance', plan: 'optional', implement: 'required', review: 'required', output: 'Artifact atau MR jika ada perubahan repo', mr: 'if_repo_changed', workRole: 'developer', writesRepo: true },
  CODE_REVIEW: { type: 'CODE_REVIEW', label: 'Code review', plan: 'skip', implement: 'required', review: 'required', output: 'Review report (tanpa MR baru)', mr: 'never', workRole: 'reviewer', writesRepo: false },
};

export const MAX_REVISIONS_DEFAULT = 3;

export type PlanStatus = 'none' | 'draft' | 'pending_approval' | 'approved' | 'rejected';
export type ReviewState = 'none' | 'pending' | 'approved' | 'rejected';

/** Snapshot of facts the gates need. The API builds it from the canonical store inside the transition transaction. */
export interface GateContext {
  type: TaskType;
  column: Column;
  returnStage: Column | null;
  actor: 'human' | 'system';
  depsSatisfied: boolean;
  planStatus: PlanStatus;
  /** True when the task has an approved plan from an earlier revision and the requested revision is "light" (no scope change). */
  lightRevisionWithApprovedPlan: boolean;
  designRequired: boolean;
  designApproved: boolean;
  hasCompletionReport: boolean;
  reviewState: ReviewState;
  /** Optional-review types (QUESTION) may skip review when policy says so. */
  reviewSkippedByPolicy: boolean;
  requiresMr: boolean;
  mrRecorded: boolean;
  openBlockingQuestions: number;
  isCanceled: boolean;
}

export interface GateResult {
  ok: boolean;
  code?: string;
  reason?: string;
}

const ok: GateResult = { ok: true };
const deny = (code: string, reason: string): GateResult => ({ ok: false, code, reason });

function designGate(ctx: GateContext): GateResult {
  if (ctx.designRequired && !ctx.designApproved) {
    return deny('design_not_approved', 'Task UI ini membutuhkan desain yang disetujui sebelum implementasi.');
  }
  return ok;
}

function planGate(ctx: GateContext): GateResult {
  const wf = WORKFLOWS[ctx.type];
  if (wf.plan === 'required' && ctx.planStatus !== 'approved' && !ctx.lightRevisionWithApprovedPlan) {
    return deny('plan_not_approved', 'Plan wajib disetujui sebelum implementasi untuk jenis task ini.');
  }
  if (wf.plan === 'optional' && ctx.planStatus !== 'none' && ctx.planStatus !== 'approved' && !ctx.lightRevisionWithApprovedPlan) {
    return deny('plan_pending', 'Plan sudah dibuat tetapi belum disetujui.');
  }
  return ok;
}

/**
 * Decide whether `ctx.column → to` is allowed. Pure and side-effect free so it can be unit-tested
 * and reused by the web client for optimistic feedback (the server remains authoritative).
 */
export function canTransition(ctx: GateContext, to: Column): GateResult {
  const wf = WORKFLOWS[ctx.type];
  const from = ctx.column;
  if (ctx.isCanceled) return deny('canceled', 'Task sudah dibatalkan.');
  if (from === to) return deny('same_column', 'Task sudah berada di kolom ini.');
  if (from === 'DONE') return deny('done_is_final', 'Task yang sudah Done tidak dapat dipindahkan.');

  // Need Response is an interrupt path: only the system enters it (a question/approval was created).
  if (to === 'NEED_RESPONSE') {
    if (ctx.actor !== 'system') return deny('need_response_system_only', 'Need Response dipicu oleh pertanyaan/approval, bukan drag manual.');
    return ok;
  }
  if (from === 'NEED_RESPONSE') {
    if (ctx.openBlockingQuestions > 0) return deny('blocking_questions_open', `Masih ada ${ctx.openBlockingQuestions} pertanyaan/approval wajib yang belum dijawab.`);
    if (ctx.returnStage && to !== ctx.returnStage && to !== 'BACKLOG') {
      return deny('must_return_to_origin', `Task harus kembali ke tahap asal (${ctx.returnStage}).`);
    }
    // Returning to origin re-checks the gates of the origin stage only when moving forward.
    return ok;
  }

  switch (to) {
    case 'BACKLOG':
      if (from === 'PLAN' || from === 'IN_PROGRESS' || from === 'REVIEW') return ok;
      return deny('invalid', 'Transisi tidak valid.');

    case 'PLAN':
      if (wf.plan === 'skip') return deny('plan_not_in_path', `Jenis ${wf.label} tidak memiliki tahap Plan.`);
      if (from !== 'BACKLOG') return deny('invalid', 'Plan hanya dapat dimulai dari Backlog.');
      if (!ctx.depsSatisfied) return deny('dependencies_pending', 'Dependency task belum selesai.');
      return ok;

    case 'IN_PROGRESS': {
      if (wf.implement === 'skip') return deny('implement_not_in_path', 'Jenis task ini tidak memiliki tahap implementasi.');
      if (from !== 'BACKLOG' && from !== 'PLAN') return deny('invalid', 'In Progress hanya dari Backlog atau Plan.');
      if (!ctx.depsSatisfied) return deny('dependencies_pending', 'Dependency task belum selesai.');
      if (from === 'BACKLOG' && wf.plan === 'required' && !ctx.lightRevisionWithApprovedPlan) {
        return deny('plan_required', `Jenis ${wf.label} wajib melalui Plan / Analysis.`);
      }
      const p = planGate(ctx);
      if (!p.ok) return p;
      return designGate(ctx);
    }

    case 'REVIEW':
      if (wf.review === 'skip') return deny('review_not_in_path', 'Jenis task ini tidak memiliki tahap Review.');
      if (from === 'PLAN') {
        if (wf.implement !== 'optional') return deny('implement_required', 'Task ini harus melalui In Progress sebelum Review.');
      } else if (from !== 'IN_PROGRESS') {
        return deny('invalid', 'Review hanya dari In Progress (atau Plan untuk investigasi).');
      }
      if (!ctx.hasCompletionReport) return deny('report_missing', 'Completion report untuk revisi ini belum ada.');
      return ok;

    case 'DONE':
      if (from === 'IN_PROGRESS') {
        if (!(wf.review === 'optional' && ctx.reviewSkippedByPolicy)) {
          return deny('review_required', 'Task harus melewati Review sebelum Done.');
        }
        if (!ctx.hasCompletionReport) return deny('report_missing', 'Jawaban/report belum tersedia.');
        return ok;
      }
      if (from !== 'REVIEW') return deny('invalid', 'Done hanya dari Review.');
      if (ctx.reviewState !== 'approved') return deny('review_not_approved', 'Review belum disetujui.');
      if (ctx.requiresMr && !ctx.mrRecorded) return deny('mr_missing', 'Task kode hanya Done setelah MR tercatat.');
      return ok;
  }
  return deny('invalid', 'Transisi tidak valid.');
}

/** Columns a human may drag a card into (subject to gates). */
export function humanDropTargets(ctx: GateContext): Column[] {
  const cols: Column[] = ['BACKLOG', 'PLAN', 'IN_PROGRESS', 'REVIEW', 'DONE'];
  if (ctx.column === 'NEED_RESPONSE' && ctx.returnStage) cols.push(ctx.returnStage);
  return Array.from(new Set(cols)).filter((c) => canTransition({ ...ctx, actor: 'human' }, c).ok);
}

/** Whether a task type's output requires an MR given the observed diff. */
export function requiresMr(type: TaskType, opts: { repoChanged: boolean; workspaceIsGit: boolean }): boolean {
  const wf = WORKFLOWS[type];
  if (!opts.workspaceIsGit) return false;
  if (wf.mr === 'always') return true;
  if (wf.mr === 'if_repo_changed') return opts.repoChanged;
  return false;
}

/** Short path notation, e.g. "B → [P] → I → R → D". */
export function pathNotation(type: TaskType): string {
  const wf = WORKFLOWS[type];
  const s = (req: StageReq, l: string) => (req === 'required' ? l : req === 'optional' ? `[${l}]` : null);
  return ['B', s(wf.plan, 'P'), s(wf.implement, 'I'), s(wf.review, 'R'), 'D'].filter(Boolean).join(' → ');
}
