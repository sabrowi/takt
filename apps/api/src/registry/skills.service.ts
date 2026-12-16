import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import AdmZip = require('adm-zip');
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { EventsService } from '../events/events.service';
import { config } from '../config';
import { sha256 } from '../common/crypto';
import { git } from '../common/git';
import { validateWorkerPath, PathPolicyError } from '../common/paths';
import type { AuthUser } from '../auth/auth.types';

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const EXEC_EXT = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php|ps1|bat|exe|bin)$/i;
const SUSPICIOUS: Array<[RegExp, string]> = [
  [/curl[^\n|]*\|\s*(ba)?sh/, 'pipe-to-shell download'],
  [/wget[^\n|]*\|\s*(ba)?sh/, 'pipe-to-shell download'],
  [/rm\s+-rf\s+\/(\s|$)/, 'destructive rm -rf /'],
  [/base64\s+(-d|--decode)/, 'base64 decode execution'],
  [/\beval\s*\(/, 'eval()'],
  [/\/var\/run\/docker\.sock/, 'docker socket access'],
  [/ignore (all|previous) instructions/i, 'prompt-injection phrase'],
];

export const SKILL_IMPORT_ROOTS = () => [
  ...config.allowedRoots,
  path.join(os.homedir(), '.agents', 'skills'),
  path.join(os.homedir(), '.claude', 'skills'),
  path.join(config.dataDir, 'skill-imports'),
];

export interface SkillManifest {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  'allowed-tools'?: string;
}

/** Parse + validate SKILL.md per the Agent Skills specification (agentskills.io). */
export function parseSkillMd(content: string, dirName?: string): { manifest: SkillManifest; body: string; errors: string[] } {
  const errors: string[] = [];
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { manifest: { name: '', description: '' }, body: content, errors: ['SKILL.md harus diawali frontmatter YAML (--- ... ---).'] };
  let fm: Record<string, unknown> = {};
  try {
    fm = (YAML.parse(m[1]) as Record<string, unknown>) ?? {};
  } catch (e) {
    errors.push(`Frontmatter YAML tidak valid: ${(e as Error).message}`);
  }
  const name = String(fm.name ?? '');
  const description = String(fm.description ?? '');
  if (!name) errors.push('Field `name` wajib.');
  else {
    if (name.length > 64) errors.push('`name` maksimal 64 karakter.');
    if (!NAME_RE.test(name)) errors.push('`name` hanya huruf kecil, angka dan tanda hubung (tanpa hubung di awal/akhir atau ganda).');
    if (dirName && dirName !== name) errors.push(`\`name\` (${name}) harus sama dengan nama direktori (${dirName}).`);
  }
  if (!description) errors.push('Field `description` wajib.');
  else if (description.length > 1024) errors.push('`description` maksimal 1024 karakter.');
  if (fm.compatibility && String(fm.compatibility).length > 500) errors.push('`compatibility` maksimal 500 karakter.');
  if (fm.metadata && (typeof fm.metadata !== 'object' || Array.isArray(fm.metadata))) errors.push('`metadata` harus berupa map.');
  return { manifest: { ...(fm as object), name, description } as SkillManifest, body: m[2], errors };
}

function walk(dir: string, base = dir, out: string[] = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) throw new BadRequestException(`Symlink tidak diizinkan dalam skill: ${path.relative(base, p)}`);
    if (e.isDirectory()) walk(p, base, out);
    else out.push(path.relative(base, p));
  }
  return out;
}

@Injectable()
export class SkillsService {
  constructor(private prisma: PrismaService, private audit: AuditService, private events: EventsService) {}

  async list() {
    const skills = await this.prisma.skill.findMany({ include: { versions: { orderBy: { createdAt: 'desc' } } }, orderBy: { slug: 'asc' } });
    const grants = await this.prisma.capabilityGrant.findMany({ where: { kind: 'skill', revokedAt: null } });
    const manifests = await this.prisma.sessionManifest.findMany({ orderBy: { createdAt: 'desc' }, take: 500, select: { skills: true, createdAt: true } });
    return skills.map((s) => {
      const lastUsed = manifests.find((m) => (m.skills as Array<{ skillId: string }>).some((x) => x.skillId === s.id))?.createdAt ?? null;
      return { ...s, grants: grants.filter((g) => g.skillId === s.id), lastUsedAt: lastUsed };
    });
  }

  /** Scan + store an immutable copy; new versions start as pending_approval. */
  async importFromDir(user: AuthUser, srcDir: string, source: 'local' | 'git' | 'upload', sourceRef: string) {
    const skillMd = path.join(srcDir, 'SKILL.md');
    if (!fs.existsSync(skillMd)) throw new BadRequestException('SKILL.md tidak ditemukan di root skill.');
    const dirName = path.basename(srcDir);
    const parsed = parseSkillMd(fs.readFileSync(skillMd, 'utf8'), source === 'upload' ? undefined : dirName);
    if (parsed.errors.length) throw new BadRequestException({ message: 'Skill tidak valid', issues: parsed.errors });
    const files = walk(srcDir).sort();
    if (files.length > 300) throw new BadRequestException('Skill terlalu banyak file (maks 300).');
    let total = 0;
    const fileList: Array<{ path: string; size: number; sha256: string; executable: boolean }> = [];
    const warnings: string[] = [];
    const dependencies: string[] = [];
    for (const f of files) {
      const abs = path.join(srcDir, f);
      const st = fs.statSync(abs);
      total += st.size;
      if (total > 20 * 1024 * 1024) throw new BadRequestException('Skill melebihi 20 MB.');
      const buf = fs.readFileSync(abs);
      const executable = EXEC_EXT.test(f) || f.startsWith('scripts/') || (st.mode & 0o111) !== 0;
      fileList.push({ path: f, size: st.size, sha256: sha256(buf), executable });
      if (/(^|\/)(requirements\.txt|package\.json|pyproject\.toml|Gemfile|go\.mod)$/.test(f)) dependencies.push(f);
      if (st.size < 512 * 1024) {
        const text = buf.toString('utf8');
        for (const [re, label] of SUSPICIOUS) if (re.test(text)) warnings.push(`${f}: ${label}`);
      }
    }
    const hash = sha256(fileList.map((f) => `${f.path}:${f.sha256}`).join('\n'));
    const slug = parsed.manifest.name;
    let skill = await this.prisma.skill.findUnique({ where: { slug } });
    if (!skill) {
      skill = await this.prisma.skill.create({ data: { slug, name: slug, description: parsed.manifest.description, owner: user.email, source, sourceRef, compatibleAgents: ['claude_code', 'codex', 'antigravity', 'grok', 'opencode', 'simulator'] } });
    }
    const existing = await this.prisma.skillVersion.findUnique({ where: { skillId_hash: { skillId: skill.id, hash } } });
    if (existing) return { skill, version: existing, duplicate: true };
    const storagePath = path.join(config.dirs.skills, slug, hash.slice(0, 16));
    fs.mkdirSync(storagePath, { recursive: true });
    for (const f of files) {
      const dest = path.join(storagePath, f);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(srcDir, f), dest);
      fs.chmodSync(dest, 0o444);
    }
    const count = await this.prisma.skillVersion.count({ where: { skillId: skill.id } });
    const version = await this.prisma.skillVersion.create({
      data: {
        skillId: skill.id,
        version: String(parsed.manifest.metadata?.version ?? `${count + 1}`),
        hash,
        manifest: parsed.manifest as unknown as Prisma.InputJsonValue,
        files: fileList as unknown as Prisma.InputJsonValue,
        hasExecutables: fileList.some((f) => f.executable),
        scanReport: { warnings, dependencies, totalBytes: total, scannedAt: new Date().toISOString() } as Prisma.InputJsonValue,
        storagePath,
        status: 'pending_approval',
      },
    });
    await this.prisma.skill.update({ where: { id: skill.id }, data: { description: parsed.manifest.description, sourceRef } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'skill.import', targetType: 'skill_version', targetId: version.id, details: { slug, hash, source, sourceRef, warnings } });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'skill', slug, action: 'imported', versionId: version.id } });
    return { skill, version, duplicate: false };
  }

  async importLocal(user: AuthUser, dir: string) {
    let real: string;
    try {
      real = validateWorkerPath(dir, { mustExist: true, roots: SKILL_IMPORT_ROOTS() });
    } catch (e) {
      if (e instanceof PathPolicyError) throw new BadRequestException(e.message);
      throw e;
    }
    return this.importFromDir(user, real, 'local', real);
  }

  async importGit(user: AuthUser, url: string, subdir?: string) {
    if (!/^(https:\/\/|git@|ssh:\/\/)/.test(url)) throw new BadRequestException('Git URL harus https/ssh.');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-skill-'));
    try {
      await git(tmp, ['clone', '--depth', '1', url, 'repo'], { timeoutMs: 120_000 });
      const dir = path.join(tmp, 'repo', subdir ?? '');
      if (!path.resolve(dir).startsWith(path.join(tmp, 'repo'))) throw new BadRequestException('subdir tidak valid.');
      return await this.importFromDir(user, dir, 'git', `${url}${subdir ? `#${subdir}` : ''}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async importUpload(user: AuthUser, buffer: Buffer, filename: string) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-skill-up-'));
    try {
      const zip = new AdmZip(buffer);
      for (const e of zip.getEntries()) {
        const target = path.resolve(tmp, e.entryName);
        if (!target.startsWith(tmp + path.sep)) throw new BadRequestException('Zip berisi path traversal.');
      }
      zip.extractAllTo(tmp, true);
      let root = tmp;
      const entries = fs.readdirSync(tmp);
      if (!fs.existsSync(path.join(tmp, 'SKILL.md')) && entries.length === 1 && fs.statSync(path.join(tmp, entries[0])).isDirectory()) root = path.join(tmp, entries[0]);
      return await this.importFromDir(user, root, 'upload', filename);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async approve(user: AuthUser, versionId: string, decision: 'approved' | 'rejected') {
    const v = await this.prisma.skillVersion.findUnique({ where: { id: versionId }, include: { skill: true } });
    if (!v) throw new NotFoundException();
    await this.prisma.skillVersion.update({ where: { id: versionId }, data: { status: decision, approvedById: user.id, approvedAt: new Date() } });
    if (decision === 'approved' && !v.skill.pinnedVersionId) await this.prisma.skill.update({ where: { id: v.skillId }, data: { activeVersionId: versionId, trust: v.skill.trust === 'untrusted' ? 'reviewed' : v.skill.trust } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: `skill.version.${decision}`, targetType: 'skill_version', targetId: versionId, details: { slug: v.skill.slug, hash: v.hash } });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'skill', slug: v.skill.slug, action: decision } });
    return { ok: true };
  }

  async setActive(user: AuthUser, skillId: string, versionId: string, pin: boolean) {
    const v = await this.prisma.skillVersion.findUnique({ where: { id: versionId } });
    if (!v || v.skillId !== skillId) throw new NotFoundException();
    if (v.status !== 'approved') throw new BadRequestException('Hanya versi approved yang bisa diaktifkan.');
    await this.prisma.skill.update({ where: { id: skillId }, data: { activeVersionId: versionId, pinnedVersionId: pin ? versionId : null } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: pin ? 'skill.pin' : 'skill.rollback', targetType: 'skill', targetId: skillId, details: { versionId } });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'skill', skillId, action: pin ? 'pinned' : 'rollback' } });
    return { ok: true };
  }

  async setStatus(user: AuthUser, skillId: string, status: 'active' | 'disabled' | 'revoked', emergency = false) {
    const s = await this.prisma.skill.update({ where: { id: skillId }, data: { status } });
    let killed = 0;
    if (emergency && status !== 'active') {
      // emergency revoke also stops running sessions whose manifest includes this skill
      const manifests = await this.prisma.sessionManifest.findMany({ select: { runId: true, skills: true } });
      const runIds = manifests.filter((m) => (m.skills as Array<{ skillId: string }>).some((x) => x.skillId === skillId)).map((m) => m.runId);
      const r = await this.prisma.taskRun.updateMany({ where: { id: { in: runIds }, status: { in: ['leased', 'running'] } }, data: { status: 'stop_requested' } });
      killed = r.count;
      await this.prisma.$executeRaw`SELECT pg_notify('hw_control', 'revoke')`;
    }
    await this.audit.log({ actorType: 'user', actorId: user.id, action: `skill.${status}`, targetType: 'skill', targetId: skillId, details: { emergency, stoppedRuns: killed } });
    await this.events.emit({ type: 'registry.changed', payload: { kind: 'skill', slug: s.slug, action: status, emergency, stoppedRuns: killed } });
    return { ok: true, stoppedRuns: killed };
  }

  async updateMeta(user: AuthUser, skillId: string, body: { compatibleAgents?: string[]; trust?: string; owner?: string }) {
    const s = await this.prisma.skill.update({ where: { id: skillId }, data: { compatibleAgents: body.compatibleAgents, trust: body.trust, owner: body.owner } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'skill.update', targetType: 'skill', targetId: skillId, details: body });
    return s;
  }
}
