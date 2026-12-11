# Hermes Workspace

Ruang kendali self-hosted untuk orkestrasi AI engineering berbasis Kanban. **Hermes** menjadi orchestrator
(triage dan keputusan), sedangkan **Claude Code** dan **Codex** menjadi worker coding. Implementasi ini mengikuti
`Hermes_Workspace_PRD.md` v1.0. Penyimpangan dari PRD dan alasannya ada di [`docs/DECISIONS.md`](docs/DECISIONS.md).

## Isi

| Bagian | Lokasi | Teknologi |
|---|---|---|
| API + realtime + preview origin | `apps/api` (`dist/main.js`) | NestJS 11, Prisma 6, PostgreSQL 16, Socket.IO |
| Worker (scheduler, lease, runner, adapter) | `apps/api` (`dist/worker.js`) | proses terpisah, antrian Postgres `SKIP LOCKED` |
| Dashboard | `apps/web` | Next.js 16, React 19, Tailwind 4, dnd-kit, React Flow, Phaser 4 |
| Kontrak bersama (workflow, gate, enum, event) | `packages/shared` | TypeScript, dipakai server dan client |
| Mock GitLab (MR + pipeline + webhook) | `tools/mock-gitlab` | node:http tanpa dependency |
| Uji E2E rilis (PRD §13) | `tools/e2e/run.mjs` | menjalankan stack yang hidup |
| Infra | `infra/docker-compose.yml`, `ecosystem.config.js` | Postgres di Docker, proses di pm2 |

## Menjalankan

Prasyarat: Node 22, pnpm 11, Docker, git. CLI `hermes`, `claude`, dan `codex` opsional (agent tanpa CLI terdeteksi sebagai *not installed*).

```bash
# 1. database (password wajib, disimpan di infra/.env yang tidak di-commit)
echo "HW_DB_PASSWORD=$(openssl rand -hex 24)" > infra/.env
docker compose --env-file infra/.env -f infra/docker-compose.yml up -d

# 2. konfigurasi
cp apps/api/.env.example apps/api/.env      # isi password DB yang sama di DATABASE_URL, lalu HW_JWT_SECRET, HW_MASTER_KEY, HW_GITLAB_WEBHOOK_SECRET (openssl rand -hex 32)

# 3. build
pnpm install
pnpm --filter @hw/shared build
pnpm --filter @hw/api build
pnpm --filter @hw/web build

# 4. migrasi + seed (idempotent; akun dan password acak ditulis ke data/ADMIN_CREDENTIALS.txt, mode 0600)
cd apps/api && npx prisma migrate deploy && node dist/seed.js && cd ../..

# 5. jalankan semua proses
pm2 start ecosystem.config.js
# setelah mengubah apps/api/.env, muat ulang env-nya (pm2 restart biasa memakai env lama):
#   pm2 restart ecosystem.config.js --update-env
```

| Proses pm2 | Port | Fungsi |
|---|---|---|
| `hw-web` | 4300 | dashboard (proxy `/api/*` ke API) |
| `hw-api` | 4310 | REST `/api`, WebSocket `/socket.io`, webhook GitLab |
| (di dalam `hw-api`) | 4320 | origin terpisah untuk preview prototype HTML (iframe sandbox, token bertanda tangan) |
| `hw-worker` | – | scheduler + eksekusi sesi agent |
| `hw-mock-gitlab` | 4330 (127.0.0.1) | pengganti GitLab untuk demo/E2E |

Health: `curl http://127.0.0.1:4310/api/health` → `{"ok":true,"db":"up","workersOnline":1}`.

## Akun seed

Lihat `data/ADMIN_CREDENTIALS.txt`: `admin@`, `owner@`, `member@`, `viewer@hermes.local`. Project `DEMO` memakai agent
**simulator** (berlabel *simulated* di semua tampilan) supaya seluruh alur bisa dicoba tanpa memakai quota provider.
Repository demo: `demo-shop` (remote git ke bare repo lokal + mock GitLab) dan `demo-notes` (folder lokal non-git).
Data source demo: `sales` (Postgres read-only, kolom `customer_email` diredaksi).

## Uji

```bash
pnpm --filter @hw/shared test     # 16 uji workflow/gate
pnpm --filter @hw/api test        # 20 uji: path policy, redaksi, SQL guard, enkripsi, fencing/SKIP LOCKED, idempotensi MR, quota
node tools/e2e/run.mjs            # 9 skenario rilis (PRD §13 + AC) terhadap stack yang hidup (simulator)
node tools/e2e/run.mjs r1         # opt-in: Claude Code + Codex nyata memakai skill + MCP yang sama (memakai quota)
```

Laporan E2E tersimpan di `data/e2e/<timestamp>.md` dan `.json` (bukti: key task, id run, aksi audit).

Directive simulator di deskripsi task: `[sim:question]`, `[sim:plan-question]`, `[sim:quota]`,
`[sim:reject-once]`, `[sim:reject-twice]`, `[sim:fail-tests]`, `[sim:secret]`, `[sim:slow]`. Untuk DATA_REQUEST: blok ```` ```sql ```` + `[source:nama]`.

## Struktur data dan state

- Database adalah *canonical store*: task, kolom, revisi, run, lease, checkpoint, artifact metadata, MR, audit, event outbox.
- Event realtime: tabel `Event` (sequence monoton) → `pg_notify` → Socket.IO. Client reconnect dengan cursor; celah > 500 event → resync snapshot.
- Artifact dan log: `data/artifacts/` (immutable per versi, checksum). Worktree: `data/worktrees/`. Sesi agent: `data/sessions/<runId>/` (credential yang dimaterialisasi dihapus setelah run).

## Keamanan (ringkas)

Credential terenkripsi AES-256-GCM, hanya referensi yang keluar dari store, nilai di-redact dari log/prompt/artifact.
Path lokal divalidasi dengan realpath terhadap allowed roots. Agent berjalan di worktree terpisah dengan env yang disaring
dan allowlist tool CLI. Preview HTML dilayani dari origin lain dalam iframe `sandbox="allow-scripts"` dengan CSP ketat.
Data source: hanya satu statement SELECT/WITH, transaksi `READ ONLY`, role database read-only, row limit, timeout, redaksi PII, audit.
Detail dan batasan: [`docs/DECISIONS.md`](docs/DECISIONS.md).
