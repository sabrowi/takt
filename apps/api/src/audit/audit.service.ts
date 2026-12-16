import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, Tx } from '../prisma.service';
import { redactDeep } from '../common/redact';

export interface AuditEntry {
  actorType: 'user' | 'system' | 'orchestrator' | 'hermes' | 'agent' | 'webhook';
  actorId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  projectId?: string | null;
  details?: Record<string, unknown>;
}

/** Append-only audit trail: tool calls, approvals, skill installs, permission changes, Git side effects. */
@Injectable()
export class AuditService {
  constructor(private prisma: PrismaService) {}

  log(entry: AuditEntry, tx?: Tx) {
    const db = tx ?? this.prisma;
    return db.auditLog.create({
      data: {
        actorType: entry.actorType,
        actorId: entry.actorId ?? null,
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId,
        projectId: entry.projectId ?? null,
        details: redactDeep(entry.details ?? {}) as Prisma.InputJsonValue,
      },
    });
  }
}
