import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { decryptSecret, encryptSecret, fingerprint } from '../common/crypto';
import { registerSecret } from '../common/redact';
import { parse } from '../common/validation';
import type { AuthUser } from '../auth/auth.types';

const CreateDto = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9_.-]{1,63}$/, 'nama: huruf kecil, angka, _ . -'),
  kind: z.enum(['gitlab_token', 'github_token', 'db_password', 'db_url', 'api_key', 'ssh_key', 'generic']),
  value: z.string().min(1).max(20000),
  scope: z.enum(['global', 'project']).default('global'),
  projectId: z.string().uuid().optional(),
});

/** Credential store: only encrypted values in the DB, only references elsewhere, never returned by the API. */
@Injectable()
export class CredentialsService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  list() {
    return this.prisma.credentialRef.findMany({
      where: { revokedAt: null },
      select: { id: true, name: true, kind: true, scope: true, projectId: true, fingerprint: true, createdAt: true, rotatedAt: true },
      orderBy: { name: 'asc' },
    });
  }

  async create(user: AuthUser, body: unknown) {
    const dto = parse(CreateDto, body);
    const exists = await this.prisma.credentialRef.findUnique({ where: { name: dto.name } });
    if (exists && !exists.revokedAt) throw new BadRequestException('Nama credential sudah dipakai.');
    const c = exists
      ? await this.prisma.credentialRef.update({ where: { id: exists.id }, data: { kind: dto.kind, ciphertext: encryptSecret(dto.value), fingerprint: fingerprint(dto.value), revokedAt: null, rotatedAt: new Date(), scope: dto.scope, projectId: dto.projectId } })
      : await this.prisma.credentialRef.create({ data: { name: dto.name, kind: dto.kind, ciphertext: encryptSecret(dto.value), fingerprint: fingerprint(dto.value), scope: dto.scope, projectId: dto.projectId, createdById: user.id } });
    registerSecret(dto.value);
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'credential.create', targetType: 'credential', targetId: c.id, projectId: dto.projectId, details: { name: dto.name, kind: dto.kind } });
    return { id: c.id, name: c.name, kind: c.kind, fingerprint: c.fingerprint };
  }

  async rotate(user: AuthUser, id: string, value: string) {
    if (!value) throw new BadRequestException('Value wajib.');
    const c = await this.prisma.credentialRef.update({ where: { id }, data: { ciphertext: encryptSecret(value), fingerprint: fingerprint(value), rotatedAt: new Date() } });
    registerSecret(value);
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'credential.rotate', targetType: 'credential', targetId: id });
    return { id: c.id, fingerprint: c.fingerprint };
  }

  async revoke(user: AuthUser, id: string) {
    await this.prisma.credentialRef.update({ where: { id }, data: { revokedAt: new Date() } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'credential.revoke', targetType: 'credential', targetId: id });
    return { ok: true };
  }

  /** Decrypt with the metadata needed to use it (kind decides the git username, scope who may use it). */
  async revealRef(id: string): Promise<{ value: string; kind: string; scope: string; projectId: string | null }> {
    const c = await this.prisma.credentialRef.findUnique({ where: { id } });
    if (!c || c.revokedAt) throw new NotFoundException('Credential tidak tersedia.');
    const value = decryptSecret(c.ciphertext);
    registerSecret(value);
    return { value, kind: c.kind, scope: c.scope, projectId: c.projectId };
  }

  /** Decrypt for short-lived materialization inside the worker only. */
  async reveal(id: string): Promise<string> {
    const c = await this.prisma.credentialRef.findUnique({ where: { id } });
    if (!c || c.revokedAt) throw new NotFoundException('Credential tidak tersedia.');
    const v = decryptSecret(c.ciphertext);
    registerSecret(v);
    return v;
  }

  /** Load all secrets into the redactor at boot so they never appear in logs/events. */
  async primeRedactor() {
    const all = await this.prisma.credentialRef.findMany({ where: { revokedAt: null } });
    for (const c of all) {
      try {
        registerSecret(decryptSecret(c.ciphertext));
      } catch {
        /* key mismatch */
      }
    }
  }
}
