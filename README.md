# Takt

Takt is a self-hosted Kanban control room for orchestrating AI coding agents. A deterministic workflow engine in the backend owns task state, stage gates, leases, and approvals. Coding agents (Claude Code, Codex CLI, Antigravity, OpenCode, and Grok Build) execute work in isolated workspaces and can also handle task triage. Hermes CLI is supported as an optional triage integration rather than a required dependency.

Architecture notes, spike results, and known trade-offs are documented in [`docs/DECISIONS.md`](docs/DECISIONS.md).

## Repository layout

| Component | Path | Stack |
|---|---|---|
| API, realtime gateway, preview origin | `apps/api` (`dist/main.js`) | NestJS 11, Prisma 6, PostgreSQL 16, Socket.IO |
| Worker (scheduler, leases, runner, adapters) | `apps/api` (`dist/worker.js`) | Separate Node process, Postgres `SKIP LOCKED` queue |
| Dashboard | `apps/web` | Next.js 16, React 19, Tailwind 4, dnd-kit (CSS Virtual Office, SVG Network) |
| Shared contracts (workflows, gates, enums, events) | `packages/shared` | TypeScript shared between server and client |
| Mock GitLab (MRs, pipelines, webhooks) | `tools/mock-gitlab` | Dependency-free `node:http` server |
| End-to-end test suite | `tools/e2e/run.mjs` | Runs against the live stack |
| Infrastructure | `infra/docker-compose.yml`, `ecosystem.config.js` | Postgres in Docker, processes managed by pm2 |

## Getting started

Prerequisites: Node 22+, pnpm 11, Docker, and git. Agent CLIs (`claude`, `codex`, `agy`, `opencode`, `grok`, `hermes`) are optional; any missing binary is reported as `not installed`.

```bash
# 1. Start PostgreSQL (required password stored in infra/.env, ignored by git)
echo "HW_DB_PASSWORD=$(openssl rand -hex 24)" > infra/.env
docker compose --env-file infra/.env -f infra/docker-compose.yml up -d

# 2. Configure the API
cp apps/api/.env.example apps/api/.env
# Set the same DB password in DATABASE_URL and generate 32-byte hex values
# (openssl rand -hex 32) for TAKT_JWT_SECRET, TAKT_MASTER_KEY,
# TAKT_GITLAB_WEBHOOK_SECRET, and TAKT_GITHUB_WEBHOOK_SECRET.

# 3. Install dependencies and build
pnpm install
pnpm --filter @takt/shared build
pnpm --filter @takt/api build
pnpm --filter @takt/web build

# 4. Migrate and seed
# Seed is idempotent; generated credentials are written to data/ADMIN_CREDENTIALS.txt (mode 0600).
cd apps/api && npx prisma migrate deploy && node dist/seed.js && cd ../..

# 5. Start all processes
pm2 start ecosystem.config.js
# Reload environment variables after editing apps/api/.env:
#   pm2 restart ecosystem.config.js --update-env
```

`TAKT_*` environment variables are preferred; legacy `HW_*` variable names continue to work as fallbacks.

| pm2 process | Port | Role |
|---|---|---|
| `takt-web` | 4300 | Dashboard UI (proxies `/api/*` to the API) |
| `takt-api` | 4310 | REST `/api`, WebSocket `/socket.io`, GitLab/GitHub webhooks |
| (inside `takt-api`) | 4320 | Separate origin for HTML design previews (sandboxed iframe, signed tokens) |
| `takt-worker` | none | Job scheduler and agent session runner |

`tools/mock-gitlab` (port 4330) emulates GitLab for local testing and E2E runs. Start it manually when running the E2E suite.

Health check:

```bash
curl http://127.0.0.1:4310/api/health
# {"ok":true,"db":"up","workersOnline":1}
```

## Orchestration and triage

Takt separates workflow enforcement from LLM decisions:

- Six Kanban columns (`BACKLOG`, `PLAN`, `NEED_RESPONSE`, `IN_PROGRESS`, `REVIEW`, `DONE`) and 10 task types (`FEATURE`, `BUG_FIX`, `HOTFIX`, `QUESTION`, `DATA_REQUEST`, `INVESTIGATION`, `REFACTOR`, `DOCUMENTATION`, `MAINTENANCE`, `CODE_REVIEW`) are enforced server-side by deterministic gate rules in `packages/shared/src/workflow.ts`.
- Triage follows the `orchestrator` role routing chain configured in **Agents & Models**:
  - Leaving the `orchestrator` chain empty uses Takt's built-in deterministic heuristic (no LLM calls, no token usage).
  - Adding any enabled coding agent (Claude Code, Codex, Antigravity, OpenCode, Grok Build) runs structured JSON triage with automatic fallback across the chain.
  - Hermes CLI can be enabled in the optional integration panel on **Agents & Models** and added to `orchestrator` routing if desired.
  - If all configured triage agents are unavailable or fail, Takt falls back to the built-in heuristic while preserving any type or priority chosen manually by the user.

## Projects and repositories

1. Open **Projects -> New project** (admin) and set a key, name, and description.
2. Add one or more repositories or local folders to the project:
   - Local Git on worker: an existing Git directory on the host. Agents run in separate git worktrees so the main working tree stays untouched. GitHub or GitLab metadata is detected from the `origin` remote.
   - Remote Git: an HTTPS or SSH URL cloned into `data/repos/<id>-<name>` on first run.
   - Local non-git folder: no branches or PR/MRs; agent writes require explicit per-task human approval and create a backup snapshot first.
3. Local paths must fall inside `TAKT_ALLOWED_ROOTS` (comma-separated in `apps/api/.env`). After changing it, run `pm2 restart ecosystem.config.js --only takt-api,takt-worker --update-env`. The server always rejects dot-prefixed hidden directories (`.ssh`, `.claude`), password-manager directories (`bwdata*`, `bitwarden*`, `vaultwarden*`), home directories (folders directly containing `.ssh`, `.bashrc`, etc.), the root directory itself, and Takt's own application directory. Extra absolute paths can be blocked via `TAKT_DENIED_PATHS`. Folder browsing is restricted to admins and project owners.
4. Add credentials under **Credentials** (`github_token` fine-grained PAT with Contents and Pull requests read/write, or `gitlab_token` with `api` and `write_repository`) and attach them to the repository. Tokens are supplied to git via `GIT_ASKPASS` and never written into remote URLs.

After an approved review, repositories connected to GitHub or GitLab push the task branch and open a pull request or merge request idempotently. Repositories without a forge connection or token skip pushing, keep the branch locally on the server, and notify project members for manual merging.

Optional webhooks for merge and CI tracking:

- GitLab: `POST /api/webhooks/gitlab`, header `X-Gitlab-Token` matching `TAKT_GITLAB_WEBHOOK_SECRET`, subscribed to Merge request and Pipeline events.
- GitHub: `POST /api/webhooks/github`, content type `application/json`, secret matching `TAKT_GITHUB_WEBHOOK_SECRET`, subscribed to Pull requests and Workflow runs events. Failed workflow runs on the reviewed head commit spawn a revision task.

## Project context

The **Context** tab stores per-project markdown documents (`PROJECT.md`, `ARCHITECTURE.md`, and similar files) injected into every agent prompt, truncated at 6,000 characters each. Clicking **Fill with AI** starts a read-only Question task (using `researcher` role routing, even when project `autoStart` is off) that inspects all project repositories and submits proposed document updates as diffs. Proposals are never auto-applied: humans can review, edit, apply as a new version, or reject them. Applying over a document modified since the proposal was created requires confirmation.

## Agents, models, and CLI management

- Model discovery in **Agents & Models** queries each runtime's CLI (`codex debug models`, `agy models`, `opencode models`, `grok models`; Claude Code uses a built-in catalog since the CLI has no list command). A model is only saved if a live verification probe succeeds. Failed re-verifications (such as quota exhaustion) keep the model registered; deleting a model is blocked while it is referenced in role routing, pinned by an open task, or executing an active run. Antigravity (Gemini) and Antigravity (Claude) only accept their respective model families because their quota pools are separate.
- The CLI install and update panel checks installed and latest versions for Claude Code, Codex, Antigravity, Grok Build, and OpenCode every 6 hours (or on demand). Admins can install missing CLIs via official installers, update via built-in updaters, or pin/roll back versions (all except Antigravity). During an install or update, that runtime stops accepting new leases; updates are refused if runs are active, and cross-major updates outside the adapter's validated major version require confirmation.

## Seed accounts and demo mode

Check `data/ADMIN_CREDENTIALS.txt` after seeding (`admin@takt.local` on fresh installs; existing upgrades keep their previous admin account). When `HW_SEED_DEMO=true` (default), seed creates a `DEMO` project wired to deterministic `simulator` agents so every workflow can be exercised without spending provider quota, along with `demo-shop` (local bare remote + mock GitLab), `demo-notes` (local non-git folder), and a read-only Postgres data source (`sales`, with `customer_email` redacted).

Simulator directives supported in task descriptions: `[sim:question]`, `[sim:plan-question]`, `[sim:quota]`, `[sim:reject-once]`, `[sim:reject-twice]`, `[sim:fail-tests]`, `[sim:secret]`, `[sim:slow]`. For `DATA_REQUEST` tasks, include a ```` ```sql ```` block and `[source:<name>]`.

## Testing

```bash
pnpm --filter @takt/shared test   # 21 tests: workflow gates and remote URL parser
pnpm --filter @takt/api test      # 88 tests: path policy, redaction, SQL guard, data review,
                                  # internal MCP tools per role, AES-GCM encryption, fencing &
                                  # SKIP LOCKED queue, MR/PR idempotency, quota windows, probes,
                                  # pluggable triage/orchestrator, CLI adapters, GitHub connector
node tools/e2e/run.mjs            # 9 release E2E scenarios against the live stack (simulator)
node tools/e2e/run.mjs r1         # opt-in live test with real Claude Code + Codex (uses quota)
```

E2E reports are written to `data/e2e/<timestamp>.md` and `.json`.

## Data and runtime state

- PostgreSQL is the canonical store for tasks, columns, revisions, runs, leases, fencing tokens, checkpoints, artifact metadata, merge requests, audit logs, and the event outbox.
- Realtime delivery flows from the `Event` table (monotonic sequence) through a transactional `pg_notify` trigger to Socket.IO rooms scoped by project access. Reconnecting clients replay from their last seen sequence cursor; gaps larger than 500 events trigger a snapshot resync.
- Artifacts and logs live in `data/artifacts/` (immutable per version with checksums). Task git worktrees live in `data/worktrees/`. Per-run session workspaces live in `data/sessions/<runId>/`, and materialized credentials are deleted as soon as a run finishes.

## Security overview

- Credentials are encrypted with AES-256-GCM. Only credential references leave the store, and secret values are redacted from logs, prompts, events, and artifacts.
- Local workspace paths are canonicalized with `realpath` against `TAKT_ALLOWED_ROOTS` and server-side denylists. Agents run in isolated worktrees with scrubbed environment variables, per-session config homes, and CLI tool allowlists.
- HTML design prototypes are served from a separate origin (`:4320`) inside a sandboxed iframe (`sandbox="allow-scripts"`) with a strict CSP (`connect-src 'none'`).
- Read-only data sources enforce a single `SELECT`/`WITH` statement (PostgreSQL extended protocol rejects stacked statements), `READ ONLY` transactions, denylisting of side-effect functions (`pg_terminate_backend`, `dblink`, `lo_*`, `sleep`, `load_file`, etc.), row limits, connection/query timeouts, PII column redaction, and per-run audit logging. Data source credentials must be global or belong to the same project; use a read-only database user. Data request reviewers receive platform-collected evidence (queries executed and exported rows) and may re-run read-only queries via `query_data_source`.

For current limitations (including process-level isolation vs. containers/VMs and reverse-proxy TLS deployment), see [`docs/DECISIONS.md`](docs/DECISIONS.md).
