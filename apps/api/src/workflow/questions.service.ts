import { Injectable } from '@nestjs/common';
import { Prisma, Question, Task } from '@prisma/client';
import { Column } from '@takt/shared';
import { PrismaService, Tx } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { WorkflowService } from './workflow.service';
import { NotificationsService } from './notifications.service';

export interface NewQuestion {
  kind: 'clarification' | 'approval_plan' | 'approval_design' | 'approval_command' | 'approval_security' | 'scope_change' | 'escalation';
  title: string;
  body?: string;
  options?: string[];
  recommended?: string;
  allowFreeText?: boolean;
  attachments?: unknown[];
  requestingRole?: string;
  runId?: string | null;
  sessionRef?: string | null;
  blocking?: boolean;
  deadline?: Date | null;
  targetType?: string;
  targetId?: string;
  targetHash?: string;
}

/**
 * Human-in-the-loop store (PRD §7). Creating a blocking question moves the task to Need Response
 * and remembers the stage it came from; answering it lets the orchestrator return the task there.
 */
@Injectable()
export class QuestionsService {
  constructor(
    private prisma: PrismaService,
    private events: EventsService,
    private workflow: WorkflowService,
    private notifications: NotificationsService,
  ) {}

  async ask(tx: Tx, task: Task, q: NewQuestion): Promise<Question> {
    const blocking = q.blocking ?? true;
    const stage = (task.column === 'NEED_RESPONSE' ? task.returnStage : task.column) as Column;
    const question = await tx.question.create({
      data: {
        taskId: task.id,
        kind: q.kind,
        title: q.title,
        body: q.body ?? '',
        options: (q.options ?? []) as Prisma.InputJsonValue,
        recommended: q.recommended,
        allowFreeText: q.allowFreeText ?? true,
        attachments: (q.attachments ?? []) as Prisma.InputJsonValue,
        requestingRole: q.requestingRole,
        runId: q.runId ?? null,
        sessionRef: q.sessionRef ?? null,
        blockingStage: stage,
        blocking,
        deadline: q.deadline ?? null,
        targetType: q.targetType,
        targetId: q.targetId,
        targetHash: q.targetHash,
      },
    });
    await this.events.emit({ type: 'question.created', projectId: task.projectId, taskId: task.id, runId: q.runId ?? null, payload: { questionId: question.id, kind: q.kind, title: q.title, blocking, stage } }, tx);
    if (blocking && task.column !== 'NEED_RESPONSE' && task.column !== 'DONE') {
      await this.workflow.transition(task.id, 'NEED_RESPONSE', { type: 'system' }, { returnStage: stage, reason: `question:${q.kind}` }, tx);
    }
    await this.notifications.notifyProject(tx, task.projectId, {
      kind: 'question',
      taskId: task.id,
      title: `Butuh respons: ${q.title}`,
      body: `TASK-${task.number} · ${task.title}`,
      dedupeKey: `question:${question.id}`,
    });
    return question;
  }

  openFor(taskId: string, tx?: Tx) {
    return (tx ?? this.prisma).question.findMany({ where: { taskId, status: 'open' }, orderBy: { createdAt: 'asc' } });
  }
}
