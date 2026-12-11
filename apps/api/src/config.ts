import * as fs from 'fs';
import * as path from 'path';

/** Loads apps/api/.env (if present) without overriding variables already set by the process manager. */
function loadEnvFile() {
  const candidates = [path.resolve(__dirname, '../.env'), path.resolve(process.cwd(), '.env')];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"|"$/g, '');
    }
    break;
  }
}
loadEnvFile();

const req = (k: string, fallback?: string) => {
  const v = process.env[k] ?? fallback;
  if (v === undefined) throw new Error(`Missing env ${k}`);
  return v;
};

const dataDir = req('HW_DATA_DIR', path.resolve(__dirname, '../../../data'));

export const config = {
  apiPort: Number(req('HW_API_PORT', '4310')),
  previewPort: Number(req('HW_PREVIEW_PORT', '4320')),
  webOrigin: req('HW_WEB_ORIGIN', 'http://localhost:4300'),
  extraOrigins: (process.env.HW_EXTRA_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  jwtSecret: req('HW_JWT_SECRET'),
  masterKey: req('HW_MASTER_KEY'),
  dataDir,
  allowedRoots: req('HW_ALLOWED_ROOTS', `${dataDir}/repos`).split(',').map((s) => s.trim()).filter(Boolean),
  gitlabWebhookSecret: process.env.HW_GITLAB_WEBHOOK_SECRET ?? '',
  publicApiUrl: process.env.HW_PUBLIC_API_URL ?? `http://127.0.0.1:${req('HW_API_PORT', '4310')}/api`,
  workerSlots: Number(process.env.HW_WORKER_SLOTS ?? '3'),
  leaseTtlMs: Number(process.env.HW_LEASE_TTL_MS ?? '45000'),
  heartbeatMs: Number(process.env.HW_HEARTBEAT_MS ?? '10000'),
  quotaRefreshMs: Number(process.env.HW_QUOTA_REFRESH_MS ?? '60000'),
  enableSimulator: (process.env.HW_ENABLE_SIMULATOR ?? 'true') === 'true',
  dirs: {
    artifacts: path.join(dataDir, 'artifacts'),
    worktrees: path.join(dataDir, 'worktrees'),
    repos: path.join(dataDir, 'repos'),
    remotes: path.join(dataDir, 'remotes'),
    sessions: path.join(dataDir, 'sessions'),
    skills: path.join(dataDir, 'skills'),
    snapshots: path.join(dataDir, 'snapshots'),
    designWork: path.join(dataDir, 'design-work'),
    logs: path.join(dataDir, 'logs'),
    mockGitlab: path.join(dataDir, 'mock-gitlab'),
  },
};

for (const d of Object.values(config.dirs)) fs.mkdirSync(d, { recursive: true });
