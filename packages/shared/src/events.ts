// Realtime event contract (PRD §10 realtime contract, §12 event envelope).

export const EVENT_TYPES = [
  'task.created',
  'task.updated',
  'task.transitioned',
  'task.transition_rejected',
  'task.completed',
  'task.canceled',
  'task.comment',
  'plan.created',
  'plan.approved',
  'question.created',
  'question.answered',
  'approval.decided',
  'run.queued',
  'run.leased',
  'agent.started',
  'agent.message',
  'agent.file.reading',
  'agent.file.editing',
  'agent.command.running',
  'agent.command.finished',
  'agent.tool',
  'agent.question',
  'agent.usage',
  'agent.completed',
  'agent.failed',
  'agent.stopped',
  'agent.handover',
  'agent.activity.unknown',
  'checkpoint.saved',
  'artifact.created',
  'test.result',
  'review.started',
  'review.approved',
  'review.rejected',
  'mr.created',
  'mr.updated',
  'mr.creation_failed',
  'branch.ready',
  'quota.observed',
  'quota.status',
  'quota.exhausted',
  'worker.heartbeat',
  'worker.status',
  'registry.changed',
  'system.notice',
  'context.proposed',
  'context.updated',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface EventEnvelope<P = Record<string, unknown>> {
  eventId: string;
  sequence: number;
  type: EventType | string;
  occurredAt: string;
  projectId: string | null;
  taskId: string | null;
  runId: string | null;
  workerId: string | null;
  payload: P;
  schemaVersion: 1;
}

/** Office activity mapping (PRD §10 Virtual Office). */
export type OfficeActivity = 'rest' | 'reading' | 'typing' | 'terminal' | 'question' | 'paused' | 'handover' | 'done' | 'thinking' | 'unknown';

export function eventToActivity(type: string): OfficeActivity | null {
  switch (type) {
    case 'agent.started':
      return 'thinking';
    case 'agent.file.reading':
      return 'reading';
    case 'agent.file.editing':
      return 'typing';
    case 'agent.command.running':
      return 'terminal';
    case 'agent.question':
    case 'question.created':
      return 'question';
    case 'quota.exhausted':
      return 'paused';
    case 'agent.handover':
      return 'handover';
    case 'agent.completed':
    case 'task.completed':
      return 'done';
    case 'agent.stopped':
    case 'agent.failed':
      return 'rest';
    case 'agent.activity.unknown':
      return 'unknown';
    default:
      return null;
  }
}
