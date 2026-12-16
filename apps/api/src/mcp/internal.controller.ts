import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as fs from 'fs';
import { z } from 'zod';
import { SessionAllowed } from '../auth/decorators';
import type { SessionIdentity } from '../auth/auth.types';
import { PrismaService } from '../prisma.service';
import { QuestionsService } from '../workflow/questions.service';
import { WorkflowService } from '../workflow/workflow.service';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { DataSourcesService } from '../datasources/datasources.service';
import { AuditService } from '../audit/audit.service';
import { EventsService } from '../events/events.service';
import { parse } from '../common/validation';
import { resolveInside } from '../common/paths';

/** Endpoints behind the internal MCP server. Callable only by a live run's session identity, scoped to its task. */
@Controller('internal/session')
@SessionAllowed()
export class InternalSessionController {
  constructor(
    private prisma: PrismaService,
    private questions: QuestionsService,
    private workflow: WorkflowService,
    private artifacts: ArtifactsService,
    private data: DataSourcesService,
    private audit: AuditService,
    private events: EventsService,
  ) {}

  private session(req: { user?: unknown }, tool: string): SessionIdentity {
    const s = req.user as SessionIdentity;
    if (!s || s.kind !== 'session') throw new ForbiddenException('Session identity diperlukan.');
    if (s.tools.length && !s.tools.includes('*') && !s.tools.includes(tool)) throw new ForbiddenException(`Tool ${tool} tidak di-grant untuk sesi ini.`);
    return s;
  }

  private async log(s: SessionIdentity, tool: string, details: Record<string, unknown> = {}) {
    await this.audit.log({ actorType: 'agent', actorId: s.agentId, action: `mcp.tool.${tool}`, targetType: 'run', targetId: s.runId, projectId: s.projectId, details: { taskId: s.taskId, ...details } });
  }

  private async cwd(s: SessionIdentity) {
    const lease = await this.prisma.lease.findFirst({ where: { runId: s.runId, status: 'active' } });
    const ws = lease?.workspaceId ? await this.prisma.workspace.findUnique({ where: { id: lease.workspaceId } }) : null;
    if (!ws) throw new BadRequestException('Workspace sesi tidak ditemukan.');
    return ws.path;
  }

  @Get('context')
  async context(@Req() req: { user?: unknown }) {
    const s = this.session(req, 'get_task_context');
    const task = await this.prisma.task.findUniqueOrThrow({ where: { id: s.taskId } });
    const plan = await this.prisma.plan.findFirst({ where: { taskId: s.taskId, status: 'approved' }, orderBy: { version: 'desc' } });
    const docs = await this.prisma.contextDoc.findMany({ where: { projectId: s.projectId, content: { not: '' } } });
    const answered = await this.prisma.question.findMany({ where: { taskId: s.taskId, status: 'answered' }, orderBy: { answeredAt: 'asc' } });
    await this.log(s, 'get_task_context');
    return {
      task: { key: `TASK-${task.number}`, title: task.title, description: task.description, type: task.type, priority: task.priority },
      plan: plan?.content ?? null,
      approvedDesign: task.approvedDesignVersionId ? { versionId: task.approvedDesignVersionId, hash: task.approvedDesignHash } : null,
      humanAnswers: answered.map((q) => ({ question: q.title, answer: q.answer })),
      contextDocs: docs.map((d) => ({ name: d.name, content: d.content.slice(0, 8000) })),
    };
  }

  @Post('questions')
  async ask(@Req() req: { user?: unknown }, @Body() body: unknown) {
    const s = this.session(req, 'request_human_input');
    const dto = parse(z.object({ title: z.string().min(3).max(300), body: z.string().max(4000).optional(), options: z.array(z.string()).max(8).optional(), recommended: z.string().optional() }), body);
    const run = await this.prisma.taskRun.findUniqueOrThrow({ where: { id: s.runId } });
    const q = await this.prisma.$transaction(async (tx) => {
      const task = await this.workflow.lockTask(tx, s.taskId);
      const question = await this.questions.ask(tx, task, { kind: 'clarification', ...dto, requestingRole: s.role, runId: s.runId, sessionRef: run.sessionRef });
      await this.events.emit({ type: 'agent.question', projectId: s.projectId, taskId: s.taskId, runId: s.runId, payload: { questionId: question.id, title: dto.title } }, tx);
      await tx.$executeRaw`SELECT pg_notify('hw_control', ${'question:' + s.runId})`;
      return question;
    });
    await this.log(s, 'request_human_input', { questionId: q.id });
    return { questionId: q.id, status: 'recorded' };
  }

  @Post('artifacts')
  async publish(@Req() req: { user?: unknown }, @Body() body: unknown) {
    const s = this.session(req, 'publish_artifact');
    const dto = parse(z.object({ path: z.string(), name: z.string().optional(), kind: z.enum(['markdown', 'json', 'csv', 'image', 'attachment', 'log']).default('attachment') }), body);
    const base = await this.cwd(s);
    const abs = resolveInside(base, dto.path);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new BadRequestException('File tidak ditemukan di workspace sesi.');
    const task = await this.prisma.task.findUniqueOrThrow({ where: { id: s.taskId } });
    const { version, artifact } = await this.artifacts.storeContent({ projectId: s.projectId, taskId: s.taskId, stage: task.column, name: (dto.name ?? dto.path.split('/').pop()!).replace(/[^\w.-]/g, '_'), kind: dto.kind, content: fs.readFileSync(abs), createdByType: 'agent', createdById: s.agentId, runId: s.runId });
    await this.log(s, 'publish_artifact', { artifactId: artifact.id, path: dto.path });
    return { artifactId: artifact.id, versionId: version.id, checksum: version.checksum };
  }

  @Post('checkpoint')
  async checkpoint(@Req() req: { user?: unknown }, @Body() body: unknown) {
    const s = this.session(req, 'save_checkpoint');
    const dto = parse(z.object({ stepsDone: z.array(z.string()).default([]), stepsRemaining: z.array(z.string()).default([]), note: z.string().optional() }), body);
    const run = await this.prisma.taskRun.findUniqueOrThrow({ where: { id: s.runId } });
    const output = { ...((run.output as object) ?? {}), progressSteps: dto };
    await this.prisma.taskRun.update({ where: { id: s.runId }, data: { output: output as Prisma.InputJsonValue, progressDone: dto.stepsDone.length, progressTotal: dto.stepsDone.length + dto.stepsRemaining.length } });
    await this.prisma.$executeRaw`SELECT pg_notify('hw_control', ${'checkpoint:' + s.runId})`;
    await this.log(s, 'save_checkpoint', { done: dto.stepsDone.length, remaining: dto.stepsRemaining.length });
    return { status: 'checkpoint requested' };
  }

  @Post('report')
  async report(@Req() req: { user?: unknown }, @Body() body: unknown) {
    const s = this.session(req, 'report_completion');
    const dto = parse(z.object({ narrative: z.record(z.string(), z.any()) }), body);
    const run = await this.prisma.taskRun.findUniqueOrThrow({ where: { id: s.runId } });
    await this.prisma.taskRun.update({ where: { id: s.runId }, data: { output: { ...((run.output as object) ?? {}), narrativeDraft: dto.narrative } as Prisma.InputJsonValue } });
    await this.log(s, 'report_completion');
    return { status: 'narrative stored; git facts and tests are collected by the platform' };
  }

  @Post('data/query')
  async query(@Req() req: { user?: unknown }, @Body() body: unknown) {
    const s = this.session(req, 'query_data_source');
    // the analyst, or the reviewer of a data request (its token lists this one tool) re-checking the results
    if (s.role !== 'data_analyst' && !s.tools.includes('query_data_source')) throw new ForbiddenException('Hanya role data_analyst atau reviewer data request.');
    const dto = parse(z.object({ source: z.string(), sql: z.string() }), body);
    const ds = await this.data.byName(s.projectId, dto.source);
    const res = await this.data.query(ds, dto.sql, { type: 'agent', id: s.agentId, taskId: s.taskId, runId: s.runId });
    return { ...res, rows: res.rows.slice(0, 100), note: res.rows.length > 100 ? 'Hanya 100 baris pertama ditampilkan; gunakan export_data untuk hasil lengkap.' : undefined };
  }

  @Post('data/export')
  async exportData(@Req() req: { user?: unknown }, @Body() body: unknown) {
    const s = this.session(req, 'export_data');
    if (s.role !== 'data_analyst') throw new ForbiddenException('Hanya role data_analyst.');
    const dto = parse(z.object({ source: z.string(), sql: z.string(), format: z.enum(['csv', 'json', 'xlsx']).default('csv') }), body);
    const ds = await this.data.byName(s.projectId, dto.source);
    return this.data.exportQuery(ds, dto.sql, dto.format, { taskId: s.taskId, projectId: s.projectId, runId: s.runId, actor: { type: 'agent', id: s.agentId } });
  }
}
