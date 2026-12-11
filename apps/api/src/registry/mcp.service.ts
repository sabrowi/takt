import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { McpVersion, Prisma } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { EventsService } from '../events/events.service';
import { CredentialsService } from '../credentials/credentials.service';
import { stableHash } from '../common/crypto';
import { parse } from '../common/validation';
import { scrubbedEnv } from '../common/exec';
import type { AuthUser } from '../auth/auth.types';

export const McpDefDto = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,40}$/),
  name: z.string().min(2).max(80),
  description: z.string().max(2000).default(''),
  transport: z.enum(['stdio', 'http']),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  url: z.string().url().optional(),
  envRefs: z.record(z.string(), z.string().uuid()).default({}),
  headerRefs: z.record(z.string(), z.string().uuid()).default({}),
  requiredScopes: z.array(z.string()).default([]),
  timeoutMs: z.number().int().min(1000).max(300000).default(30000),
});

const DANGEROUS_ARGS = /docker\.sock|--privileged|\/var\/run\/docker/;

/**
 * MCP registry (PRD §6): configure a server once, bind it via grants, materialize per session.
 * Secrets are credential references resolved only at connection/materialization time.
 */
@Injectable()
export class McpService {
  private log = new Logger('McpRegistry');
  constructor(private prisma: PrismaService, private audit: AuditService, private events: EventsService, private creds: CredentialsService) {}

  list() {
    return this.prisma.mcpServer.findMany({ include: { versions: { orderBy: { version: 'desc' } } }, orderBy: { slug: 'asc' } });
  }

  private validate(dto: z.infer<typeof McpDefDto>) {
    if (dto.transport === 'stdio' && !dto.command) throw new BadRequestException('stdio membutuhkan command.');
    if (dto.transport === 'http') {
      if (!dto.url) throw new BadRequestException('http membutuhkan url.');
      const u = new URL(dto.url);
      const local = ['localhost', '127.0.0.1', '::1'].includes(u.hostname);
      if (u.protocol !== 'https:' && !local) throw new BadRequestException('Remote MCP wajib HTTPS (TLS).');
    }
    if (DANGEROUS_ARGS.test([dto.command, ...dto.args].join(' '))) throw new BadRequestException('Docker socket / privileged tidak diizinkan untuk MCP server.');
  }

  private fingerprint(dto: z.infer<typeof McpDefDto>) {
    return stableHash({ transport: dto.transport, command: dto.command, args: dto.args, url: dto.url, envRefs: Object.keys(dto.envRefs).sort(), headerRefs: Object.keys(dto.headerRefs).sort(), scopes: dto.requiredScopes });
  }

  async create(user: AuthUser, body: unknown) {
    const dto = parse(McpDefDto, body);
    this.validate(dto);
    const exists = await this.prisma.mcpServer.findUnique({ where: { slug: dto.slug } });
    if (exists) return this.addVersion(user, exists.id, body);
    const server = await this.prisma.mcpServer.create({
      data: {
        slug: dto.slug,
        name: dto.name,
        description: dto.description,
        versions: { create: [{ version: 1, transport: dto.transport, command: dto.command, args: dto.args, url: dto.url, envRefs: dto.envRefs, headerRefs: dto.headerRefs, requiredScopes: dto.requiredScopes, timeoutMs: dto.timeoutMs, fingerprint: this.fingerprint(dto) }] },
      },
      include: { versions: true },
    });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'mcp.create', targetType: 'mcp_server', targetId: server.id, details: { slug: dto.slug, transport: dto.transport } });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'mcp', slug: dto.slug, action: 'created' } });
    return server;
  }

  async addVersion(user: AuthUser, serverId: string, body: unknown) {
    const dto = parse(McpDefDto, body);
    this.validate(dto);
    const last = await this.prisma.mcpVersion.findFirst({ where: { serverId }, orderBy: { version: 'desc' } });
    const v = await this.prisma.mcpVersion.create({ data: { serverId, version: (last?.version ?? 0) + 1, transport: dto.transport, command: dto.command, args: dto.args, url: dto.url, envRefs: dto.envRefs, headerRefs: dto.headerRefs, requiredScopes: dto.requiredScopes, timeoutMs: dto.timeoutMs, fingerprint: this.fingerprint(dto) } });
    await this.prisma.mcpServer.update({ where: { id: serverId }, data: { name: dto.name, description: dto.description } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'mcp.version.create', targetType: 'mcp_version', targetId: v.id, details: { version: v.version } });
    return v;
  }

  async approve(user: AuthUser, versionId: string, decision: 'approved' | 'rejected') {
    const v = await this.prisma.mcpVersion.update({ where: { id: versionId }, data: { status: decision, approvedById: user.id, approvedAt: new Date() } });
    if (decision === 'approved') await this.prisma.mcpServer.update({ where: { id: v.serverId }, data: { activeVersionId: v.id } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: `mcp.version.${decision}`, targetType: 'mcp_version', targetId: versionId });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'mcp', serverId: v.serverId, action: decision } });
    return { ok: true };
  }

  async setStatus(user: AuthUser, serverId: string, status: 'active' | 'disabled' | 'revoked', emergency = false) {
    const s = await this.prisma.mcpServer.findUniqueOrThrow({ where: { id: serverId } });
    if (s.builtin && status !== 'active') throw new BadRequestException('MCP internal hermes-workspace tidak dapat dinonaktifkan.');
    await this.prisma.mcpServer.update({ where: { id: serverId }, data: { status } });
    let stopped = 0;
    if (emergency && status !== 'active') {
      const manifests = await this.prisma.sessionManifest.findMany({ select: { runId: true, mcp: true } });
      const runIds = manifests.filter((m) => (m.mcp as Array<{ serverId: string }>).some((x) => x.serverId === serverId)).map((m) => m.runId);
      stopped = (await this.prisma.taskRun.updateMany({ where: { id: { in: runIds }, status: { in: ['leased', 'running'] } }, data: { status: 'stop_requested' } })).count;
      await this.prisma.$executeRaw`SELECT pg_notify('hw_control', 'revoke')`;
    }
    await this.audit.log({ actorType: 'user', actorId: user.id, action: `mcp.${status}`, targetType: 'mcp_server', targetId: serverId, details: { emergency, stoppedRuns: stopped } });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'mcp', slug: s.slug, action: status, emergency, stoppedRuns: stopped } });
    return { ok: true, stoppedRuns: stopped };
  }

  async resolveSecrets(v: McpVersion) {
    const env: Record<string, string> = {};
    for (const [k, ref] of Object.entries((v.envRefs as Record<string, string>) ?? {})) env[k] = await this.creds.reveal(ref);
    const headers: Record<string, string> = {};
    for (const [k, ref] of Object.entries((v.headerRefs as Record<string, string>) ?? {})) headers[k] = await this.creds.reveal(ref);
    return { env, headers };
  }

  /** Connect with the official MCP client, list tools, record health (Health/Tool Discovery tab). */
  async testConnection(serverId: string, versionId?: string) {
    const server = await this.prisma.mcpServer.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException();
    const v = versionId ? await this.prisma.mcpVersion.findUnique({ where: { id: versionId } }) : await this.prisma.mcpVersion.findFirst({ where: { serverId }, orderBy: { version: 'desc' } });
    if (!v) throw new NotFoundException('Belum ada versi.');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const client = new Client({ name: 'hermes-workspace-registry', version: '0.1.0' });
    const { env, headers } = await this.resolveSecrets(v);
    const started = Date.now();
    try {
      if (v.transport === 'stdio') {
        const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
        const transport = new StdioClientTransport({ command: v.command!, args: v.args, env: { ...(scrubbedEnv() as Record<string, string>), ...env, HW_MCP_DISCOVERY: '1' }, stderr: 'ignore' });
        await withTimeout(client.connect(transport), v.timeoutMs);
      } else {
        const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
        const transport = new StreamableHTTPClientTransport(new URL(v.url!), { requestInit: { headers } });
        await withTimeout(client.connect(transport), v.timeoutMs);
      }
      const tools = await withTimeout(client.listTools(), v.timeoutMs);
      const list = tools.tools.map((t) => ({ name: t.name, description: t.description?.slice(0, 300) ?? '', inputSchema: t.inputSchema }));
      await this.prisma.mcpServer.update({ where: { id: serverId }, data: { health: 'ok', healthDetail: `${list.length} tools, ${Date.now() - started} ms`, healthCheckedAt: new Date(), tools: list as unknown as Prisma.InputJsonValue } });
      return { ok: true, tools: list, ms: Date.now() - started };
    } catch (e) {
      const msg = String((e as Error).message).slice(0, 300);
      await this.prisma.mcpServer.update({ where: { id: serverId }, data: { health: 'error', healthDetail: msg, healthCheckedAt: new Date() } });
      return { ok: false, error: msg };
    } finally {
      await client.close().catch(() => undefined);
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms`)), ms))]);
}
