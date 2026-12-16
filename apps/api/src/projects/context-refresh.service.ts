import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Task } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { EventsService } from '../events/events.service';
import { AccessService } from '../auth/access.service';
import type { AuthUser } from '../auth/auth.types';
import { parse } from '../common/validation';
import { TasksService } from '../tasks/tasks.service';
import { CONTEXT_REFRESH, ParsedRefresh, parseContextProposals } from './context-refresh';

const AcceptDto = z.object({ content: z.string().min(1).max(50_000).optional(), force: z.boolean().default(false) });

const STATUS_LABEL: Record<string, string> = { accepted: 'diterapkan', rejected: 'ditolak', superseded: 'digantikan usulan yang lebih baru' };

/** A refresh is still under way while its task is open and has not failed (a failed one is retried from its task). */
const isActive = (t: Pick<Task, 'completedAt' | 'canceledAt' | 'execState'>) => !t.completedAt && !t.canceledAt && t.execState !== 'failed';

/**
 * "Isi dengan AI" in a project's Context tab: a read-only task reads every repository of the project and proposes
 * content for the context documents. Nothing is written to a document until a member accepts its proposal,
 * because these documents go into the prompt of every agent session in the project.
 */
@Injectable()
export class ContextRefreshService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private events: EventsService,
    private access: AccessService,
    private tasks: TasksService,
  ) {}

  async start(user: AuthUser, projectId: string) {
    await this.access.requireProject(user, projectId, 'member');
    const open = await this.prisma.task.findMany({ where: { projectId, purpose: CONTEXT_REFRESH, completedAt: null, canceledAt: null, archivedAt: null }, orderBy: { createdAt: 'desc' } });
    const running = open.find(isActive);
    if (running) return { task: { id: running.id, number: running.number }, existing: true };
    const repos = await this.prisma.repository.findMany({ where: { projectId, archivedAt: null }, orderBy: { name: 'asc' }, select: { id: true } });
    if (!repos.length) throw new BadRequestException('Tambahkan repository dulu: agent membaca isi repository untuk mengisi context.');
    const task = await this.tasks.create(
      user,
      {
        projectId,
        title: 'Isi context project dari repository',
        description:
          'Dibuat dari tombol "Isi dengan AI" di tab Context. Agent membaca semua repository project (read-only) dan mengusulkan isi dokumen context. Usulan tidak langsung tersimpan: terima atau tolak per dokumen di tab Context.',
        type: 'QUESTION',
        priority: 'normal',
        repositoryIds: repos.map((r) => r.id),
      },
      { purpose: CONTEXT_REFRESH },
    );
    return { task: { id: task.id, number: task.number }, existing: false };
  }

  async proposals(user: AuthUser, projectId: string) {
    await this.access.requireProject(user, projectId);
    const [pending, docs, last] = await Promise.all([
      this.prisma.contextProposal.findMany({ where: { projectId, status: 'pending' }, orderBy: { name: 'asc' }, include: { task: { select: { number: true } } } }),
      this.prisma.contextDoc.findMany({ where: { projectId }, select: { name: true, version: true } }),
      this.prisma.task.findFirst({
        where: { projectId, purpose: CONTEXT_REFRESH, archivedAt: null },
        orderBy: { createdAt: 'desc' },
        select: { id: true, number: true, column: true, execState: true, substatus: true, phase: true, completedAt: true, canceledAt: true, createdAt: true },
      }),
    ]);
    const versions = new Map(docs.map((d) => [d.name, d.version]));
    return {
      refresh: last ? { ...last, active: isActive(last) } : null,
      proposals: pending.map(({ task, ...p }) => ({ ...p, taskNumber: task.number, currentVersion: versions.get(p.name) ?? null, stale: (versions.get(p.name) ?? null) !== p.baseVersion })),
    };
  }

  /** Stores what the agent of a refresh task proposed; null when its output has no document list. */
  async saveFromRun(task: Task, runId: string, out: Record<string, unknown> | null): Promise<ParsedRefresh | null> {
    const current = await this.prisma.contextDoc.findMany({ where: { projectId: task.projectId }, select: { name: true, content: true, version: true } });
    const parsed = parseContextProposals(out, current);
    if (!parsed) return null;
    await this.prisma.$transaction(async (tx) => {
      const names = parsed.proposals.map((p) => p.name);
      // one open proposal per document: the newest replaces an undecided older one
      if (names.length) await tx.contextProposal.updateMany({ where: { projectId: task.projectId, status: 'pending', name: { in: names } }, data: { status: 'superseded', decidedAt: new Date() } });
      for (const p of parsed.proposals) await tx.contextProposal.create({ data: { projectId: task.projectId, taskId: task.id, runId, ...p } });
      await this.events.emit({ type: 'context.proposed', projectId: task.projectId, taskId: task.id, runId, payload: { names } }, tx);
      await this.audit.log({ actorType: 'agent', action: 'context.propose', targetType: 'task', targetId: task.id, projectId: task.projectId, details: { names, skipped: parsed.skipped } }, tx);
    });
    return parsed;
  }

  /** Writes the proposal (or the member's edit of it) as a new version of the document. */
  async accept(user: AuthUser, proposalId: string, body: unknown) {
    const dto = parse(AcceptDto, body ?? {});
    const p = await this.pending(user, proposalId);
    const content = dto.content ?? p.content;
    return this.prisma.$transaction(async (tx) => {
      const doc = await tx.contextDoc.findUnique({ where: { projectId_name: { projectId: p.projectId, name: p.name } } });
      if (!dto.force && (doc?.version ?? null) !== p.baseVersion) {
        throw new ConflictException({ code: 'context_changed', message: `${p.name} sudah diubah sejak usulan dibuat (versi ${p.baseVersion ?? '-'} → ${doc?.version ?? '-'}).` });
      }
      const claimed = await tx.contextProposal.updateMany({ where: { id: p.id, status: 'pending' }, data: { status: 'accepted', decidedById: user.id, decidedAt: new Date() } });
      if (!claimed.count) throw new ConflictException('Usulan ini baru saja diputuskan orang lain.');
      const saved = await tx.contextDoc.upsert({
        where: { projectId_name: { projectId: p.projectId, name: p.name } },
        update: { content, version: { increment: 1 }, updatedById: user.id },
        create: { projectId: p.projectId, name: p.name, content, updatedById: user.id },
      });
      await this.audit.log({ actorType: 'user', actorId: user.id, action: 'context.update', targetType: 'context_doc', targetId: saved.id, projectId: p.projectId, details: { name: p.name, version: saved.version, proposalId: p.id, taskId: p.taskId, edited: content !== p.content, forced: dto.force } }, tx);
      await this.events.emit({ type: 'context.updated', projectId: p.projectId, taskId: p.taskId, payload: { name: p.name, version: saved.version, proposalId: p.id } }, tx);
      return saved;
    });
  }

  async reject(user: AuthUser, proposalId: string) {
    const p = await this.pending(user, proposalId);
    const claimed = await this.prisma.contextProposal.updateMany({ where: { id: p.id, status: 'pending' }, data: { status: 'rejected', decidedById: user.id, decidedAt: new Date() } });
    if (!claimed.count) throw new ConflictException('Usulan ini baru saja diputuskan orang lain.');
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'context.reject', targetType: 'context_proposal', targetId: p.id, projectId: p.projectId, details: { name: p.name, taskId: p.taskId } });
    await this.events.emit({ type: 'context.updated', projectId: p.projectId, taskId: p.taskId, payload: { name: p.name, proposalId: p.id, rejected: true } });
    return { ok: true };
  }

  private async pending(user: AuthUser, proposalId: string) {
    const p = await this.prisma.contextProposal.findUnique({ where: { id: proposalId } });
    if (!p) throw new NotFoundException('Usulan tidak ditemukan.');
    await this.access.requireProject(user, p.projectId, 'member');
    if (p.status !== 'pending') throw new ConflictException(`Usulan ini sudah ${STATUS_LABEL[p.status] ?? p.status}.`);
    return p;
  }
}
