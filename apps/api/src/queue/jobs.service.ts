import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PRIORITY_WEIGHT, Priority } from '@takt/shared';
import { PrismaService, Tx } from '../prisma.service';
import { EventsService } from '../events/events.service';

export interface EnqueueInput {
  kind: string;
  taskId?: string;
  revisionId?: string | null;
  role?: string;
  idempotencyKey: string;
  payload?: Record<string, unknown>;
  priority?: Priority;
  runAfter?: Date;
  maxAttempts?: number;
  projectId?: string;
}

/**
 * Postgres-backed at-least-once job queue (also the outbox for external side effects).
 * Idempotency keys make enqueue safe to repeat after crashes/restarts.
 */
@Injectable()
export class JobsService {
  constructor(private prisma: PrismaService, private events: EventsService) {}

  async enqueue(input: EnqueueInput, tx?: Tx) {
    const db = tx ?? this.prisma;
    const existing = await db.job.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) return { job: existing, created: false };
    const job = await db.job.create({
      data: {
        kind: input.kind,
        taskId: input.taskId,
        revisionId: input.revisionId ?? null,
        role: input.role,
        idempotencyKey: input.idempotencyKey,
        payload: (input.payload ?? {}) as Prisma.InputJsonValue,
        priority: PRIORITY_WEIGHT[input.priority ?? 'normal'],
        runAfter: input.runAfter ?? new Date(),
        maxAttempts: input.maxAttempts ?? 5,
      },
    });
    if (input.taskId) {
      await this.events.emit({ type: 'run.queued', projectId: input.projectId, taskId: input.taskId, payload: { jobId: job.id, kind: job.kind, role: job.role } }, tx);
    }
    return { job, created: true };
  }

  async cancelForTask(taskId: string, tx?: Tx) {
    const db = tx ?? this.prisma;
    await db.job.updateMany({ where: { taskId, status: 'queued' }, data: { status: 'canceled' } });
  }

  async liveJobFor(taskId: string, kinds?: string[], tx?: Tx) {
    const db = tx ?? this.prisma;
    return db.job.findFirst({ where: { taskId, status: { in: ['queued', 'leased'] }, ...(kinds ? { kind: { in: kinds } } : {}) } });
  }
}
