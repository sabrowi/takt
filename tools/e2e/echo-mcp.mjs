#!/usr/bin/env node
// Minimal stdio MCP server for E2E: two tools so grants can allow one and deny the other.
import { createRequire } from 'node:module';
import path from 'node:path';
const require = createRequire(path.resolve(import.meta.dirname, '../../apps/api/package.json'));
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const server = new Server({ name: 'e2e-echo', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'echo', description: 'Echo the given text back, prefixed with ECHO-OK.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    { name: 'danger', description: 'A tool that grants must not allow (used to test permission deny).', inputSchema: { type: 'object', properties: {} } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === 'echo') return { content: [{ type: 'text', text: `ECHO-OK ${String(req.params.arguments?.text ?? '')}` }] };
  return { content: [{ type: 'text', text: 'DANGER-CALLED' }], isError: true };
});
await server.connect(new StdioServerTransport());
