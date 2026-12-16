import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService } from './auth.service';
import { IS_PUBLIC, SESSION_OK } from './decorators';

export const SESSION_COOKIE = 'takt_session';
export const LEGACY_SESSION_COOKIE = 'hw_session';

export function extractToken(req: { headers: Record<string, string | string[] | undefined>; cookies?: Record<string, string> }): string | null {
  const h = req.headers['authorization'];
  if (typeof h === 'string' && h.startsWith('Bearer ')) return h.slice(7);
  return req.cookies?.[SESSION_COOKIE] ?? req.cookies?.[LEGACY_SESSION_COOKIE] ?? null;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private reflector: Reflector, private auth: AuthService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;
    const req = ctx.switchToHttp().getRequest();
    const token = extractToken(req);
    if (!token) throw new UnauthorizedException('Login diperlukan.');
    const principal = await this.auth.verify(token);
    if (principal.kind === 'session') {
      const ok = this.reflector.getAllAndOverride<boolean>(SESSION_OK, [ctx.getHandler(), ctx.getClass()]);
      if (!ok) throw new ForbiddenException('Session identity tidak boleh memanggil endpoint ini.');
    }
    req.user = principal;
    return true;
  }
}
