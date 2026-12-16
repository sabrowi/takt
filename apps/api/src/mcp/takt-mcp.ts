#!/usr/bin/env node
/**
 * Internal MCP server "takt-workspace". Runs as a stdio child of each agent session with a
 * run-scoped token. Every tool call is validated server-side (InternalSessionController) against the
 * session identity and task scope; no tool can change arbitrary state or merge.
 * Uses the low-level Server API with plain JSON Schemas (input is validated again by the backend).
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const API = process.env.TAKT_API_URL ?? process.env.HW_API_URL ?? 'http://127.0.0.1:4310/api';
const TOKEN = process.env.TAKT_SESSION_TOKEN ?? process.env.HW_SESSION_TOKEN ?? '';
const ROLE = process.env.TAKT_SESSION_ROLE ?? process.env.HW_SESSION_ROLE ?? '';

interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
  path: string;
  method: 'GET' | 'POST';
  after?: string;
}

const str = { type: 'string' };
const strArr = { type: 'array', items: str };

const TOOLS: ToolDef[] = [
  { name: 'get_task_context', description: 'Get the current task, approved plan, acceptance criteria, approved design, human answers and project context for this session.', inputSchema: { type: 'object', properties: {} }, path: '/context', method: 'GET' },
  {
    name: 'request_human_input',
    description: 'Ask the human a blocking question (clarification or permission). After calling this, STOP working and end your turn; the session will be resumed with the answer.',
    inputSchema: { type: 'object', properties: { title: { type: 'string', minLength: 3, maxLength: 300 }, body: { type: 'string', maxLength: 4000 }, options: { ...strArr, maxItems: 8 }, recommended: str }, required: ['title'] },
    path: '/questions',
    method: 'POST',
    after: 'Question recorded and the task moved to Need Response. Stop now and end your turn without further changes.',
  },
  {
    name: 'publish_artifact',
    description: 'Publish a file from your workspace as an immutable task artifact (report, data, screenshot, prototype file).',
    inputSchema: { type: 'object', properties: { path: str, name: str, kind: { type: 'string', enum: ['markdown', 'json', 'csv', 'image', 'attachment', 'log'] } }, required: ['path'] },
    path: '/artifacts',
    method: 'POST',
  },
  {
    name: 'save_checkpoint',
    description: 'Record progress (steps done/remaining). The platform snapshots the workspace so work can be resumed or handed over to another agent.',
    inputSchema: { type: 'object', properties: { stepsDone: strArr, stepsRemaining: strArr, note: str } },
    path: '/checkpoint',
    method: 'POST',
  },
  {
    name: 'report_completion',
    description: 'Submit your completion narrative (summary, changes, reasons, acceptance criteria status, limitations, deployment notes, security impact). Git facts and test results are collected by the platform.',
    inputSchema: { type: 'object', properties: { narrative: { type: 'object' } }, required: ['narrative'] },
    path: '/report',
    method: 'POST',
  },
];

// data tools: all for the data analyst and for registry discovery (Test connection); the reviewer of a data request
// gets query only (HW_SESSION_DATA_TOOLS=query). The backend checks the session token again on every call.
const DATA_TOOLS =
  ROLE === 'data_analyst' || process.env.TAKT_MCP_DISCOVERY === '1' || process.env.HW_MCP_DISCOVERY === '1'
    ? ['query', 'export']
    : (process.env.TAKT_SESSION_DATA_TOOLS ?? process.env.HW_SESSION_DATA_TOOLS ?? '').split(',');
if (DATA_TOOLS.includes('query')) {
  TOOLS.push({ name: 'query_data_source', description: 'Run a read-only SELECT on a project data source (row-limited, PII redacted, audited).', inputSchema: { type: 'object', properties: { source: str, sql: str }, required: ['source', 'sql'] }, path: '/data/query', method: 'POST' });
}
if (DATA_TOOLS.includes('export')) {
  TOOLS.push({ name: 'export_data', description: 'Export a read-only query result as a CSV/JSON/XLSX artifact.', inputSchema: { type: 'object', properties: { source: str, sql: str, format: { type: 'string', enum: ['csv', 'json', 'xlsx'] } }, required: ['source', 'sql'] }, path: '/data/export', method: 'POST' });
}

async function call(def: ToolDef, args: unknown) {
  const res = await fetch(`${API}/internal/session${def.path}`, {
    method: def.method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: def.method === 'GET' ? undefined : JSON.stringify(args ?? {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${text.slice(0, 500)}`);
  return text;
}

const server = new Server({ name: 'takt-workspace', version: '0.1.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const def = TOOLS.find((t) => t.name === req.params.name);
  if (!def) return { content: [{ type: 'text', text: `Unknown tool ${req.params.name}` }], isError: true };
  try {
    const text = await call(def, req.params.arguments);
    return { content: [{ type: 'text', text: def.after ? `${def.after}\n${text}` : text }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
  }
});

server.connect(new StdioServerTransport()).catch((e) => {
  process.stderr.write(String(e));
  process.exit(1);
});
