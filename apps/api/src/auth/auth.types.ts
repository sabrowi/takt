export interface AuthUser {
  id: string;
  email: string;
  name: string;
  globalRole: 'admin' | 'user';
  kind: 'user';
}

/** Run-scoped service identity used by the internal MCP server (separate from human login). */
export interface SessionIdentity {
  kind: 'session';
  runId: string;
  taskId: string;
  projectId: string;
  role: string;
  agentId: string;
  tools: string[];
}

export type Principal = AuthUser | SessionIdentity;
