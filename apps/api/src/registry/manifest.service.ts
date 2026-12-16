import { Injectable } from '@nestjs/common';
import { Agent, Prisma, Task } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import type { AdapterCapabilities, AgentRole } from '@takt/shared';
import { PrismaService } from '../prisma.service';
import { McpService } from './mcp.service';
import { stableHash } from '../common/crypto';
import type { MaterializedMcp, MaterializedSkill } from '../runner/adapters/types';
import { parseSkillMd } from './skills.service';

export interface ResolvedCapabilities {
  ok: boolean;
  missing: string[];
  skills: Array<{ skillId: string; slug: string; versionId: string; hash: string; storagePath: string; mandatory: boolean }>;
  mcp: Array<{ serverId: string; slug: string; versionId: string; fingerprint: string; tools: string[]; access: string; approvalPolicy: string; builtin: boolean }>;
  grants: string[];
}

/**
 * Capability resolution (PRD §6): global catalog → project/repo grants → role/task allowlist →
 * adapter capability → immutable session manifest. Running sessions never pick up later updates.
 */
@Injectable()
export class ManifestService {
  constructor(private prisma: PrismaService, private mcp: McpService) {}

  async resolve(task: Task, role: AgentRole, agent: Agent, repositoryIds: string[]): Promise<ResolvedCapabilities> {
    const caps = (agent.capabilities ?? {}) as Partial<AdapterCapabilities>;
    const grants = await this.prisma.capabilityGrant.findMany({
      where: {
        revokedAt: null,
        OR: [{ scope: 'global' }, { scope: 'project', projectId: task.projectId }, { scope: 'repository', repositoryId: { in: repositoryIds } }, { scope: 'task', taskId: task.id }],
        AND: [{ OR: [{ role: null }, { role }] }, { OR: [{ agentId: null }, { agentId: agent.id }] }],
      },
    });
    const missing: string[] = [];
    const out: ResolvedCapabilities = { ok: true, missing, skills: [], mcp: [], grants: grants.map((g) => g.id) };

    // skills
    const skillIds = new Set([...grants.filter((g) => g.kind === 'skill' && g.skillId).map((g) => g.skillId!), ...task.requiredSkillIds]);
    for (const skillId of skillIds) {
      const mandatory = task.requiredSkillIds.includes(skillId) || grants.some((g) => g.skillId === skillId && g.mandatory);
      const granted = grants.some((g) => g.skillId === skillId);
      const skill = await this.prisma.skill.findUnique({ where: { id: skillId } });
      const label = skill?.slug ?? skillId;
      if (!granted) {
        if (mandatory) missing.push(`skill ${label}: tidak ada grant untuk role ${role}/${agent.id}`);
        continue;
      }
      if (!skill || skill.status !== 'active' || !skill.activeVersionId) {
        if (mandatory) missing.push(`skill ${label}: tidak aktif`);
        continue;
      }
      if (!skill.compatibleAgents.includes(agent.runtime)) {
        if (mandatory) missing.push(`skill ${label}: tidak kompatibel dengan ${agent.runtime}`);
        continue;
      }
      const v = await this.prisma.skillVersion.findUnique({ where: { id: skill.activeVersionId } });
      if (!v || v.status !== 'approved') {
        if (mandatory) missing.push(`skill ${label}: versi aktif belum approved`);
        continue;
      }
      out.skills.push({ skillId, slug: skill.slug, versionId: v.id, hash: v.hash, storagePath: v.storagePath, mandatory });
    }

    // MCP servers (the internal takt-workspace server is always available to its own session)
    const builtin = await this.prisma.mcpServer.findMany({ where: { builtin: true, status: 'active' } });
    const mcpIds = new Set([...grants.filter((g) => g.kind === 'mcp' && g.mcpServerId).map((g) => g.mcpServerId!), ...task.requiredMcpIds, ...builtin.map((b) => b.id)]);
    for (const serverId of mcpIds) {
      const server = await this.prisma.mcpServer.findUnique({ where: { id: serverId } });
      const isBuiltin = !!server?.builtin;
      const mandatory = task.requiredMcpIds.includes(serverId) || grants.some((g) => g.mcpServerId === serverId && g.mandatory);
      const serverGrants = grants.filter((g) => g.mcpServerId === serverId);
      const label = server?.slug ?? serverId;
      if (!isBuiltin && !serverGrants.length) {
        if (mandatory) missing.push(`MCP ${label}: tidak ada grant untuk role ${role}/${agent.id}`);
        continue;
      }
      if (!server || server.status !== 'active' || !server.activeVersionId) {
        if (mandatory) missing.push(`MCP ${label}: tidak aktif / belum approved`);
        continue;
      }
      const v = await this.prisma.mcpVersion.findUnique({ where: { id: server.activeVersionId } });
      if (!v || v.status !== 'approved') {
        if (mandatory) missing.push(`MCP ${label}: versi belum approved`);
        continue;
      }
      const transports = caps.mcpTransports ?? [];
      if (!transports.includes(v.transport as 'stdio' | 'http') && agent.runtime !== 'simulator') {
        if (mandatory) missing.push(`MCP ${label}: transport ${v.transport} tidak didukung ${agent.runtime}`);
        continue;
      }
      // tools are discovery results ({ name, ... }); older rows hold plain names
      const discovered = ((server.tools as Array<string | { name: string }>) ?? []).map((t) => (typeof t === 'string' ? t : t.name)).filter(Boolean);
      const allowed = isBuiltin ? ['*'] : Array.from(new Set(serverGrants.flatMap((g) => (g.allowedTools.length ? g.allowedTools : ['*']))));
      const tools = allowed.includes('*') ? (discovered.length ? discovered : ['*']) : allowed.filter((t) => !discovered.length || discovered.includes(t));
      const access = serverGrants.some((g) => g.access === 'write') ? 'write' : 'read';
      const approvalPolicy = serverGrants.find((g) => g.approvalPolicy !== 'none')?.approvalPolicy ?? 'none';
      out.mcp.push({ serverId, slug: server.slug, versionId: v.id, fingerprint: v.fingerprint, tools, access, approvalPolicy, builtin: isBuiltin });
    }
    out.ok = missing.length === 0;
    return out;
  }

  /** Persist the immutable manifest for a run. */
  async snapshot(runId: string, r: ResolvedCapabilities, extra: { config: Record<string, unknown>; contextFiles: string[]; adapterModes: Record<string, unknown> }) {
    // JSON round-trip: drops undefined values and normalizes Dates/BigInts for the immutable record
    const body = JSON.parse(JSON.stringify({ skills: r.skills.map(({ storagePath, ...s }) => s), mcp: r.mcp, grants: r.grants, config: extra.config, contextFiles: extra.contextFiles, adapterModes: extra.adapterModes }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    return this.prisma.sessionManifest.upsert({
      where: { runId },
      update: {},
      create: {
        runId,
        skills: body.skills as unknown as Prisma.InputJsonValue,
        mcp: body.mcp as unknown as Prisma.InputJsonValue,
        grants: body.grants as unknown as Prisma.InputJsonValue,
        config: body.config as Prisma.InputJsonValue,
        contextFiles: body.contextFiles as unknown as Prisma.InputJsonValue,
        adapterModes: body.adapterModes as Prisma.InputJsonValue,
        fingerprint: stableHash(body),
      },
    });
  }

  /** Read-only copies of skills + resolved MCP configs for this session only. */
  async materialize(sessionDir: string, r: ResolvedCapabilities, internal: MaterializedMcp | null): Promise<{ skills: MaterializedSkill[]; mcp: MaterializedMcp[] }> {
    const skills: MaterializedSkill[] = [];
    for (const s of r.skills) {
      const dir = path.join(sessionDir, 'skills', s.slug);
      fs.cpSync(s.storagePath, dir, { recursive: true });
      const body = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      const parsed = parseSkillMd(body);
      skills.push({ slug: s.slug, name: parsed.manifest.name, description: parsed.manifest.description, versionId: s.versionId, hash: s.hash, dir, body: parsed.body });
    }
    const mcp: MaterializedMcp[] = [];
    for (const m of r.mcp) {
      if (m.builtin) {
        if (internal) mcp.push(internal);
        continue;
      }
      const v = await this.prisma.mcpVersion.findUniqueOrThrow({ where: { id: m.versionId } });
      const { env, headers } = await this.mcp.resolveSecrets(v);
      mcp.push({ name: m.slug, transport: v.transport as 'stdio' | 'http', command: v.command ?? undefined, args: v.args, env, url: v.url ?? undefined, headers, tools: m.tools });
    }
    return { skills, mcp };
  }
}
