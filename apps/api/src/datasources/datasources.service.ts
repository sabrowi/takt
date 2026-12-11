import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, Prisma } from '@prisma/client';
import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../prisma.service';
import { AuditService } from '../audit/audit.service';
import { CredentialsService } from '../credentials/credentials.service';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { parse } from '../common/validation';
import { redact } from '../common/redact';
import { validateWorkerPath } from '../common/paths';
import type { AuthUser } from '../auth/auth.types';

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
const FORBIDDEN = /\b(insert|into|update|delete|merge|upsert|drop|alter|create|truncate|grant|revoke|copy|call|do|set|reset|lock|vacuum|analyze|cluster|reindex|comment|security|refresh|listen|notify|load|handler|rename|replace|outfile|dumpfile|pg_sleep|dblink|lo_import|lo_export|pg_read_file|pg_ls_dir)\b/i;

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
    return this.prisma.dataSource.findMany({ where: { projectId }, orderBy: { name: 'asc' } });
  }

  async create(user: AuthUser, projectId: string, body: unknown) {
    const dto = parse(DsDto, body);
    if (dto.kind === 'local_dir') {
      if (!dto.config.path) throw new BadRequestException('path wajib untuk local_dir.');
      dto.config.path = validateWorkerPath(dto.config.path, { mustExist: true });
    }
    const ds = await this.prisma.dataSource.create({ data: { projectId, name: dto.name, kind: dto.kind, credentialRefId: dto.credentialRefId ?? null, config: dto.config as Prisma.InputJsonValue, readOnly: true } });
    await this.audit.log({ actorType: 'user', actorId: user.id, action: 'datasource.create', targetType: 'data_source', targetId: ds.id, projectId, details: { name: ds.name, kind: ds.kind } });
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
    if (FORBIDDEN.test(stripped)) throw new BadRequestException('Query mengandung keyword yang tidak diizinkan untuk koneksi read-only.');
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

  async query(ds: DataSource, sql: string, actor: { type: 'user' | 'agent'; id?: string; taskId?: string }): Promise<QueryResult> {
    if (!ds.enabled) throw new BadRequestException('Data source dinonaktifkan.');
    const cfg = ds.config as { host?: string; port?: number; database?: string; user?: string; schemas?: string[]; rowLimit?: number; timeoutMs?: number };
    const limit = cfg.rowLimit ?? 1000;
    const timeout = cfg.timeoutMs ?? 15000;
    const q = this.validateSql(sql);
    const started = Date.now();
    let columns: string[] = [];
    let rows: Array<Record<string, unknown>> = [];
    const secret = ds.credentialRefId ? await this.creds.reveal(ds.credentialRefId) : undefined;
    if (ds.kind === 'postgres') {
      const client = new Client(secret?.startsWith('postgres') ? { connectionString: secret } : { host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: secret });
      await client.connect();
      try {
        await client.query('BEGIN READ ONLY');
        await client.query(`SET LOCAL statement_timeout = ${Math.floor(timeout)}`);
        if (cfg.schemas?.length) await client.query(`SET LOCAL search_path = ${cfg.schemas.map((s) => `"${s.replace(/"/g, '')}"`).join(', ')}`);
        const r = await client.query(`SELECT * FROM (${q}) AS hw_q LIMIT ${limit + 1}`);
        columns = r.fields.map((f) => f.name);
        rows = r.rows;
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        await client.end();
      }
    } else if (ds.kind === 'mysql') {
      const mysql = await import('mysql2/promise');
      const conn = secret?.startsWith('mysql') ? await mysql.createConnection(secret) : await mysql.createConnection({ host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: secret });
      try {
        await conn.query('SET SESSION TRANSACTION READ ONLY');
        await conn.query('START TRANSACTION READ ONLY');
        const [r, f] = await conn.query({ sql: `SELECT * FROM (${q}) AS hw_q LIMIT ${limit + 1}`, timeout });
        rows = r as Array<Record<string, unknown>>;
        columns = (f as Array<{ name: string }>).map((x) => x.name);
      } finally {
        await conn.query('ROLLBACK').catch(() => undefined);
        await conn.end();
      }
    } else {
      throw new BadRequestException('Query SQL hanya untuk postgres/mysql.');
    }
    const truncated = rows.length > limit;
    const red = this.redactRows(ds, columns, rows.slice(0, limit));
    const ms = Date.now() - started;
    await this.audit.log({ actorType: actor.type, actorId: actor.id, action: 'datasource.query', targetType: 'data_source', targetId: ds.id, projectId: ds.projectId, details: { sql: q.slice(0, 2000), rows: red.rows.length, truncated, redactedColumns: red.redactedColumns, ms, taskId: actor.taskId } });
    return { columns, rows: red.rows, truncated, redactedColumns: red.redactedColumns, ms };
  }

  async exportQuery(ds: DataSource, sql: string, format: 'csv' | 'json' | 'xlsx', ctx: { taskId: string; projectId: string; runId?: string; actor: { type: 'user' | 'agent'; id?: string } }) {
    const res = await this.query(ds, sql, { ...ctx.actor, taskId: ctx.taskId });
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

  async byName(projectId: string, name: string) {
    const ds = await this.prisma.dataSource.findUnique({ where: { projectId_name: { projectId, name } } });
    if (!ds) throw new NotFoundException(`Data source ${name} tidak ditemukan pada project.`);
    return ds;
  }

  /** local_dir connector: list/read files under the allowed directory only. */
  listDir(ds: DataSource, rel = '') {
    const root = (ds.config as { path: string }).path;
    const target = path.resolve(root, rel);
    if (!target.startsWith(root)) throw new BadRequestException('Path keluar dari data source.');
    return fs.readdirSync(target, { withFileTypes: true }).slice(0, 500).map((e) => ({ name: e.name, dir: e.isDirectory() }));
  }
}
