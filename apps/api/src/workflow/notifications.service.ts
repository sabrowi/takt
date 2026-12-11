import { Injectable } from '@nestjs/common';
import { PrismaService, Tx } from '../prisma.service';
import { projectSettings } from './workflow.service';

export interface NotifyInput {
  kind: 'question' | 'failure' | 'review' | 'mr' | 'quota' | 'info';
  taskId?: string;
  title: string;
  body?: string;
  dedupeKey: string;
}

/** In-app notifications, deduplicated per user + event key (PRD §10). */
@Injectable()
export class NotificationsService {
  constructor(private prisma: PrismaService) {}

  async notifyProject(tx: Tx | undefined, projectId: string, n: NotifyInput) {
    const db = tx ?? this.prisma;
    const project = await db.project.findUnique({ where: { id: projectId } });
    if (!project) return;
    const settings = projectSettings(project.settings);
    if (n.kind !== 'info' && !settings.notifyOn.includes(n.kind)) return;
    const members = await db.membership.findMany({ where: { projectId, role: { in: ['owner', 'member'] } } });
    const admins = await db.user.findMany({ where: { globalRole: 'admin', active: true }, select: { id: true } });
    const userIds = new Set([...members.map((m) => m.userId), ...admins.map((a) => a.id)]);
    for (const userId of userIds) {
      await db.notification.upsert({
        where: { userId_dedupeKey: { userId, dedupeKey: n.dedupeKey } },
        update: {},
        create: { userId, projectId, taskId: n.taskId, kind: n.kind, title: n.title, body: n.body ?? '', dedupeKey: n.dedupeKey },
      });
    }
  }

  async notifyAdmins(n: NotifyInput) {
    const admins = await this.prisma.user.findMany({ where: { globalRole: 'admin', active: true }, select: { id: true } });
    for (const a of admins) {
      await this.prisma.notification.upsert({
        where: { userId_dedupeKey: { userId: a.id, dedupeKey: n.dedupeKey } },
        update: {},
        create: { userId: a.id, kind: n.kind, title: n.title, body: n.body ?? '', dedupeKey: n.dedupeKey, taskId: n.taskId },
      });
    }
  }
}
