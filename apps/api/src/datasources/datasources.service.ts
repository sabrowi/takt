import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, Prisma } from '@prisma/client';
import { z } from 'zod';
import * as fs from 'fs';
import { Client } from 'pg';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { CredentialsService } from '../credentials/credentials.service';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { parse } from '../common/validation';
import { redact } from '../common/redact';
import { PathPolicyError, resolveInside, validateWorkerPath } from '../common/paths';
import type { AuthUser } from '../auth/auth.types';

/** `queryMode` exists in pg 8.11+ but not in @types/pg yet. */
type QueryConfig = import('pg').QueryConfig & { queryMode: 'extended' };

const DsDto = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]{2,40}$/),
  kind: z.enum(['postgres', 'mysql', 'local_dir']),
  credentialRefId: z.string().uuid().optional().nullable(),
  config: z
    .object({
      host: z.string().optional(),
      port: z.number().optional(),
      database: z.string().optional(),
      user: z.string().optional(),
      schemas: z.array(z.string()).default([]),
      rowLimit: z.number().int().min(1).max(100000).default(1000),
      timeoutMs: z.number().int().min(500).max(120000).default(15000),
      redactColumns: z.array(z.string()).default([]),
      sensitive: z.boolean().default(false),
      path: z.string().optional(),
    })
    .default({}),
});

const PII = /(email|e_mail|phone|telp|hp|password|passwd|token|secret|nik|ktp|npwp|address|alamat|ssn|card|cc_|iban|dob|birth)/i;
/**
 * Words that change data, anywhere in the query (a WITH can hold INSERT/UPDATE/DELETE, SELECT INTO creates a table,
 * FOR UPDATE locks rows). Statements such as COPY, CALL, DO or SET need no entry: a query must be one SELECT/WITH,
 * so words like comment, replace or lock stay usable as column and function names.
 */
const WRITE_WORDS = /\b(insert|into|update|delete|merge|upsert|drop|alter|create|truncate|grant|revoke|outfile|dumpfile)\b/i;
/** Function calls with effects a read-only transaction does not stop: server admin, files, network, locks, delays. */
const SIDE_EFFECT_FN = /\b(pg_sleep\w*|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_promote|pg_switch_wal|pg_create_restore_point|pg_read_file|pg_read_binary_file|pg_ls_\w+|pg_stat_file|pg_file_\w+|pg_notify|pg_advisory_\w+|lo_\w+|dblink\w*|set_config|sleep|benchmark|load_file|get_lock|release_lock|sys_exec|sys_eval)\s*\(/i;
const SQL_KINDS = ['postgres', 'mysql'];

export interface QueryResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  truncated: boolean;
  redactedColumns: string[];
  ms: number;
}

/** Read-only data connectors (PRD §11): allowlist, timeout, row limit, redaction, evidence logging. No writes in MVP. */
@Injectable()
export class DataSourcesService {
  constructor(private prisma: PrismaService, private audit: AuditService, private creds: CredentialsService, private artifacts: ArtifactsService) {}

  list(projectId: string) {
    return this.prisma.dataSource.findMany({ where: { projectId, enabled: true }, orderBy: { name: 'asc' } });
  }

  async create(user: AuthUser, projectId: string, body: unknown) {
    const dto = parse(DsDto, body);
    if (dto.kind === 'local_dir') {
      if (!dto.config.path) throw new BadRequestException('path wajib untuk local_dir.');
      if (dto.credentialRefId) throw new BadRequestException('Folder lokal tidak memakai credential.');
      try {
        dto.config.path = validateWorkerPath(dto.config.path, { mustExist: true });
      } catch (e) {
        if (e instanceof PathPolicyError) throw new BadRequestException(e.message);
        throw e;
      }
    } else {
      const cred = dto.credentialRefId ? await this.prisma.credentialRef.findUnique({ where: { id: dto.credentialRefId } }) : null;
      if (dto.credentialRefId) {
        // a project owner may only use global credentials or this project's own, never another project's database password
        if (!cred || cred.revokedAt) throw new BadRequestException('Credential tidak ditemukan atau sudah dicabut.');
        if (cred.scope === 'project' && cred.projectId !== projectId) throw new BadRequestException('Credential milik project lain tidak bisa dipakai di sini.');
        if (!['db_password', 'db_url', 'generic'].includes(cred.kind)) throw new BadRequestException(`Credential jenis ${cred.kind} bukan password/URL database; pakai db_password atau db_url.`);
      }
      if (cred?.kind !== 'db_url' && !(dto.config.host && dto.config.database && dto.config.user)) {
        throw new BadRequestException('Host, database dan user wajib diisi (atau pilih credential jenis db_url berisi URL koneksi lengkap).');
      }
    }
    const existing = await this.prisma.dataSource.findUnique({ where: { projectId_name: { projectId, name: dto.name } } });
    if (existing?.enabled) throw new ConflictException(`Nama data source "${dto.name}" sudah dipakai di project ini.`);
    const data = { kind: dto.kind, credentialRefId: dto.credentialRefId ?? null, config: dto.config as Prisma.InputJsonValue, readOnly: true, enabled: true };
    // a removed source keeps its row (audit trail); adding the name again brings it back with the new settings
    const ds = existing ? await this.prisma.dataSource.update({ where: { id: existing.id }, data }) : await this.prisma.dataSource.create({ data: { projectId, name: dto.name, ...data } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'datasource.create', targetType: 'data_source', targetId: ds.id, projectId, details: { name: ds.name, kind: ds.kind, reused: !!existing } });
    return ds;
  }

  async remove(user: AuthUser, id: string) {
    const ds = await this.prisma.dataSource.findUniqueOrThrow({ where: { id } });
    await this.prisma.dataSource.update({ where: { id }, data: { enabled: false } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'datasource.disable', targetType: 'data_source', targetId: id, projectId: ds.projectId });
    return { ok: true };
  }

  validateSql(sql: string): string {
    const stripped = sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').trim().replace(/;\s*$/, '');
    if (!stripped) throw new BadRequestException('Query kosong.');
    if (stripped.includes(';')) throw new BadRequestException('Hanya satu statement yang diizinkan.');
    if (!/^(select|with|explain\s+select)\b/i.test(stripped)) throw new BadRequestException('Hanya SELECT/WITH yang diizinkan (read-only).');
    const word = stripped.match(WRITE_WORDS);
    if (word) throw new BadRequestException(`Query mengandung "${word[1]}", yang tidak diizinkan untuk koneksi read-only.`);
    const fn = stripped.match(SIDE_EFFECT_FN);
    if (fn) throw new BadRequestException(`Fungsi ${fn[1]}() tidak diizinkan untuk koneksi read-only.`);
    return stripped;
  }

  private redactRows(ds: DataSource, columns: string[], rows: Array<Record<string, unknown>>) {
    const cfg = ds.config as { redactColumns?: string[] };
    const red = columns.filter((c) => PII.test(c) || (cfg.redactColumns ?? []).includes(c));
    const out = rows.map((r) => {
      const o: Record<string, unknown> = {};
      for (const c of columns) o[c] = red.includes(c) ? '[REDACTED]' : typeof r[c] === 'string' ? redact(r[c] as string) : r[c];
      return o;
    });
    return { rows: out, redactedColumns: red };
  }

  async query(ds: DataSource, sql: string, actor: { type: 'user' | 'agent'; id?: string; taskId?: string; runId?: string }): Promise<QueryResult> {
    if (!ds.enabled) throw new BadRequestException('Data source dinonaktifkan.');
    const cfg = ds.config as { host?: string; port?: number; database?: string; user?: string; schemas?: string[]; rowLimit?: number; timeoutMs?: number };
    const limit = cfg.rowLimit ?? 1000;
    const timeout = cfg.timeoutMs ?? 15000;
    const q = this.validateSql(sql);
    const started = Date.now();
    let columns: string[] = [];
    let rows: Array<Record<string, unknown>> = [];
    if (!SQL_KINDS.includes(ds.kind)) throw new BadRequestException('Query SQL hanya untuk postgres/mysql.');
    const secret = ds.credentialRefId ? await this.creds.reveal(ds.credentialRefId) : undefined;
    const connectMs = Math.min(timeout, 15000);
    // EXPLAIN cannot sit inside a subquery; everything else gets the row limit from the wrapper
    const text = /^explain\b/i.test(q) ? q : `SELECT * FROM (${q}) AS hw_q LIMIT ${limit + 1}`;
    let stage = 'connect';
    try {
      if (ds.kind === 'postgres') {
        const client = new Client(secret?.startsWith('postgres') ? { connectionString: secret, connectionTimeoutMillis: connectMs } : { host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: secret, connectionTimeoutMillis: connectMs });
        client.on('error', () => undefined);
        await client.connect();
        stage = 'query';
        try {
          await client.query('BEGIN READ ONLY');
          await client.query(`SET LOCAL statement_timeout = ${Math.floor(timeout)}`);
          if (cfg.schemas?.length) await client.query(`SET LOCAL search_path = ${cfg.schemas.map((s) => `"${s.replace(/"/g, '')}"`).join(', ')}`);
          // extended protocol: the server itself refuses a second statement
          const r = await client.query({ text, queryMode: 'extended' } as QueryConfig);
          columns = r.fields.map((f) => f.name);
          rows = r.rows;
        } finally {
          await client.query('ROLLBACK').catch(() => undefined);
          await client.end().catch(() => undefined);
        }
      } else {
        const mysql = await import('mysql2/promise');
        const conn = secret?.startsWith('mysql') ? await mysql.createConnection({ uri: secret, connectTimeout: connectMs }) : await mysql.createConnection({ host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: secret, connectTimeout: connectMs });
        stage = 'query';
        try {
          await conn.query('SET SESSION TRANSACTION READ ONLY');
          await conn.query('START TRANSACTION READ ONLY');
          const [r, f] = await conn.query({ sql: text, timeout });
          rows = r as Array<Record<string, unknown>>;
          columns = (f as Array<{ name: string }>).map((x) => x.name);
        } finally {
          await conn.query('ROLLBACK').catch(() => undefined);
          await conn.end().catch(() => undefined);
        }
      }
    } catch (e) {
      if (e instanceof HttpException) throw e;
      const detail = redact(String((e as Error).message || (e as { code?: string }).code || e)).slice(0, 400);
      await this.audit.log({ actorType: actor.type, actorId: actor.id, action: 'datasource.query_failed', targetType: 'data_source', targetId: ds.id, projectId: ds.projectId, details: { sql: q.slice(0, 2000), stage, error: detail, taskId: actor.taskId, runId: actor.runId } });
      throw new BadRequestException(stage === 'connect' ? `Tidak bisa terhubung ke database: ${detail}` : `Query gagal: ${detail}`);
    }
    const truncated = rows.length > limit;
    const red = this.redactRows(ds, columns, rows.slice(0, limit));
    const ms = Date.now() - started;
    await this.audit.log({ actorType: actor.type, actorId: actor.id, action: 'datasource.query', targetType: 'data_source', targetId: ds.id, projectId: ds.projectId, details: { sql: q.slice(0, 2000), rows: red.rows.length, truncated, redactedColumns: red.redactedColumns, ms, taskId: actor.taskId, runId: actor.runId } });
    return { columns, rows: red.rows, truncated, redactedColumns: red.redactedColumns, ms };
  }

  async exportQuery(ds: DataSource, sql: string, format: 'csv' | 'json' | 'xlsx', ctx: { taskId: string; projectId: string; runId?: string; actor: { type: 'user' | 'agent'; id?: string } }) {
    const res = await this.query(ds, sql, { ...ctx.actor, taskId: ctx.taskId, runId: ctx.runId });
    let content: Buffer;
    if (format === 'json') content = Buffer.from(JSON.stringify({ columns: res.columns, rows: res.rows, truncated: res.truncated, redactedColumns: res.redactedColumns }, null, 2));
    else if (format === 'csv') {
      const esc = (v: unknown) => {
        const s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      content = Buffer.from([res.columns.join(','), ...res.rows.map((r) => res.columns.map((c) => esc(r[c])).join(','))].join('\n'));
    } else {
      const wb = new ExcelJS.Workbook();
      const sheet = wb.addWorksheet('data');
      sheet.addRow(res.columns);
      for (const r of res.rows) sheet.addRow(res.columns.map((c) => r[c] as ExcelJS.CellValue));
      content = Buffer.from(await wb.xlsx.writeBuffer());
    }
    const sensitive = !!(ds.config as { sensitive?: boolean }).sensitive;
    const { version, artifact } = await this.artifacts.storeContent({
      projectId: ctx.projectId,
      taskId: ctx.taskId,
      stage: 'IN_PROGRESS',
      name: `export-${ds.name}.${format}`,
      kind: format === 'xlsx' ? 'xlsx' : format === 'json' ? 'json' : 'csv',
      content,
      createdByType: ctx.actor.type === 'agent' ? 'agent' : 'user',
      createdById: ctx.actor.id,
      runId: ctx.runId,
      metadata: { export: true, dataSource: ds.name, sql: sql.slice(0, 2000), rows: res.rows.length, truncated: res.truncated, redactedColumns: res.redactedColumns, sensitive },
      approvalStatus: sensitive ? 'pending' : 'none',
    });
    return { artifactId: artifact.id, versionId: version.id, rows: res.rows.length, truncated: res.truncated, redactedColumns: res.redactedColumns, sensitive };
  }

  /**
   * What a data run actually did, from the platform's own records: the audited queries and the exports it produced.
   * The reviewer of a data request checks the analyst's answer against this instead of taking the narrative on trust.
   */
  async evidenceForRun(runId: string): Promise<string> {
    const logs = await this.prisma.auditLog.findMany({ where: { action: { in: ['datasource.query', 'datasource.query_failed'] }, details: { path: ['runId'], equals: runId } }, orderBy: { at: 'asc' }, take: 40 });
    const names = new Map((await this.prisma.dataSource.findMany({ where: { id: { in: logs.map((l) => l.targetId ?? '') } }, select: { id: true, name: true } })).map((d) => [d.id, d.name]));
    const queries = logs.map((l, i) => {
      const d = l.details as { sql?: string; rows?: number; truncated?: boolean; redactedColumns?: string[]; error?: string };
      const head = `${i + 1}. [${names.get(l.targetId ?? '') ?? '?'}] ${d.sql ?? ''}`;
      return l.action === 'datasource.query_failed' ? `${head}\n   → gagal: ${d.error ?? ''}` : `${head}\n   → ${d.rows ?? 0} baris${d.truncated ? ' (terpotong oleh row limit)' : ''}${d.redactedColumns?.length ? `, kolom diredaksi: ${d.redactedColumns.join(', ')}` : ''}`;
    });
    const versions = await this.prisma.artifactVersion.findMany({ where: { runId, metadata: { path: ['export'], equals: true } }, include: { artifact: true }, orderBy: { createdAt: 'asc' }, take: 10 });
    const exports: string[] = [];
    for (const v of versions) {
      const m = v.metadata as { dataSource?: string; rows?: number; truncated?: boolean; sensitive?: boolean };
      const head = `- ${v.artifact.name} (artifact ${v.artifactId}, dari ${m.dataSource ?? '?'}, ${m.rows ?? 0} baris${m.truncated ? ', terpotong' : ''})`;
      if (m.sensitive || v.mime.includes('spreadsheet') || v.artifact.kind === 'xlsx') {
        exports.push(`${head}: ${m.sensitive ? 'sensitif, isi tidak ditampilkan' : 'xlsx, isi tidak ditampilkan'}`);
        continue;
      }
      const text = await this.artifacts.readText(v.id, 8000).catch(() => '');
      exports.push(`${head}:\n\`\`\`\n${text.split('\n').slice(0, 40).join('\n')}\n\`\`\``);
    }
    return [`### Query yang dijalankan analis (audit platform)`, queries.length ? queries.join('\n') : '(tidak ada query tercatat)', '', `### Export yang dibuat`, exports.length ? exports.join('\n') : '(tidak ada export)'].join('\n');
  }

  async byName(projectId: string, name: string) {
    const ds = await this.prisma.dataSource.findUnique({ where: { projectId_name: { projectId, name } } });
    if (!ds) throw new NotFoundException(`Data source ${name} tidak ditemukan pada project.`);
    return ds;
  }

  /** local_dir connector: list/read files under the allowed directory only. */
  listDir(ds: DataSource, rel = '') {
    const root = (ds.config as { path: string }).path;
    let target: string;
    try {
      target = resolveInside(root, rel || '.');
    } catch {
      throw new BadRequestException('Path keluar dari data source.');
    }
    return fs.readdirSync(target, { withFileTypes: true }).slice(0, 500).map((e) => ({ name: e.name, dir: e.isDirectory() }));
  }
}
