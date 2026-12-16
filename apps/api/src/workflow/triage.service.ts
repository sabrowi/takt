import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { TriageResult } from '@takt/shared';
import { PrismaService } from '../prisma.service';
import { AgentsService } from '../agents/agents.service';
import { QuotaService } from '../quota/quota.service';
import { HermesService } from '../hermes/hermes.service';
import { config } from '../config';
import { ExplicitTriage, heuristicTriage, normalizeTriage, TRIAGE_SCHEMA, TRIAGE_SYSTEM_PROMPT, triagePrompt, TriageTaskInput } from './triage';

export { ExplicitTriage, heuristicTriage, normalizeTriage, TRIAGE_SCHEMA, TRIAGE_SYSTEM_PROMPT, triagePrompt, TriageTaskInput };

function parseJsonObject(text: string): Partial<TriageResult> | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const v = JSON.parse(m[0]);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Partial<TriageResult>) : null;
  } catch {
    return null;
  }
}

/**
 * Pluggable task triage following the `orchestrator` role routing chain:
 * - Empty routing → built-in deterministic heuristic (instant, zero external dependency).
 * - Configured agent(s) → any enabled coding agent (Claude, Codex, Antigravity, OpenCode, Grok, Simulator)
 *   or optional Hermes CLI, walked in fallback order.
 * - Any failure / quota block gracefully falls back to the next candidate, then to the built-in heuristic.
 */
@Injectable()
export class TriageService {
  private log = new Logger('Triage');

  constructor(
    private prisma: PrismaService,
    private agents: AgentsService,
    private quota: QuotaService,
    private hermes: HermesService,
  ) {}

  async triage(task: TriageTaskInput, explicit: ExplicitTriage): Promise<TriageResult> {
    const fallback = heuristicTriage(task, explicit);
    const { list } = await this.agents.candidates('orchestrator', {
      projectId: task.projectId,
      pinnedAgentId: null,
      pinnedModelId: null,
      allowModelOverride: true,
    });
    if (!list.length) return fallback;

    const reasons: string[] = [];
    for (const c of list) {
      const why = this.agents.unsupportedReason(c.agent);
      if (why) {
        reasons.push(why);
        continue;
      }
      if (c.agent.runtime === 'hermes') {
        const res = await this.hermes.triageOne(task, explicit, fallback);
        if (res) return { ...res, source: 'hermes', agentId: c.agent.id, modelId: c.modelId ?? 'hermes' };
        reasons.push(`${c.agent.name}: gagal / timeout`);
        continue;
      }
      if (c.modelId) {
        const m = await this.prisma.model.findUnique({ where: { agentId_modelId: { agentId: c.agent.id, modelId: c.modelId } } });
        if (!m || !m.enabled) {
          reasons.push(`${c.agent.name}: model ${c.modelId} tidak tersedia`);
          continue;
        }
      }
      const q = await this.quota.eligible(c.agent.quotaPoolId, { priority: task.priority, complexity: null });
      if (!q.ok) {
        reasons.push(`${c.agent.name}: ${q.reason}`);
        continue;
      }
      const adapter = this.agents.adapterFor(c.agent);
      if (!adapter) {
        reasons.push(`${c.agent.name}: adapter tidak tersedia`);
        continue;
      }

      const scratch = fs.mkdtempSync(path.join(config.dirs.sessions, 'triage-'));
      const started = Date.now();
      try {
        const session = adapter.start(
          {
            runId: `triage-${task.id.slice(0, 8)}-${started}`,
            role: 'orchestrator',
            modelId: c.modelId,
            cwd: scratch,
            prompt: triagePrompt(task),
            systemPrompt: TRIAGE_SYSTEM_PROMPT,
            readOnly: true,
            allowedCommands: [],
            sessionDir: scratch,
            mcp: [],
            skills: [],
            outputSchema: TRIAGE_SCHEMA,
            addDirs: [],
            timeoutMs: 90_000,
            hooks: {
              isFirstAttempt: true,
              revisionNumber: 1,
              taskKey: `TASK-${task.number ?? 0}`,
              taskTitle: task.title,
              taskDescription: task.description,
              requestHumanInput: async () => ({ questionId: '' }),
            },
          },
          () => undefined,
        );
        const res = await session.done;
        const durationMs = Date.now() - started;
        if (res.usage || res.costUsd != null) {
          await this.quota.recordUsage({
            poolId: c.agent.quotaPoolId,
            agentId: c.agent.id,
            taskId: task.id,
            usage: res.usage,
            costUsd: res.costUsd,
            costKind: res.costKind,
            source: 'direct',
          });
        }
        if (res.quota.length) {
          await this.quota.observe(c.agent.quotaPoolId, res.quota, { agentId: c.agent.id, taskId: task.id, projectId: task.projectId });
        }
        if (res.errorClass || res.exitCode !== 0) {
          const msg = res.error ?? res.errorClass ?? `exit ${res.exitCode}`;
          this.log.warn(`triage via ${c.agent.id} failed: ${msg.slice(0, 200)}`);
          reasons.push(`${c.agent.name}: ${res.errorClass ?? 'gagal'}`);
          continue;
        }
        const raw = (res.structuredOutput && typeof res.structuredOutput === 'object' ? res.structuredOutput : parseJsonObject(res.finalText)) as Partial<TriageResult> | null;
        if (!raw) {
          this.log.warn(`triage via ${c.agent.id}: invalid JSON output`);
          reasons.push(`${c.agent.name}: output tidak valid`);
          continue;
        }
        return {
          ...normalizeTriage(raw, fallback, explicit, task),
          source: 'agent',
          agentId: c.agent.id,
          modelId: c.modelId,
          durationMs,
        };
      } catch (e) {
        this.log.warn(`triage via ${c.agent.id} threw: ${(e as Error).message}`);
        reasons.push(`${c.agent.name}: ${(e as Error).message.slice(0, 80)}`);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }

    const detail = reasons.slice(0, 2).join('; ');
    return {
      ...fallback,
      rationale: detail ? `Fallback heuristik bawaan Takt (${detail}).` : 'Fallback heuristik bawaan Takt.',
    };
  }
}
