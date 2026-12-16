import { Body, Controller, Get, HttpException, HttpStatus, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AuthService } from './auth.service';
import { CurrentUser, Public } from './decorators';
import { LEGACY_SESSION_COOKIE, SESSION_COOKIE } from './auth.guard';
import type { AuthUser } from './auth.types';
import { parse } from '../common/validation';
import { AuditService } from '../audit/audit.service';

const LoginDto = z.object({ email: z.string().email(), password: z.string().min(1) });

/** Brute-force guard: 5 failed logins per email+IP within 15 minutes locks that pair for 15 minutes. */
const WINDOW_MS = 15 * 60_000;
const MAX_FAILS = 5;
const failures = new Map<string, { count: number; first: number; lockedUntil: number }>();

function clientIp(req: Request) {
  return (req.ip ?? req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
}

@Controller('auth')
export class AuthController {
  constructor(private auth: AuthService, private audit: AuditService) {}

  @Public()
  @Post('login')
  async login(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const dto = parse(LoginDto, body);
    const key = `${dto.email.toLowerCase()}|${clientIp(req)}`;
    const now = Date.now();
    const f = failures.get(key);
    if (f && f.lockedUntil > now) {
      throw new HttpException(`Terlalu banyak percobaan login. Coba lagi dalam ${Math.ceil((f.lockedUntil - now) / 60_000)} menit.`, HttpStatus.TOO_MANY_REQUESTS);
    }
    try {
      const { token, user } = await this.auth.login(dto.email, dto.password);
      failures.delete(key);
      // Secure cookie when served over HTTPS (directly or behind a TLS-terminating proxy) or when forced by env.
      const secure = process.env.TAKT_COOKIE_SECURE === 'true' || process.env.HW_COOKIE_SECURE === 'true' || req.secure || req.headers['x-forwarded-proto'] === 'https';
      res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure, maxAge: 7 * 24 * 3600 * 1000, path: '/' });
      return { user };
    } catch (e) {
      const cur = f && now - f.first < WINDOW_MS ? f : { count: 0, first: now, lockedUntil: 0 };
      cur.count += 1;
      if (cur.count >= MAX_FAILS) {
        cur.lockedUntil = now + WINDOW_MS;
        await this.audit.log({ actorType: 'system', action: 'auth.login.locked', targetType: 'user', targetId: dto.email.toLowerCase(), details: { ip: clientIp(req), failures: cur.count } });
      }
      failures.set(key, cur);
      throw e;
    }
  }

  @Public()
  @Post('logout')
  logout(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.clearCookie(LEGACY_SESSION_COOKIE, { path: '/' });
    return { ok: true };
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return { user };
  }
}
