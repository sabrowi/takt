import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { EventEnvelope } from '@hw/shared';
import { PrismaService, Tx } from '../prisma.service';
import { redactDeep } from '../common/redact';

export interface EmitInput {
  type: string;
  projectId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  workerId?: string | null;
  payload?: Record<string, unknown>;
}

const MAX_PAYLOAD = 16_000;

function boundPayload(p: Record<string, unknown>): Record<string, unknown> {
  const s = JSON.stringify(p);
  if (s.length <= MAX_PAYLOAD) return p;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    out[k] = typeof v === 'string' && v.length > 2000 ? v.slice(0, 2000) + '… [truncated]' : v;
  }
  out.truncated = true;
  return out;
}

export function toEnvelope(e: {
  id: string;
  sequence: bigint;
  type: string;
  occurredAt: Date;
  projectId: string | null;
  taskId: string | null;
  runId: string | null;
  workerId: string | null;
  payload: Prisma.JsonValue;
}): EventEnvelope {
  return {
    eventId: e.id,
    sequence: Number(e.sequence),
    type: e.type,
    occurredAt: e.occurredAt.toISOString(),
    projectId: e.projectId,
    taskId: e.taskId,
    runId: e.runId,
    workerId: e.workerId,
    payload: (e.payload ?? {}) as Record<string, unknown>,
    schemaVersion: 1,
  };
}

/**
 * Durable event log. Rows are inserted inside the caller's transaction; a trigger issues
 * pg_notify after commit, so the realtime gateway never announces uncommitted state.
 * Payloads are redacted and bounded; private reasoning is never stored.
 */
@Injectable()
export class EventsService {
  constructor(private prisma: PrismaService) {}

  async emit(input: EmitInput, tx?: Tx) {
    const db = tx ?? this.prisma;
    const payload = boundPayload(redactDeep(input.payload ?? {}));
    return db.event.create({
      data: {
        type: input.type,
        projectId: input.projectId ?? null,
        taskId: input.taskId ?? null,
        runId: input.runId ?? null,
        workerId: input.workerId ?? null,
        payload: payload as Prisma.InputJsonValue,
      },
    });
  }

  async since(cursor: number, projectIds: string[] | 'all', limit = 500) {
    const where: Prisma.EventWhereInput = { sequence: { gt: BigInt(cursor) } };
    if (projectIds !== 'all') where.OR = [{ projectId: { in: projectIds } }, { projectId: null, taskId: null }];
    const rows = await this.prisma.event.findMany({ where, orderBy: { sequence: 'asc' }, take: limit + 1 });
    return { events: rows.slice(0, limit).map(toEnvelope), hasMore: rows.length > limit };
  }

  async latestSequence(): Promise<number> {
    const r = await this.prisma.event.findFirst({ orderBy: { sequence: 'desc' }, select: { sequence: true } });
    return r ? Number(r.sequence) : 0;
  }
}
