import { Body, Controller, Delete, Get, Param, Post } from '@nestjs/common';
import { DataSourcesService } from './datasources.service';
import { PrismaService } from '../prisma.service';
import { AccessService } from '../auth/access.service';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';

@Controller()
export class DataSourcesController {
  constructor(private ds: DataSourcesService, private prisma: PrismaService, private access: AccessService) {}

  @Get('projects/:id/data-sources')
  async list(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.access.requireProject(u, id);
    return this.ds.list(id);
  }
  @Post('projects/:id/data-sources')
  async create(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    await this.access.requireProject(u, id, 'owner');
    return this.ds.create(u, id, b);
  }
  @Delete('data-sources/:id')
  async remove(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const d = await this.prisma.dataSource.findUniqueOrThrow({ where: { id } });
    await this.access.requireProject(u, d.projectId, 'owner');
    return this.ds.remove(u, id);
  }
  /** Interactive read-only query from the dashboard (owner only; evidence logged). */
  @Post('data-sources/:id/query')
  async query(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { sql: string }) {
    const d = await this.prisma.dataSource.findUniqueOrThrow({ where: { id } });
    await this.access.requireProject(u, d.projectId, 'owner');
    return this.ds.query(d, b.sql, { type: 'user', id: u.id });
  }
}
