import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Agent, Prisma } from '@prisma/client';
import type { AdapterCapabilities, AgentRole } from '@takt/shared';
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { EventsService } from '../events/events.service';
import { ClaudeCodeAdapter } from '../runner/adapters/claude.adapter';
import { CodexAdapter } from '../runner/adapters/codex.adapter';
import { SimulatorAdapter } from '../runner/adapters/simulator.adapter';
import { AntigravityAdapter } from '../runner/adapters/antigravity.adapter';
import { GrokAdapter } from '../runner/adapters/grok.adapter';
import { OpenCodeAdapter } from '../runner/adapters/opencode.adapter';
import { HermesService } from '../hermes/hermes.service';
import type { AgentAdapter, ModelListing } from '../runner/adapters/types';
import { MODEL_ID_RE } from '../runner/adapters/model-lists';
import { run, scrubbedEnv } from '../common/exec';
import { config } from '../config';
import * as fs from 'fs';
import * as path from 'path';

export interface Candidate {
  agent: Agent;
  modelId: string | null;
  source: 'pinned' | 'task' | 'project' | 'global';
}

export interface AvailableModels {
  models: Array<{ modelId: string; label: string; registered: boolean }>;
  source: ModelListing['source'] | 'none';
  from: string | null;
  error: string | null;
  fetchedAt: string;
}

const LIST_TTL_MS = 10 * 60_000;

/**
 * Two agents can share one runtime and bill separate quota pools (agy: Gemini and Claude); each lists and
 * accepts only its own model family.
 */
export function modelBelongsTo(agent: Pick<Agent, 'id' | 'runtime'>, modelId: string): boolean {
  if (agent.runtime !== 'antigravity') return true;
  return agent.id.endsWith('-claude') === modelId.startsWith('claude-');
}

/** Runtimes we know about but have not validated an adapter for (PRD §5: no support without adapter tests). */
const UNVALIDATED: Array<{ id: string; name: string; runtime: string; bin: string }> = [];

@Injectable()
export class AgentsService {
  private log = new Logger('Agents');
  private adapters = new Map<string, AgentAdapter>();
  private listings = new Map<string, { at: number; listing: AvailableModels }>();

  constructor(private prisma: PrismaService, private audit: AuditService, private events: EventsService, private hermes: HermesService) {}

  adapterFor(agent: Pick<Agent, 'id' | 'runtime'>): AgentAdapter | null {
    const key = `${agent.runtime}:${agent.id}`;
    if (this.adapters.has(key)) return this.adapters.get(key)!;
    let a: AgentAdapter | null = null;
    if (agent.runtime === 'claude_code') a = new ClaudeCodeAdapter();
    else if (agent.runtime === 'codex') a = new CodexAdapter();
    else if (agent.runtime === 'antigravity') a = new AntigravityAdapter();
    else if (agent.runtime === 'grok') a = new GrokAdapter();
    else if (agent.runtime === 'opencode') a = new OpenCodeAdapter();
    else if (agent.runtime === 'simulator' && config.enableSimulator) a = new SimulatorAdapter(agent.id);
    if (a) this.adapters.set(key, a);
    return a;
  }

  /** Why a runtime cannot be used, or null when it can (AC-03: unsupported runtime rejected with reason). */
  unsupportedReason(agent: Agent): string | null {
    if (agent.runtime === 'hermes') {
      if (!agent.enabled) return `${agent.name} dinonaktifkan.`;
      if (agent.health === 'not_installed') return `${agent.name} tidak terpasang di worker.`;
      if (agent.health === 'offline') return `${agent.name} offline: ${agent.healthDetail ?? ''}`;
      return null;
    }
    // the root cause first: a runtime without a validated adapter is unsupported whether or not it is enabled
    const adapter = this.adapterFor(agent);
    if (!adapter) {
      if (agent.runtime === 'simulator') return 'Simulator dinonaktifkan (HW_ENABLE_SIMULATOR=false).';
      return `Runtime ${agent.runtime} belum didukung: belum ada adapter yang tervalidasi.`;
    }
    if (!agent.enabled) return `${agent.name} dinonaktifkan.`;
    const maintenance = (agent.config as { maintenance?: { action?: string; until?: string } } | null)?.maintenance;
    if (maintenance?.until && Date.parse(maintenance.until) > Date.now()) return `${agent.name}: CLI sedang di-${maintenance.action === 'install' ? 'install' : 'update'}.`;
    const caps = agent.capabilities as unknown as Partial<AdapterCapabilities>;
    if (caps && caps.installed === false) return `${agent.name} tidak terpasang di worker.`;
    if (agent.health === 'offline') return `${agent.name} offline: ${agent.healthDetail ?? ''}`;
    return null;
  }

  async discoverAll() {
    const agents = await this.prisma.agent.findMany();
    for (const agent of agents) await this.discover(agent);
    for (const u of UNVALIDATED) {
      const r = await run('bash', ['-lc', `command -v ${u.bin} && ${u.bin} --version 2>/dev/null | head -1`], { timeoutMs: 10_000, env: scrubbedEnv() });
      const installed = r.code === 0 && r.stdout.trim().length > 0;
      const caps: AdapterCapabilities = {
        runtime: u.runtime,
        version: installed ? r.stdout.trim().split('\n').pop() ?? null : null,
        installed,
        validated: false,
        nativeStructuredEvents: false,
        nonInteractive: false,
        resume: 'unsupported',
        toolApproval: 'none',
        skillFormat: 'unsupported',
        mcpTransports: [],
        quotaVisibility: 'none',
        structuredOutput: false,
        roles: [],
        notes: ['Adapter belum divalidasi; task tidak akan di-assign ke runtime ini.'],
      };
      await this.prisma.agent.upsert({
        where: { id: u.id },
        update: { capabilities: caps as unknown as Prisma.InputJsonValue, version: caps.version, health: installed ? 'unsupported' : 'not_installed', healthCheckedAt: new Date(), enabled: false },
        create: { id: u.id, name: u.name, runtime: u.runtime, enabled: false, roles: [], capabilities: caps as unknown as Prisma.InputJsonValue, version: caps.version, health: installed ? 'unsupported' : 'not_installed', healthCheckedAt: new Date() },
      });
    }
  }

  async discover(agent: Agent) {
    if (agent.runtime === 'hermes') {
      // orchestrator, not a worker adapter: installed binary + reachable model endpoint
      const st = await this.hermes.status();
      await this.prisma.agent.update({ where: { id: agent.id }, data: { version: st.versionShort, health: st.health, healthDetail: st.detail, healthCheckedAt: new Date() } });
      return;
    }
    const adapter = this.adapterFor(agent);
    if (!adapter) return;
    try {
      const caps = await adapter.discoverCapabilities();
      const st = await adapter.getStatus();
      await this.prisma.agent.update({
        where: { id: agent.id },
        data: { capabilities: caps as unknown as Prisma.InputJsonValue, version: caps.version, health: st.healthy ? 'ok' : st.installed ? 'degraded' : 'offline', healthDetail: st.detail ?? null, healthCheckedAt: new Date() },
      });
    } catch (e) {
      await this.prisma.agent.update({ where: { id: agent.id }, data: { health: 'offline', healthDetail: String((e as Error).message).slice(0, 300), healthCheckedAt: new Date() } });
    }
  }

  /** Ordered candidates for a role: pinned model → task pin → project fallback → global fallback. */
  async candidates(role: AgentRole, task: { projectId: string; pinnedAgentId: string | null; pinnedModelId: string | null; allowModelOverride: boolean }): Promise<{ list: Candidate[]; pinnedStrict: boolean }> {
    const out: Candidate[] = [];
    const push = async (agentId: string, modelId: string | null | undefined, source: Candidate['source']) => {
      const agent = await this.prisma.agent.findUnique({ where: { id: agentId } });
      if (!agent) return;
      if (out.some((c) => c.agent.id === agent.id && c.modelId === (modelId ?? null))) return;
      out.push({ agent, modelId: modelId ?? null, source });
    };
    // a pin without fallback is binding for the agent alone too, not only when a model is pinned
    const pinRole = ['developer', 'planner', 'designer', 'researcher', 'data_analyst'].includes(role);
    const pinnedStrict = pinRole && !!task.pinnedAgentId && !task.allowModelOverride;
    if (task.pinnedAgentId && pinRole) {
      await push(task.pinnedAgentId, task.pinnedModelId, 'pinned');
      if (pinnedStrict) return { list: out, pinnedStrict };
    }
    for (const scopeKey of [`project:${task.projectId}`, 'global']) {
      const rc = await this.prisma.roleConfig.findUnique({ where: { scopeKey_role: { scopeKey, role } } });
      for (const f of (rc?.fallback as Array<{ agentId: string; modelId?: string }>) ?? []) await push(f.agentId, f.modelId, scopeKey === 'global' ? 'global' : 'project');
      if (rc && (rc.fallback as unknown[]).length) break; // project config overrides global entirely
    }
    return { list: out, pinnedStrict };
  }

  /** One tiny real call on the model; no database writes. */
  private async probeModel(agent: Agent, modelId: string): Promise<{ ok: boolean; note: string }> {
    let ok = false;
    let note = '';
    const adapter = this.adapterFor(agent);
    if (adapter?.verifyModel) {
      const scratch = fs.mkdtempSync(path.join(config.dirs.sessions, 'verify-'));
      try {
        ({ ok, note } = await adapter.verifyModel(modelId, scratch));
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    } else if (agent.runtime === 'claude_code') {
      const r = await run('claude', ['-p', 'Reply with OK', '--model', modelId, '--output-format', 'json', '--setting-sources', 'project', '--strict-mcp-config', '--tools', ''], { timeoutMs: 90_000, env: scrubbedEnv(), cwd: config.dirs.sessions });
      try {
        const j = JSON.parse(r.stdout);
        ok = !j.is_error;
        note = ok ? `model ${Object.keys(j.modelUsage ?? {}).join(',')}` : String(j.result).slice(0, 200);
      } catch {
        note = (r.stderr || r.stdout).slice(0, 200);
      }
    } else if (agent.runtime === 'codex') {
      const r = await run('codex', ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-m', modelId, 'Reply with OK'], { timeoutMs: 120_000, env: scrubbedEnv(), cwd: config.dirs.sessions });
      ok = r.stdout.includes('"turn.completed"');
      note = ok ? 'turn.completed' : (r.stdout.match(/"message":"([^"]+)/)?.[1] ?? r.stderr).slice(0, 200);
    } else if (agent.runtime === 'simulator') {
      ok = true;
      note = 'simulator';
    }
    return { ok, note: note || (ok ? 'OK' : 'tidak ada keterangan dari runtime') };
  }

  /** Re-verify a saved model. A failure is recorded on the model and does not remove it: it can be temporary (quota). */
  async verifyModel(agentId: string, modelId: string, userId: string) {
    const agent = await this.prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
    if (!(await this.prisma.model.findUnique({ where: { agentId_modelId: { agentId, modelId } } }))) throw new NotFoundException(`Model ${modelId} tidak terdaftar di ${agent.name}.`);
    const { ok, note } = await this.probeModel(agent, modelId);
    await this.prisma.model.update({ where: { agentId_modelId: { agentId, modelId } }, data: { verified: ok, verifiedAt: new Date(), verifyNote: note } });
    await this.audit.log({ actorType: 'user', actorId: userId, action: 'model.verify', targetType: 'model', targetId: `${agentId}/${modelId}`, details: { ok, note } });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'model', agentId, modelId, action: 'verified', ok } });
    return { ok, note };
  }

  /** Models the runtime's CLI offers right now, marked when already saved. Cached for a few minutes: the CLIs call out. */
  async availableModels(agentId: string, refresh = false): Promise<AvailableModels> {
    const agent = await this.prisma.agent.findUniqueOrThrow({ where: { id: agentId }, include: { models: true } });
    const saved = new Set(agent.models.map((m) => m.modelId));
    const mark = (l: AvailableModels): AvailableModels => ({ ...l, models: l.models.map((m) => ({ ...m, registered: saved.has(m.modelId) })) });
    const hit = this.listings.get(agentId);
    if (hit && !refresh && Date.now() - hit.at < LIST_TTL_MS) return mark(hit.listing);
    const adapter = this.adapterFor(agent);
    let listing: AvailableModels;
    if (!adapter?.listModels) {
      listing = { models: [], source: 'none', from: null, error: `${agent.name} tidak bisa menampilkan daftar model; isi id model secara manual.`, fetchedAt: new Date().toISOString() };
    } else {
      const scratch = fs.mkdtempSync(path.join(config.dirs.sessions, 'models-'));
      try {
        const l = await adapter.listModels(scratch);
        const models = l.models.filter((m) => modelBelongsTo(agent, m.modelId)).map((m) => ({ ...m, registered: false }));
        listing = { models, source: l.source, from: l.from, error: null, fetchedAt: new Date().toISOString() };
      } catch (e) {
        listing = { models: [], source: 'none', from: null, error: `Daftar model gagal diambil: ${String((e as Error).message).slice(0, 300)}`, fetchedAt: new Date().toISOString() };
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
    if (!listing.error) this.listings.set(agentId, { at: Date.now(), listing });
    return mark(listing);
  }

  /** Add a model only after a real call on it succeeds; a model that fails verification is never saved. */
  async addModel(agentId: string, body: { modelId?: unknown; label?: unknown; tier?: unknown }, userId: string) {
    const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    if (!MODEL_ID_RE.test(modelId)) throw new BadRequestException('Id model tidak valid: huruf/angka di depan, tanpa spasi, maksimal 200 karakter.');
    const agent = await this.prisma.agent.findUnique({ where: { id: agentId } });
    if (!agent) throw new NotFoundException('Agent tidak ditemukan.');
    if (agent.runtime === 'hermes') throw new BadRequestException('Model Hermes diatur di konfigurasi Hermes, bukan di sini.');
    if (!modelBelongsTo(agent, modelId)) throw new BadRequestException(`${modelId} bukan model untuk ${agent.name}; tambahkan di agent Antigravity yang sesuai (quota pool berbeda).`);
    if (await this.prisma.model.findUnique({ where: { agentId_modelId: { agentId, modelId } } })) throw new ConflictException(`${modelId} sudah terdaftar di ${agent.name}.`);
    const tier = typeof body.tier === 'number' && [1, 2, 3].includes(body.tier) ? body.tier : 2;
    const listed = this.listings.get(agentId)?.listing.models.find((m) => m.modelId === modelId)?.label;
    const label = (typeof body.label === 'string' && body.label.trim().slice(0, 100)) || listed || modelId;

    const { ok, note } = await this.probeModel(agent, modelId);
    await this.audit.log({ actorType: 'user', actorId: userId, action: ok ? 'model.add' : 'model.add_rejected', targetType: 'model', targetId: `${agentId}/${modelId}`, details: { ok, note } });
    if (!ok) throw new UnprocessableEntityException({ code: 'model_unverified', message: `${modelId} gagal diverifikasi, jadi tidak disimpan. ${note}` });
    const data = { verified: true, verifiedAt: new Date(), verifyNote: note };
    const m = await this.prisma.model.upsert({ where: { agentId_modelId: { agentId, modelId } }, update: data, create: { agentId, modelId, label, tier, ...data } });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'model', agentId, modelId, action: 'added' } });
    return m;
  }

  /** Remove a model that nothing depends on: not in role routing, not pinned by an open task, not in a live run. */
  async removeModel(agentId: string, modelId: string, userId: string) {
    const agent = await this.prisma.agent.findUnique({ where: { id: agentId } });
    if (!agent) throw new NotFoundException('Agent tidak ditemukan.');
    if (agent.runtime === 'hermes') throw new BadRequestException('Model Hermes diatur di konfigurasi Hermes, bukan di sini.');
    const model = await this.prisma.model.findUnique({ where: { agentId_modelId: { agentId, modelId } } });
    if (!model) throw new NotFoundException(`Model ${modelId} tidak terdaftar di ${agent.name}.`);

    const uses: string[] = [];
    const configs = await this.prisma.roleConfig.findMany();
    for (const rc of configs) {
      const list = (rc.fallback as Array<{ agentId: string; modelId?: string | null }>) ?? [];
      if (list.some((f) => f.agentId === agentId && f.modelId === modelId)) uses.push(`routing ${rc.role} (${rc.scopeKey === 'global' ? 'global' : 'project'})`);
    }
    const pinned = await this.prisma.task.findMany({ where: { pinnedAgentId: agentId, pinnedModelId: modelId, completedAt: null, canceledAt: null }, select: { number: true }, take: 5 });
    for (const t of pinned) uses.push(`TASK-${t.number} (dipin)`);
    const live = await this.prisma.taskRun.count({ where: { agentId, modelId, status: { in: ['queued', 'leased', 'running'] } } });
    if (live) uses.push(`${live} run yang sedang berjalan`);
    if (uses.length) throw new ConflictException(`${modelId} masih dipakai: ${uses.join(', ')}. Lepaskan dulu, lalu hapus.`);

    await this.prisma.model.delete({ where: { id: model.id } });
    await this.audit.log({ actorType: 'user', actorId: userId, action: 'model.remove', targetType: 'model', targetId: `${agentId}/${modelId}`, details: { label: model.label, verified: model.verified } });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'model', agentId, modelId, action: 'removed' } });
    return { ok: true };
  }
}
