import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService, Tx } from '../prisma.service';
import { EventsService } from '../events/events.service';
import { config } from '../config';
import { hmacSign, sha256 } from '../common/crypto';
import { redact } from '../common/redact';
import { resolveInside } from '../common/paths';

const MAX_FILE = 25 * 1024 * 1024;
const MAX_BUNDLE_FILES = 200;
const TEXT_KINDS = new Set(['markdown', 'json', 'diff', 'test_log', 'log', 'csv']);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.csv': 'text/csv; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain; charset=utf-8',
  '.diff': 'text/x-diff; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};
export const mimeFor = (file: string) => MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

export interface StoreInput {
  projectId: string;
  taskId?: string | null;
  stage?: string | null;
  revisionNumber?: number | null;
  name: string;
  kind: string;
  createdByType: 'agent' | 'user' | 'system';
  createdById?: string | null;
  runId?: string | null;
  metadata?: Record<string, unknown>;
  approvalStatus?: 'none' | 'pending';
}

/**
 * Artifact manager (PRD §10): immutable versions per task/stage/revision with checksum.
 * Text artifacts are secret-redacted before storage. Rows survive content purges so approvals and
 * version references never break.
 */
@Injectable()
export class ArtifactsService {
  constructor(private prisma: PrismaService, private events: EventsService) {}

  private async nextVersion(tx: Tx, input: StoreInput) {
    let artifact = await tx.artifact.findFirst({ where: { taskId: input.taskId ?? null, projectId: input.projectId, stage: input.stage ?? null, name: input.name } });
    if (!artifact) {
      artifact = await tx.artifact.create({ data: { projectId: input.projectId, taskId: input.taskId ?? null, stage: input.stage ?? null, revisionNumber: input.revisionNumber ?? null, name: input.name, kind: input.kind } });
    }
    const last = await tx.artifactVersion.findFirst({ where: { artifactId: artifact.id }, orderBy: { version: 'desc' } });
    return { artifact, version: (last?.version ?? 0) + 1 };
  }

  async storeContent(input: StoreInput & { content: string | Buffer; mime?: string; fileName?: string }, tx?: Tx) {
    let buf = typeof input.content === 'string' ? Buffer.from(input.content) : input.content;
    if (TEXT_KINDS.has(input.kind)) buf = Buffer.from(redact(buf.toString('utf8')));
    if (buf.length > MAX_FILE) throw new BadRequestException(`Artifact melebihi ${MAX_FILE / 1024 / 1024} MB.`);
    const exec = async (db: Tx) => {
      const { artifact, version } = await this.nextVersion(db, input);
      const fileName = input.fileName ?? input.name;
      const objectKey = path.join(artifact.id, `v${version}`, fileName);
      const abs = path.join(config.dirs.artifacts, objectKey);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, buf);
      const v = await db.artifactVersion.create({
        data: {
          artifactId: artifact.id,
          version,
          objectKey,
          entryFile: fileName,
          checksum: sha256(buf),
          size: buf.length,
          mime: input.mime ?? mimeFor(fileName),
          createdByType: input.createdByType,
          createdById: input.createdById,
          runId: input.runId,
          metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
          approvalStatus: input.approvalStatus ?? 'none',
        },
      });
      await this.events.emit({ type: 'artifact.created', projectId: input.projectId, taskId: input.taskId, runId: input.runId, payload: { artifactId: artifact.id, versionId: v.id, name: input.name, kind: input.kind, version, stage: input.stage } }, db);
      return { artifact, version: v };
    };
    return tx ? exec(tx) : this.prisma.$transaction(exec);
  }

  /** Store a directory (HTML prototype bundle). Checksum covers every file path + content. */
  async storeBundle(input: StoreInput & { dir: string; entryFile: string }, tx?: Tx) {
    const files = walk(input.dir).filter((f) => !f.split(path.sep).some((p) => p.startsWith('.')));
    if (files.length > MAX_BUNDLE_FILES) throw new BadRequestException('Bundle terlalu banyak file.');
    if (!files.includes(input.entryFile)) throw new BadRequestException(`Entry file ${input.entryFile} tidak ada di bundle.`);
    const exec = async (db: Tx) => {
      const { artifact, version } = await this.nextVersion(db, input);
      const objectKey = path.join(artifact.id, `v${version}`);
      const destRoot = path.join(config.dirs.artifacts, objectKey);
      let total = 0;
      const manifest: Array<{ path: string; sha256: string; size: number }> = [];
      for (const f of files.sort()) {
        const src = resolveInside(input.dir, f);
        let buf = fs.readFileSync(src);
        if (/\.(html|css|js|json|md|txt|svg)$/i.test(f)) buf = Buffer.from(redact(buf.toString('utf8')));
        total += buf.length;
        if (total > MAX_FILE) throw new BadRequestException('Bundle melebihi batas ukuran.');
        const dest = path.join(destRoot, f);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
        manifest.push({ path: f, sha256: sha256(buf), size: buf.length });
      }
      const checksum = sha256(manifest.map((m) => `${m.path}:${m.sha256}`).join('\n'));
      const v = await db.artifactVersion.create({
        data: {
          artifactId: artifact.id,
          version,
          objectKey,
          entryFile: input.entryFile,
          checksum,
          size: total,
          mime: 'text/html; charset=utf-8',
          createdByType: input.createdByType,
          createdById: input.createdById,
          runId: input.runId,
          metadata: { ...(input.metadata ?? {}), files: manifest } as Prisma.InputJsonValue,
          approvalStatus: input.approvalStatus ?? 'none',
        },
      });
      await this.events.emit({ type: 'artifact.created', projectId: input.projectId, taskId: input.taskId, runId: input.runId, payload: { artifactId: artifact.id, versionId: v.id, name: input.name, kind: 'html_bundle', version, stage: input.stage } }, db);
      return { artifact, version: v };
    };
    return tx ? exec(tx) : this.prisma.$transaction(exec);
  }

  async filePath(versionId: string, file?: string) {
    const v = await this.prisma.artifactVersion.findUnique({ where: { id: versionId }, include: { artifact: true } });
    if (!v) throw new NotFoundException('Artifact tidak ditemukan.');
    if (v.purgedAt) throw new NotFoundException('Konten artifact sudah dihapus oleh retention policy.');
    const base = path.join(config.dirs.artifacts, v.objectKey);
    if (v.artifact.kind === 'html_bundle') {
      const rel = file && file.length ? file : v.entryFile ?? 'index.html';
      return { version: v, abs: resolveInside(base, rel), mime: mimeFor(rel) };
    }
    return { version: v, abs: base, mime: v.mime };
  }

  async readText(versionId: string, max = 2_000_000) {
    const { abs } = await this.filePath(versionId);
    const buf = fs.readFileSync(abs);
    return buf.subarray(0, max).toString('utf8');
  }

  /** Signed, short-lived preview token for the isolated preview origin. */
  signPreview(versionId: string, ttlSec = 3600) {
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const payload = `${versionId}.${exp}`;
    return `${Buffer.from(payload).toString('base64url')}.${hmacSign(payload)}`;
  }

  verifyPreview(token: string): string | null {
    const [p, sig] = token.split('.');
    if (!p || !sig) return null;
    const payload = Buffer.from(p, 'base64url').toString();
    if (hmacSign(payload) !== sig) return null;
    const [versionId, exp] = payload.split('.');
    if (Number(exp) < Date.now() / 1000) return null;
    return versionId;
  }

  /**
   * Retention (Settings → retention): purge the content of old, unapproved artifacts. Logs and test logs use
   * `logDays`, everything else `artifactDays`. Approved versions (approval evidence) are never purged; rows stay.
   */
  async purgeExpired() {
    const row = await this.prisma.setting.findUnique({ where: { key: 'retention' } });
    const r = (row?.value ?? {}) as { logDays?: number; artifactDays?: number };
    const logCut = new Date(Date.now() - Math.max(1, r.logDays ?? 30) * 86400_000);
    const artCut = new Date(Date.now() - Math.max(1, r.artifactDays ?? 180) * 86400_000);
    const old = await this.prisma.artifactVersion.findMany({
      where: {
        purgedAt: null,
        approvalStatus: { not: 'approved' },
        OR: [
          { retentionUntil: { lt: new Date() } },
          { createdAt: { lt: logCut }, artifact: { kind: { in: ['log', 'test_log'] } } },
          { createdAt: { lt: artCut }, artifact: { kind: { notIn: ['log', 'test_log'] } } },
        ],
      },
      take: 200,
    });
    for (const v of old) {
      fs.rmSync(path.join(config.dirs.artifacts, v.objectKey), { recursive: true, force: true });
      await this.prisma.artifactVersion.update({ where: { id: v.id }, data: { purgedAt: new Date() } });
    }
    return old.length;
  }
}

function walk(dir: string, base = dir, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue; // never follow links out of the bundle
    if (e.isDirectory()) walk(p, base, out);
    else out.push(path.relative(base, p));
  }
  return out;
}
