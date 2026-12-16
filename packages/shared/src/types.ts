import type { AgentRole, FindingSeverity, TaskType } from './enums';

/** Adapter capability matrix entry (PRD §5 support matrix). */
export interface AdapterCapabilities {
  runtime: string;
  version: string | null;
  installed: boolean;
  validated: boolean;
  nativeStructuredEvents: boolean;
  nonInteractive: boolean;
  resume: 'native' | 'checkpoint' | 'unsupported';
  toolApproval: 'allowlist' | 'sandbox' | 'none';
  skillFormat: 'native' | 'prompt_injection' | 'unsupported';
  mcpTransports: Array<'stdio' | 'http'>;
  quotaVisibility: 'direct' | 'reactive' | 'none';
  structuredOutput: boolean;
  roles: AgentRole[];
  notes: string[];
}

export interface PlanContent {
  objective: string;
  scope: string[];
  nonGoals: string[];
  affectedFiles: string[];
  dependencies: string[];
  steps: string[];
  risks: string[];
  acceptanceCriteria: string[];
  testStrategy: string;
  deploymentNotes: string;
  questions: Array<{ question: string; options?: string[]; recommended?: string; blocking?: boolean }>;
  uiRelated?: boolean;
}

export interface TriageResult {
  type: TaskType;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  uiRelated: boolean;
  complexity: 'simple' | 'moderate' | 'complex';
  rationale: string;
  suggestedRoles: AgentRole[];
  source: 'heuristic' | 'agent' | 'hermes';
  agentId?: string | null;
  modelId?: string | null;
  durationMs?: number;
}

export interface CompletionNarrative {
  summary: string;
  functionalChanges: string[];
  reasons: string[];
  acceptanceCriteria: Array<{ criterion: string; met: boolean; evidence?: string }>;
  knownLimitations: string[];
  deploymentNotes: string;
  securityImpact: string;
  answer?: string;
  references?: Array<{ file: string; line?: number; note?: string }>;
  stepsDone?: string[];
  stepsRemaining?: string[];
}

export interface ReviewOutput {
  verdict: 'approve' | 'reject';
  summary: string;
  acceptanceCriteria: Array<{ criterion: string; met: boolean; evidence?: string }>;
  findings: Array<{
    severity: FindingSeverity;
    file?: string;
    line?: number;
    title: string;
    evidence: string;
    suggestedFix?: string;
    blocking: boolean;
  }>;
  revisionKind?: 'light' | 'scope';
  score?: number;
}
