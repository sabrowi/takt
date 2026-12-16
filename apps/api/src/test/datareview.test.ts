import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { DataSourcesService } from '../datasources/datasources.service';
import { reviewPrompt } from '../runner/prompts';

const common = { taskKey: 'TASK-1', title: 'Customers per city', description: 'Count customers per city', type: 'DATA_REQUEST', repoSummary: '', contextDocs: [], answers: [], skillsAddendum: '' };

test('data review: evidence comes from the audit log and export artifacts of the analyst run', async () => {
  let auditWhere: any;
  const prisma = {
    auditLog: {
      findMany: async (q: any) => {
        auditWhere = q.where;
        return [
          { action: 'datasource.query', targetId: 'ds1', details: { sql: 'SELECT city, count(*) FROM customers GROUP BY city', rows: 3, truncated: false, redactedColumns: [] } },
          { action: 'datasource.query_failed', targetId: 'ds1', details: { sql: 'SELECT nope FROM customers', error: 'column "nope" does not exist' } },
        ];
      },
    },
    dataSource: { findMany: async () => [{ id: 'ds1', name: 'shop' }] },
    artifactVersion: {
      findMany: async () => [
        { id: 'v1', artifactId: 'a1', mime: 'text/csv', metadata: { export: true, dataSource: 'shop', rows: 3 }, artifact: { name: 'export-shop.csv', kind: 'csv' } },
        { id: 'v2', artifactId: 'a2', mime: 'text/csv', metadata: { export: true, dataSource: 'shop', rows: 3, sensitive: true }, artifact: { name: 'export-pii.csv', kind: 'csv' } },
      ],
    },
  };
  const artifacts = { readText: async (id: string) => (id === 'v1' ? 'city,count\nJakarta,10\nBandung,10\nSurabaya,10' : 'SECRET') };
  const svc = new DataSourcesService(prisma as any, null as any, null as any, artifacts as any);
  const ev = await svc.evidenceForRun('run-1');
  assert.deepEqual(auditWhere.details, { path: ['runId'], equals: 'run-1' });
  assert.match(ev, /\[shop\] SELECT city, count\(\*\)/);
  assert.match(ev, /3 baris/);
  assert.match(ev, /gagal: column "nope" does not exist/);
  assert.match(ev, /Jakarta,10/);
  assert.match(ev, /export-pii\.csv.*sensitif/);
  assert.doesNotMatch(ev, /SECRET/);

  const p = reviewPrompt({ ...common, plan: null, acceptanceCriteria: [], diffStat: '', diff: '', tests: '', narrative: '{"answer":"10 per city"}', reportKind: 'data', designPath: null, dataEvidence: ev, dataSources: ['shop'] });
  assert.match(p, /INDEPENDENT DATA REVIEWER/);
  assert.match(p, /query_data_source \(data sources: shop\)/);
  assert.match(p, /Jakarta,10/);
  assert.doesNotMatch(p, /Frozen diff/);
  const code = reviewPrompt({ ...common, plan: null, acceptanceCriteria: [], diffStat: 'x', diff: '+a', tests: '', narrative: '{}', reportKind: 'code', designPath: null });
  assert.match(code, /Frozen diff/);
});

test('internal MCP: data tools per session role', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const list = async (env: Record<string, string>) => {
    const c = new Client({ name: 't', version: '1' });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(__dirname, '..', 'mcp', 'takt-mcp.js')], env: { PATH: process.env.PATH ?? '', ...env }, stderr: 'ignore' }));
    const names = (await c.listTools()).tools.map((t) => t.name);
    await c.close();
    return names;
  };
  const analyst = await list({ HW_SESSION_ROLE: 'data_analyst' });
  assert.ok(analyst.includes('query_data_source') && analyst.includes('export_data'));
  const dataReviewer = await list({ HW_SESSION_ROLE: 'reviewer', HW_SESSION_DATA_TOOLS: 'query' });
  assert.ok(dataReviewer.includes('query_data_source') && !dataReviewer.includes('export_data'));
  const developer = await list({ HW_SESSION_ROLE: 'developer' });
  assert.ok(!developer.includes('query_data_source') && !developer.includes('export_data'));
  const discovery = await list({ HW_MCP_DISCOVERY: '1' });
  assert.equal(discovery.length, 7);
});
