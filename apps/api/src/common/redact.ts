// Secret redaction for logs, events, artifacts and prompts (PRD §11 security controls).

const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:private_key]'],
  [/\bsk-ant-[A-Za-z0-9_\-]{20,}/g, '[REDACTED:anthropic_key]'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_\-]{20,}/g, '[REDACTED:openai_key]'],
  [/\bglpat-[A-Za-z0-9_\-]{20,}/g, '[REDACTED:gitlab_token]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, '[REDACTED:github_token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws_key]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED:slack_token]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED:jwt]'],
  [/(\b(?:password|passwd|secret|api[_-]?key|token|access[_-]?key)\b\s*[:=]\s*)(["']?)[^\s"']{6,}\2/gi, '$1[REDACTED]'],
  [/(\/\/[^:/\s]+:)[^@/\s]{6,}@/g, '$1[REDACTED]@'],
];

const dynamicSecrets = new Set<string>();

/** Register concrete secret values (decrypted credentials) so they are scrubbed everywhere. */
export function registerSecret(value: string | undefined | null) {
  if (value && value.length >= 6) dynamicSecrets.add(value);
}

export function redact(input: string): string {
  if (!input) return input;
  let out = input;
  for (const s of dynamicSecrets) out = out.split(s).join('[REDACTED:credential]');
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = /^(password|secret|token|apiKey|api_key|authorization|ciphertext)$/i.test(k) ? '[REDACTED]' : redactDeep(v);
    }
    return out as T;
  }
  return value;
}

export interface SecretHit {
  pattern: string;
  line: number;
  file?: string;
  preview: string;
}

/** Deterministic secret scan used as a review gate on diffs (blocking finding). */
export function scanForSecrets(text: string, file?: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const [re, label] of PATTERNS.slice(0, 8)) {
      re.lastIndex = 0;
      if (re.test(line)) hits.push({ pattern: label, line: i + 1, file, preview: redact(line).slice(0, 160) });
    }
  });
  return hits;
}
