// Canonical enums shared by API, worker and web. Values are persisted as strings.

export const COLUMNS = ['BACKLOG', 'PLAN', 'NEED_RESPONSE', 'IN_PROGRESS', 'REVIEW', 'DONE'] as const;
export type Column = (typeof COLUMNS)[number];

export const COLUMN_LABELS: Record<Column, string> = {
  BACKLOG: 'Backlog',
  PLAN: 'Plan / Analysis',
  NEED_RESPONSE: 'Need Response',
  IN_PROGRESS: 'In Progress',
  REVIEW: 'Review',
  DONE: 'Done',
};

export const TASK_TYPES = [
  'FEATURE',
  'BUG_FIX',
  'HOTFIX',
  'QUESTION',
  'DATA_REQUEST',
  'INVESTIGATION',
  'REFACTOR',
  'DOCUMENTATION',
  'MAINTENANCE',
  'CODE_REVIEW',
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** Execution state is separate from the Kanban column (PRD §3 task lifecycle). */
export const EXEC_STATES = [
  'idle',
  'queued',
  'leased',
  'running',
  'paused',
  'waiting_quota',
  'retrying',
  'failed',
  'canceled',
] as const;
export type ExecState = (typeof EXEC_STATES)[number];

/** Free-form substatus markers shown on cards; not a second source of truth for the column. */
export const SUBSTATUSES = [
  'revision_required',
  'waiting_quota',
  'paused_quota',
  'waiting_capability',
  'waiting_dependency',
  'awaiting_plan_approval',
  'awaiting_design_approval',
  'finalizing',
  'mr_creation_failed',
  'escalated',
  'archived',
] as const;
export type Substatus = (typeof SUBSTATUSES)[number];

export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_WEIGHT: Record<Priority, number> = { low: 1, normal: 2, high: 3, urgent: 4 };

export const ROLES = ['orchestrator', 'planner', 'designer', 'developer', 'reviewer', 'researcher', 'data_analyst'] as const;
export type AgentRole = (typeof ROLES)[number];

export const ROLE_LABELS: Record<AgentRole, string> = {
  orchestrator: 'Orchestrator',
  planner: 'Planner',
  designer: 'Designer',
  developer: 'Developer',
  reviewer: 'Reviewer',
  researcher: 'Researcher',
  data_analyst: 'Data Analyst',
};

/** Roles that may write to an isolated workspace. Everything else runs read-only. */
export const WRITE_ROLES: AgentRole[] = ['developer', 'designer'];

export const HUMAN_ROLES = ['admin', 'owner', 'member', 'viewer'] as const;
export type HumanRole = (typeof HUMAN_ROLES)[number];

export const RUN_STATUSES = ['queued', 'leased', 'running', 'succeeded', 'failed', 'stopped', 'suspended', 'lost'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const JOB_KINDS = ['triage', 'plan', 'design', 'implement', 'answer', 'review', 'create_mr', 'reconcile_mr', 'gc'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export const QUOTA_STATUSES = [
  'available',
  'busy',
  'near_limit',
  'exhausted',
  'rate_limited',
  'unknown',
  'stale',
  'budget_exceeded',
  'auth_required',
  'offline',
  'disabled',
] as const;
export type QuotaStatus = (typeof QUOTA_STATUSES)[number];

export const QUOTA_STATUS_LABELS: Record<QuotaStatus, string> = {
  available: 'Available',
  busy: 'Busy',
  near_limit: 'Near Limit',
  exhausted: 'Quota Exhausted',
  rate_limited: 'Rate Limited',
  unknown: 'Usage Unknown',
  stale: 'Usage Stale',
  budget_exceeded: 'Budget Exceeded',
  auth_required: 'Auth Required',
  offline: 'Offline',
  disabled: 'Disabled',
};

export const FINDING_SEVERITIES = ['critical', 'major', 'minor', 'info'] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const TEST_STATUSES = ['passed', 'failed', 'not_run', 'waived', 'error'] as const;
export type TestStatus = (typeof TEST_STATUSES)[number];

export const ARTIFACT_KINDS = ['markdown', 'json', 'html_bundle', 'image', 'csv', 'xlsx', 'diff', 'test_log', 'attachment', 'log'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const MR_STATUSES = ['open', 'ci_running', 'ci_passed', 'ci_failed', 'merged', 'closed'] as const;
export type MrStatus = (typeof MR_STATUSES)[number];

export const DESIGN_MODES = ['auto', 'always', 'manual', 'disabled'] as const;
export type DesignMode = (typeof DESIGN_MODES)[number];

export const WORKSPACE_KINDS = ['remote_git', 'local_git', 'local_dir'] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

/** Each project context document is cut at this many characters when it goes into an agent prompt. */
export const CONTEXT_DOC_LIMIT = 6000;
