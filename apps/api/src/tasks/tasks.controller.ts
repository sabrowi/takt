import { Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { TasksService } from './tasks.service';
import { ResponsesService } from '../workflow/responses.service';
import { CurrentUser } from '../auth/decorators';
import { AccessService } from '../auth/access.service';
import { EventsService } from '../events/events.service';
import { PrismaService } from '../prisma.service';
import type { AuthUser } from '../auth/auth.types';
import { toEnvelope } from '../events/events.service';

@Controller()
export class TasksController {
  constructor(
    private tasks: TasksService,
    private responses: ResponsesService,
    private access: AccessService,
    private events: EventsService,
    private prisma: PrismaService,
  ) {}

  @Get('tasks')
  list(@CurrentUser() user: AuthUser, @Query() q: Record<string, string>) {
    return this.tasks.list(user, q);
  }

  @Post('tasks')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.tasks.create(user, body);
  }

  @Get('tasks/:id')
  detail(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.tasks.detail(user, id);
  }

  @Post('tasks/:id/transition')
  transition(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.tasks.transition(user, id, body);
  }

  @Post('tasks/:id/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.tasks.cancel(user, id, body?.reason);
  }

  @Post('tasks/:id/retry')
  retry(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.tasks.retry(user, id);
  }

  @Post('tasks/:id/resume')
  resume(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.tasks.resume(user, id);
  }

  @Post('tasks/:id/comments')
  comment(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: { body: string }) {
    return this.tasks.comment(user, id, body?.body);
  }

  @Post('tasks/:id/dependencies')
  addDep(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: { dependsOnId: string }) {
    return this.tasks.addDependency(user, id, body?.dependsOnId);
  }

  @Delete('tasks/:id/dependencies/:depId')
  removeDep(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('depId') depId: string) {
    return this.tasks.removeDependency(user, id, depId);
  }

  @Post('tasks/:id/questions/:qid/answer')
  async answer(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('qid') qid: string, @Body() body: { choice?: string; text?: string; decision?: 'approved' | 'rejected' | 'revision_requested' }) {
    const task = await this.access.requireTask(user, id, 'member');
    const q = await this.prisma.question.findUnique({ where: { id: qid } });
    // approvals (plan/design/security/escalation) need project owner rights
    if (q && (q.kind.startsWith('approval_') || q.kind === 'escalation')) await this.access.requireProject(user, task.projectId, 'owner');
    await this.responses.answer(user, id, qid, body ?? {});
    return { ok: true };
  }

  @Post('approvals/:questionId/decision')
  async decision(@CurrentUser() user: AuthUser, @Param('questionId') qid: string, @Body() body: { decision: 'approved' | 'rejected' | 'revision_requested'; comment?: string }) {
    const q = await this.prisma.question.findUniqueOrThrow({ where: { id: qid } });
    const task = await this.access.requireTask(user, q.taskId, 'owner');
    await this.responses.answer(user, task.id, qid, { decision: body.decision, text: body.comment });
    return { ok: true };
  }

  @Post('tasks/:id/tests/:testId/waive')
  waive(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('testId') testId: string, @Body() body: { reason: string }) {
    return this.tasks.waiveTest(user, id, testId, body?.reason);
  }

  @Post('tasks/:id/findings/:fid/waive')
  waiveFinding(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('fid') fid: string, @Body() body: { reason: string }) {
    return this.tasks.waiveFinding(user, id, fid, body?.reason);
  }

  @Get('tasks/:id/events')
  async taskEvents(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    await this.access.requireTask(user, id, 'viewer');
    const rows = await this.prisma.event.findMany({
      where: { taskId: id, ...(cursor ? { sequence: { gt: BigInt(cursor) } } : {}) },
      orderBy: { sequence: 'asc' },
      take: Math.min(Number(limit ?? 1000), 2000),
    });
    return rows.map(toEnvelope);
  }

  @Post('runs/:id/stop')
  stop(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.tasks.stopRun(user, id, 'stop');
  }

  @Post('runs/:id/pause')
  pause(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.tasks.stopRun(user, id, 'pause');
  }

  @Get('inbox')
  async inbox(@CurrentUser() user: AuthUser) {
    const ids = await this.access.projectIds(user);
    const questions = await this.prisma.question.findMany({
      where: { status: 'open', ...(ids === 'all' ? {} : { taskId: { in: (await this.prisma.task.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((t) => t.id) } }) },
      orderBy: { createdAt: 'asc' },
    });
    const tasks = await this.prisma.task.findMany({ where: { id: { in: questions.map((q) => q.taskId) } }, include: { project: { select: { key: true, name: true } } } });
    const tmap = new Map(tasks.map((t) => [t.id, t]));
    return questions.map((q) => {
      const t = tmap.get(q.taskId)!;
      return { ...q, task: { id: t.id, key: `TASK-${t.number}`, title: t.title, type: t.type, priority: t.priority, project: t.project, column: t.column, returnStage: t.returnStage } };
    });
  }

  @Get('events')
  async eventsSince(@CurrentUser() user: AuthUser, @Query('cursor') cursor?: string) {
    const ids = await this.access.projectIds(user);
    return this.events.since(Number(cursor ?? 0), ids, 500);
  }

  @Get('events/recent')
  async eventsRecent(@CurrentUser() user: AuthUser, @Query('limit') limit?: string, @Query('types') types?: string) {
    const ids = await this.access.projectIds(user);
    return this.events.recent(ids, Number(limit ?? 80) || 80, types ? types.split(',').filter(Boolean).slice(0, 40) : undefined);
  }

  @Get('notifications')
  notifications(@CurrentUser() user: AuthUser) {
    return this.prisma.notification.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, take: 100 });
  }

  @Post('notifications/read')
  async readAll(@CurrentUser() user: AuthUser, @Body() body: { ids?: string[] }) {
    await this.prisma.notification.updateMany({ where: { userId: user.id, readAt: null, ...(body?.ids ? { id: { in: body.ids } } : {}) }, data: { readAt: new Date() } });
    return { ok: true };
  }
}
