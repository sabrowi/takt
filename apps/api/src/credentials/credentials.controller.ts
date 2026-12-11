import { Body, Controller, Delete, Get, Param, Post } from '@nestjs/common';
import { CredentialsService } from './credentials.service';
import { CurrentUser } from '../auth/decorators';
import { AccessService } from '../auth/access.service';
import type { AuthUser } from '../auth/auth.types';

@Controller('credentials')
export class CredentialsController {
  constructor(private creds: CredentialsService, private access: AccessService) {}
  @Get()
  list(@CurrentUser() u: AuthUser) {
    this.access.requireAdmin(u);
    return this.creds.list();
  }
  @Post()
  create(@CurrentUser() u: AuthUser, @Body() b: unknown) {
    this.access.requireAdmin(u);
    return this.creds.create(u, b);
  }
  @Post(':id/rotate')
  rotate(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { value: string }) {
    this.access.requireAdmin(u);
    return this.creds.rotate(u, id, b?.value);
  }
  @Delete(':id')
  revoke(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    this.access.requireAdmin(u);
    return this.creds.revoke(u, id);
  }
}
