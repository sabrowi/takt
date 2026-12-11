import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { AccessService } from '../auth/access.service';
import { AuthService } from '../auth/auth.service';
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { MissionService } from './mission.service';
import { parse } from '../common/validation';

const UserDto = z.object({ email: z.string().email(), name: z.string().min(1).max(100), password: z.string().min(10), globalRole: z.enum(['admin', 'user']).default('user') });
const SETTING_KEYS = ['retention', 'notifications', 'ui'] as const;

@Controller()
export class MissionController {
  constructor(private mission: MissionService, private access: AccessService, private prisma: PrismaService, private audit: AuditService, private auth: AuthService) {}

  @Get('overview')
  async overview(@CurrentUser() user: AuthUser) {
    return this.mission.overview(await this.access.projectIds(user));
  }

  @Get('mission')
  async snapshot(@CurrentUser() user: AuthUser) {
    return this.mission.snapshot(await this.access.projectIds(user));
  }

  @Get('network')
  async network(@CurrentUser() user: AuthUser) {
    return this.mission.network(await this.access.projectIds(user));
  }

  @Get('workers')
  async workers() {
    const workers = await this.prisma.worker.findMany({ where: { OR: [{ status: 'online' }, { lastHeartbeatAt: { gt: new Date(Date.now() - 3600_000) } }] }, orderBy: { lastHeartbeatAt: 'desc' } });
    const leases = await this.prisma.lease.findMany({ where: { status: 'active' } });
    return workers.map((w) => ({ ...w, stale: Date.now() - w.lastHeartbeatAt.getTime() > 60_000, leases: leases.filter((l) => l.workerId === w.id).map((l) => ({ ...l, fencingToken: l.fencingToken.toString() })) }));
  }

  @Get('audit')
  async auditLog(@CurrentUser() user: AuthUser, @Query() q: { projectId?: string; action?: string; actorType?: string; limit?: string; before?: string }) {
    const ids = await this.access.projectIds(user);
    if (ids !== 'all') {
      // project owners can read their projects' audit trail; global entries are admin-only
      const owned: string[] = [];
      for (const id of ids) if ((await this.access.roleIn(user, id)) === 'owner') owned.push(id);
      return this.mission.audit(owned, { ...q, limit: q.limit ? Number(q.limit) : undefined });
    }
    return this.mission.audit('all', { ...q, limit: q.limit ? Number(q.limit) : undefined });
  }

  // ── users & memberships (admin) ──
  @Get('users')
  async users(@CurrentUser() user: AuthUser) {
    this.access.requireAdmin(user);
    const users = await this.prisma.user.findMany({ include: { memberships: { include: { project: { select: { key: true, name: true } } } } }, orderBy: { createdAt: 'asc' } });
    return users.map(({ passwordHash: _p, ...u }) => u);
  }

  @Post('users')
  async createUser(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    this.access.requireAdmin(user);
    const dto = parse(UserDto, body);
    if (await this.prisma.user.findUnique({ where: { email: dto.email.toLowerCase() } })) throw new BadRequestException('Email sudah terdaftar.');
    const u = await this.prisma.user.create({ data: { email: dto.email.toLowerCase(), name: dto.name, globalRole: dto.globalRole, passwordHash: await this.auth.hash(dto.password) } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'user.created', targetType: 'user', targetId: u.id, details: { globalRole: dto.globalRole } });
    const { passwordHash: _p, ...rest } = u;
    return rest;
  }

  @Patch('users/:id')
  async updateUser(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    this.access.requireAdmin(user);
    const dto = parse(z.object({ name: z.string().optional(), active: z.boolean().optional(), globalRole: z.enum(['admin', 'user']).optional(), password: z.string().min(10).optional() }), body);
    if (id === user.id && (dto.active === false || dto.globalRole === 'user')) throw new BadRequestException('Tidak bisa menonaktifkan/menurunkan akun sendiri.');
    const u = await this.prisma.user.update({ where: { id }, data: { name: dto.name, active: dto.active, globalRole: dto.globalRole, passwordHash: dto.password ? await this.auth.hash(dto.password) : undefined } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'user.updated', targetType: 'user', targetId: id, details: { ...dto, password: dto.password ? '[changed]' : undefined } });
    const { passwordHash: _p, ...rest } = u;
    return rest;
  }

  // ── global settings (admin) ──
  @Get('settings')
  async settings() {
    const rows = await this.prisma.setting.findMany();
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  @Put('settings/:key')
  async setSetting(@CurrentUser() user: AuthUser, @Param('key') key: string, @Body() body: unknown) {
    this.access.requireAdmin(user);
    if (!SETTING_KEYS.includes(key as (typeof SETTING_KEYS)[number])) throw new BadRequestException(`Key tidak dikenal. Pilihan: ${SETTING_KEYS.join(', ')}`);
    const value = parse(z.record(z.string(), z.any()), body);
    const s = await this.prisma.setting.upsert({ where: { key }, update: { value: value as Prisma.InputJsonValue }, create: { key, value: value as Prisma.InputJsonValue } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'settings.updated', targetType: 'setting', targetId: key, details: value });
    return s;
  }
}
