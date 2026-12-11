import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import type { AuthUser } from './auth.types';

const RANK = { viewer: 1, member: 2, owner: 3 } as const;
export type ProjectRole = keyof typeof RANK;

/**
 * RBAC (PRD §11): Admin manages credentials/agents/policy; Project Owner manages tasks + approvals;
 * Member creates tasks within scope; Viewer is read-only. AI reviewers never get merge permission.
 */
@Injectable()
export class AccessService {
  constructor(private prisma: PrismaService) {}

  isAdmin(user: AuthUser) {
    return user.globalRole === 'admin';
  }

  requireAdmin(user: AuthUser) {
    if (!this.isAdmin(user)) throw new ForbiddenException('Hanya admin.');
  }

  async projectIds(user: AuthUser): Promise<string[] | 'all'> {
    if (this.isAdmin(user)) return 'all';
    const ms = await this.prisma.membership.findMany({ where: { userId: user.id }, select: { projectId: true } });
    return ms.map((m) => m.projectId);
  }

  async roleIn(user: AuthUser, projectId: string): Promise<ProjectRole | 'admin' | null> {
    if (this.isAdmin(user)) return 'admin';
    const m = await this.prisma.membership.findUnique({ where: { userId_projectId: { userId: user.id, projectId } } });
    return (m?.role as ProjectRole) ?? null;
  }

  async requireProject(user: AuthUser, projectId: string, min: ProjectRole = 'viewer') {
    const role = await this.roleIn(user, projectId);
    if (!role) throw new NotFoundException('Project tidak ditemukan.');
    if (role !== 'admin' && RANK[role] < RANK[min]) throw new ForbiddenException(`Butuh role ${min} pada project ini.`);
    return role;
  }

  async requireTask(user: AuthUser, taskId: string, min: ProjectRole = 'viewer') {
    const task = await this.prisma.task.findUnique({ where: { id: taskId } });
    if (!task) throw new NotFoundException('Task tidak ditemukan.');
    await this.requireProject(user, task.projectId, min);
    return task;
  }
}
