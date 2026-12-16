import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { AuditService } from '../audit/audit.service';
import { OrchestratorService } from './orchestrator.service';
import { WorkflowService } from './workflow.service';
import { stableHash } from '../common/crypto';
import type { AuthUser } from '../auth/auth.types';

export interface AnswerInput {
  choice?: string;
  text?: string;
  decision?: 'approved' | 'rejected' | 'revision_requested';
}

/**
 * Applies human answers and approval decisions. Approvals lock the exact target version/hash
 * (PRD §7: developer uses the approved version, not merely the latest).
 */
@Injectable()
export class ResponsesService {
  constructor(
    private prisma: PrismaService,
    private events: EventsService,
    private audit: AuditService,
    private orchestrator: OrchestratorService,
    private workflow: WorkflowService,
  ) {}

  async answer(user: AuthUser, taskId: string, questionId: string, input: AnswerInput) {
    await this.prisma.$transaction(async (tx) => {
      const task = await this.workflow.lockTask(tx, taskId);
      const q = await tx.question.findUnique({ where: { id: questionId } });
      if (!q || q.taskId !== taskId) throw new NotFoundException('Pertanyaan tidak ditemukan.');
      if (q.status !== 'open') throw new ConflictException('Pertanyaan sudah dijawab.');
      const isApproval = q.kind.startsWith('approval_') || q.kind === 'escalation' || q.kind === 'scope_change';
      const decision = input.decision ?? (isApproval ? this.decisionFromChoice(input.choice) : undefined);
      if (isApproval && !decision) throw new BadRequestException('Approval membutuhkan keputusan approve / reject / request revision.');
      if (!isApproval && !input.choice && !input.text?.trim()) throw new BadRequestException('Jawaban tidak boleh kosong.');

      await tx.question.update({
        where: { id: q.id },
        data: { status: 'answered', answer: { choice: input.choice ?? null, text: input.text ?? null, decision: decision ?? null } as Prisma.InputJsonValue, responderId: user.id, answeredAt: new Date() },
      });

      if (isApproval && q.targetType && q.targetId) {
        await tx.approval.create({ data: { taskId, questionId: q.id, targetType: q.targetType, targetId: q.targetId, targetHash: q.targetHash, decision: decision!, decidedById: user.id, comment: input.text ?? null } });
      }

      switch (q.kind) {
        case 'approval_plan': {
          const plan = await tx.plan.findUnique({ where: { id: q.targetId! } });
          if (!plan) break;
          if (stableHash(plan.content) !== q.targetHash) throw new ConflictException('Plan berubah sejak approval diminta.');
          if (decision === 'approved') {
            await tx.plan.updateMany({ where: { taskId, status: 'approved' }, data: { status: 'superseded' } });
            await tx.plan.update({ where: { id: plan.id }, data: { status: 'approved', approvedById: user.id, approvedAt: new Date() } });
            await this.events.emit({ type: 'plan.approved', projectId: task.projectId, taskId, payload: { planId: plan.id, version: plan.version } }, tx);
          } else {
            await tx.plan.update({ where: { id: plan.id }, data: { status: 'rejected', feedback: input.text ?? 'Ditolak tanpa catatan.' } });
          }
          break;
        }
        case 'approval_design': {
          const v = await tx.artifactVersion.findUnique({ where: { id: q.targetId! } });
          if (!v) break;
          if (v.checksum !== q.targetHash) throw new ConflictException('Artifact desain berubah sejak approval diminta.');
          if (decision === 'approved') {
            await tx.artifactVersion.update({ where: { id: v.id }, data: { approvalStatus: 'approved', approvedById: user.id, approvedAt: new Date() } });
            await tx.task.update({ where: { id: taskId }, data: { approvedDesignVersionId: v.id, approvedDesignHash: v.checksum, substatus: null } });
          } else {
            await tx.artifactVersion.update({ where: { id: v.id }, data: { approvalStatus: 'rejected' } });
            // a material change invalidates any earlier approval
            await tx.task.update({ where: { id: taskId }, data: { approvedDesignVersionId: null, approvedDesignHash: null } });
          }
          break;
        }
        case 'clarification': {
          if (q.blockingStage === 'PLAN') {
            const draft = await tx.plan.findFirst({ where: { taskId, status: 'draft' }, orderBy: { version: 'desc' } });
            if (draft) await tx.plan.update({ where: { id: draft.id }, data: { status: 'superseded' } });
          }
          break;
        }
        case 'approval_command': {
          if (decision === 'approved' && q.targetType === 'command') {
            await tx.auditLog.create({ data: { actorType: 'user', actorId: user.id, action: 'permission.granted', targetType: 'task', targetId: taskId, projectId: task.projectId, details: { command: q.targetId } } });
          }
          break;
        }
        case 'escalation': {
          if (decision === 'approved') {
            // a human grants one more revision round: open the next revision and send the task back to Backlog
            const current = task.currentRevisionId ? await tx.revision.findUnique({ where: { id: task.currentRevisionId } }) : null;
            const next = await tx.revision.create({ data: { taskId, number: (current?.number ?? 0) + 1, kind: 'light', status: 'open', branch: current?.branch, baseSha: current?.baseSha, feedback: input.text ?? null } });
            await tx.task.update({ where: { id: taskId }, data: { currentRevisionId: next.id, revisionCount: { increment: 1 } } });
            if (task.column !== 'BACKLOG') await this.workflow.transition(taskId, 'BACKLOG', { type: 'system' }, { reason: 'escalation_approved', substatus: 'revision_required', execState: 'idle' }, tx);
            else await tx.task.update({ where: { id: taskId }, data: { substatus: 'revision_required', execState: 'idle' } });
            await tx.comment.create({ data: { taskId, authorKind: 'orchestrator', body: `Revisi ${next.number} disetujui manusia setelah eskalasi.${input.text ? ` Catatan: ${input.text}` : ''}` } });
          } else if (decision === 'rejected') {
            await tx.task.update({ where: { id: taskId }, data: { canceledAt: new Date(), execState: 'canceled', substatus: 'archived' } });
          }
          break;
        }
      }

      await this.events.emit({ type: isApproval ? 'approval.decided' : 'question.answered', projectId: task.projectId, taskId, payload: { questionId: q.id, kind: q.kind, decision: decision ?? null } }, tx);
      await this.audit.log({ actorType: 'user', actorId: user.id, action: isApproval ? 'approval.decide' : 'question.answer', targetType: q.targetType ?? 'question', targetId: q.targetId ?? q.id, projectId: task.projectId, details: { kind: q.kind, decision, choice: input.choice } }, tx);
    });
    await this.orchestrator.advance(taskId);
  }

  private decisionFromChoice(choice?: string): AnswerInput['decision'] {
    if (!choice) return undefined;
    const c = choice.toLowerCase();
    if (c.startsWith('approve') || c === 'setujui' || c === 'yes') return 'approved';
    if (c.includes('revision') || c.includes('revisi')) return 'revision_requested';
    if (c.startsWith('reject') || c === 'tolak' || c === 'no' || c.startsWith('cancel')) return 'rejected';
    return undefined;
  }
}
