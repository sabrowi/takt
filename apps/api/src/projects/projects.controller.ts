import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ProjectsService } from './projects.service';
import { ContextRefreshService } from './context-refresh.service';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';

@Controller()
export class ProjectsController {
  constructor(private projects: ProjectsService, private contextRefresh: ContextRefreshService) {}

  @Get('projects')
  list(@CurrentUser() u: AuthUser) {
    return this.projects.list(u);
  }
  @Post('projects')
  create(@CurrentUser() u: AuthUser, @Body() b: unknown) {
    return this.projects.create(u, b);
  }
  @Get('projects/:id')
  get(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.projects.get(u, id);
  }
  @Patch('projects/:id')
  update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    return this.projects.update(u, id, b);
  }
  @Put('projects/:id/settings')
  settings(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    return this.projects.updateSettings(u, id, b);
  }
  @Put('projects/:id/roles/:role')
  projectRole(@CurrentUser() u: AuthUser, @Param('id') id: string, @Param('role') role: string, @Body() b: { fallback: Array<{ agentId: string; modelId?: string }> }) {
    return this.projects.setRoleConfig(u, id, role, b?.fallback ?? []);
  }
  @Put('roles/:role')
  globalRole(@CurrentUser() u: AuthUser, @Param('role') role: string, @Body() b: { fallback: Array<{ agentId: string; modelId?: string }> }) {
    return this.projects.setRoleConfig(u, null, role, b?.fallback ?? []);
  }
  @Post('projects/:id/members')
  addMember(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { email: string; role: string }) {
    return this.projects.addMember(u, id, b.email, b.role);
  }
  @Delete('projects/:id/members/:userId')
  removeMember(@CurrentUser() u: AuthUser, @Param('id') id: string, @Param('userId') userId: string) {
    return this.projects.removeMember(u, id, userId);
  }
  @Get('projects/:id/repositories')
  async repos(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return (await this.projects.get(u, id)).repositories;
  }
  @Post('projects/:id/repositories')
  addRepo(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    return this.projects.addRepository(u, id, b);
  }
  @Patch('repositories/:id')
  updateRepo(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    return this.projects.updateRepository(u, id, b);
  }
  @Delete('repositories/:id')
  archiveRepo(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.projects.archiveRepository(u, id);
  }
  @Get('projects/:id/context')
  context(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.projects.contextDocs(u, id);
  }
  @Put('projects/:id/context/:name')
  saveContext(@CurrentUser() u: AuthUser, @Param('id') id: string, @Param('name') name: string, @Body() b: { content: string }) {
    return this.projects.saveContextDoc(u, id, name, b?.content ?? '');
  }
  @Post('projects/:id/context/refresh')
  refreshContext(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.contextRefresh.start(u, id);
  }
  @Get('projects/:id/context/proposals')
  contextProposals(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.contextRefresh.proposals(u, id);
  }
  @Post('context-proposals/:id/accept')
  acceptProposal(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    return this.contextRefresh.accept(u, id, b);
  }
  @Post('context-proposals/:id/reject')
  rejectProposal(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.contextRefresh.reject(u, id);
  }
  @Get('workers/fs/browse')
  browse(@CurrentUser() u: AuthUser, @Query('path') p?: string) {
    return this.projects.browse(u, p);
  }
}
