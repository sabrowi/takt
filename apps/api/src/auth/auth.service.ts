import { Injectable, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { config } from '../config';
import { PrismaService } from '../prisma.service';
import type { AuthUser, SessionIdentity } from './auth.types';

@Injectable()
export class AuthService {
  constructor(private prisma: PrismaService) {}

  async login(email: string, password: string) {
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
    if (!user || !user.active || !(await bcrypt.compare(password, user.passwordHash))) {
      throw new UnauthorizedException('Email atau password salah.');
    }
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    const token = jwt.sign({ sub: user.id, kind: 'user' }, config.jwtSecret, { expiresIn: '7d' });
    return { token, user: this.publicUser(user) };
  }

  publicUser(u: { id: string; email: string; name: string; globalRole: string }): AuthUser {
    return { id: u.id, email: u.email, name: u.name, globalRole: u.globalRole === 'admin' ? 'admin' : 'user', kind: 'user' };
  }

  async verify(token: string): Promise<AuthUser | SessionIdentity> {
    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    } catch {
      throw new UnauthorizedException('Sesi tidak valid.');
    }
    if (payload.kind === 'session') {
      const run = await this.prisma.taskRun.findUnique({ where: { id: payload.runId } });
      if (!run || !['leased', 'running'].includes(run.status)) throw new UnauthorizedException('Session run tidak aktif.');
      return {
        kind: 'session',
        runId: payload.runId,
        taskId: payload.taskId,
        projectId: payload.projectId,
        role: payload.role,
        agentId: payload.agentId,
        tools: payload.tools ?? [],
      };
    }
    const user = await this.prisma.user.findUnique({ where: { id: String(payload.sub) } });
    if (!user || !user.active) throw new UnauthorizedException('User tidak aktif.');
    return this.publicUser(user);
  }

  /** Short-lived token for the internal MCP server; validated against the live run on every call. */
  signSessionToken(s: Omit<SessionIdentity, 'kind'>, ttlSec = 6 * 3600) {
    return jwt.sign({ ...s, kind: 'session' }, config.jwtSecret, { expiresIn: ttlSec });
  }

  hash(password: string) {
    return bcrypt.hash(password, 10);
  }
}
