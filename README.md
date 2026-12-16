# Takt

Ruang kendali self-hosted untuk orkestrasi AI engineering berbasis Kanban. Orkestrasi alur dijalankan oleh mesin
deterministik bawaan **Takt**; **Claude Code**, **Codex**, **Antigravity**, **OpenCode**, dan **Grok Build** menjadi
worker coding (dan juga dapat dipakai untuk triage), sedangkan **Hermes CLI** tersedia sebagai integrasi triage opsional.
Catatan keputusan teknis ada di [`docs/DECISIONS.md`](docs/DECISIONS.md).

## Isi

| Bagian | Lokasi | Teknologi |
|---|---|---|
| API + realtime + preview origin | `apps/api` (`dist/main.js`) | NestJS 11, Prisma 6, PostgreSQL 16, Socket.IO |
| Worker (scheduler, lease, runner, adapter) | `apps/api` (`dist/worker.js`) | proses terpisah, antrian Postgres `SKIP LOCKED` |
| Dashboard | `apps/web` | Next.js 16, React 19, Tailwind 4, dnd-kit (Virtual Office: CSS, Network: SVG) |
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
cp apps/api/.env.example apps/api/.env      # isi password DB yang sama di DATABASE_URL, lalu HW_JWT_SECRET, HW_MASTER_KEY, HW_GITLAB_WEBHOOK_SECRET, HW_GITHUB_WEBHOOK_SECRET (openssl rand -hex 32)

# 3. build
pnpm install
pnpm --filter @takt/shared build
pnpm --filter @takt/api build
pnpm --filter @takt/web build

# 4. migrasi + seed (idempotent; akun dan password acak ditulis ke data/ADMIN_CREDENTIALS.txt, mode 0600)
cd apps/api && npx prisma migrate deploy && node dist/seed.js && cd ../..

# 5. jalankan semua proses
pm2 start ecosystem.config.js
# setelah mengubah apps/api/.env, muat ulang env-nya (pm2 restart biasa memakai env lama):
#   pm2 restart ecosystem.config.js --update-env
```

| Proses pm2 | Port | Fungsi |
|---|---|---|
| `takt-web` | 4300 | dashboard (proxy `/api/*` ke API) |
| `takt-api` | 4310 | REST `/api`, WebSocket `/socket.io`, webhook GitLab/GitHub |
| (di dalam `takt-api`) | 4320 | origin terpisah untuk preview prototype HTML (iframe sandbox, token bertanda tangan) |
| `takt-worker` | – | scheduler + eksekusi sesi agent |

`tools/mock-gitlab` (port 4330) adalah pengganti GitLab untuk uji dan E2E. Ia tidak lagi berjalan di pm2; jalankan manual bila perlu E2E.

Health: `curl http://127.0.0.1:4310/api/health` → `{"ok":true,"db":"up","workersOnline":1}`.

## Menambah project dan repository

1. **Projects → Project baru** (admin): key, nama, deskripsi.
2. Di project, **Tambah repository / folder**:
   - **Git lokal di worker**: folder git yang sudah ada di server. Agent bekerja di worktree terpisah; folder utama tidak disentuh. GitLab/GitHub dideteksi dari remote `origin`.
   - **Remote Git**: URL https/ssh. Di-clone ke `data/repos/<id>-<nama>` saat run pertama. GitLab/GitHub dideteksi dari URL.
   - **Folder lokal non-git**: tanpa branch dan tanpa MR/PR; perubahan agent butuh izin per task dan dibuatkan snapshot.
3. Folder lokal harus berada di `TAKT_ALLOWED_ROOTS` (atau `HW_ALLOWED_ROOTS` di `apps/api/.env`, dipisah koma). Setelah diubah: `pm2 restart ecosystem.config.js --only takt-api,takt-worker --update-env` (restart biasa memakai env lama). Server selalu menolak folder tersembunyi (`.ssh`, `.claude`, …), data password manager (`bwdata*`, `bitwarden*`), folder home (yang langsung berisi `.ssh` dan sejenisnya), root itu sendiri, dan folder Takt; tambahan lewat `TAKT_DENIED_PATHS` / `HW_DENIED_PATHS`. Penjelajah folder hanya untuk admin dan owner project.
4. Token: menu **Credentials**, jenis `github_token` (fine-grained PAT: Contents dan Pull requests read/write) atau `gitlab_token` (scope `api` + `write_repository`). Pilih di repository. Token dipakai untuk clone/fetch/push lewat `GIT_ASKPASS` (tidak pernah masuk ke URL) dan untuk membuat PR/MR.

Setelah review disetujui: repository terhubung GitHub → push branch + pull request; GitLab → push branch + merge request.
Tanpa koneksi (atau tanpa token) → tidak ada push; branch tetap di server dan anggota project mendapat notifikasi untuk merge manual.

Webhook (opsional, untuk status merge dan CI):
- GitLab: `POST /api/webhooks/gitlab`, header `X-Gitlab-Token` = `HW_GITLAB_WEBHOOK_SECRET`; event Merge request + Pipeline.
- GitHub: `POST /api/webhooks/github`, content type `application/json`, secret = `HW_GITHUB_WEBHOOK_SECRET`; event Pull requests + Workflow runs. Run yang gagal untuk head yang di-review membuat task revisi.

## Context project

Tab **Context** di project berisi dokumen (PROJECT.md, ARCHITECTURE.md, …) yang disisipkan ke prompt setiap sesi agent,
masing-masing dipotong di 6.000 karakter. **Isi dengan AI** membuat task Question read-only yang membaca semua repository
project dan mengusulkan isi dokumen (ringkasan + penunjuk `<repo>/<path>`). Usulan tidak langsung tersimpan: di tab
Context tiap usulan tampil sebagai diff terhadap isi sekarang, bisa diedit, lalu diterapkan (versi baru dokumen) atau
ditolak. Usulan untuk dokumen yang sudah diubah sejak usulan dibuat perlu konfirmasi sebelum menimpa. Task ini berjalan
walau `autoStart` project mati, dan memakai routing peran researcher.

## Model agent

Di **Agents & Models**, **Model tersedia** menampilkan model yang ditawarkan CLI tiap runtime untuk login di server ini
(`codex debug models`, `agy models`, `opencode models`, `grok models`; untuk Claude Code, yang tidak punya perintah daftar
model, dipakai katalog bawaan). Model hanya disimpan kalau satu panggilan kecil ke model itu berhasil; yang gagal ditolak
dengan alasannya dan tidak tercatat. Verifikasi ulang yang gagal (misalnya quota habis) tidak menghapus model; **Hapus**
menghapusnya, kecuali model masih dipakai di routing role, dipin task yang masih terbuka, atau sedang menjalankan run.
Agent Antigravity (Gemini) dan Antigravity (Claude) hanya menerima model keluarganya sendiri karena quota pool-nya terpisah.

## Install & update CLI agent

Panel **CLI agent: install & update** di Agents & Models menampilkan versi terpasang dan versi terbaru tiap CLI
(Claude Code, Codex, Antigravity, Grok Build, OpenCode). Versi terbaru dicek otomatis tiap 6 jam, atau lewat
**Cek versi terbaru**. Admin bisa **Install** CLI yang belum ada dengan installer resmi (`claude.ai/install.sh`,
`chatgpt.com/codex/install.sh`, `antigravity.google/cli/install.sh`, `x.ai/cli/install.sh`, npm `@opencode/cli`),
**Update** ke versi terbaru dengan updater bawaan CLI, atau memilih **Versi lain…** untuk rollback (semua kecuali
Antigravity). Selama proses, agent di runtime itu tidak menerima run baru; update ditolak kalau masih ada run aktif.
Versi tujuan di luar major yang sudah divalidasi dengan adapter harus dikonfirmasi. Setelah selesai, runtime dideteksi
ulang dan hasilnya tercatat di audit log (`agent.cli.*`).

## Akun seed

Lihat `data/ADMIN_CREDENTIALS.txt` (`admin@takt.local` untuk instalasi baru; instalasi lama tetap mempertahankan `admin@hermes.local`). Project `DEMO` memakai agent
**simulator** (berlabel *simulated* di semua tampilan) supaya seluruh alur bisa dicoba tanpa memakai quota provider.
Repository demo: `demo-shop` (remote git ke bare repo lokal + mock GitLab) dan `demo-notes` (folder lokal non-git).
Data source demo: `sales` (Postgres read-only, kolom `customer_email` diredaksi).

## Uji

```bash
pnpm --filter @takt/shared test   # 21 uji workflow/gate, parser URL remote
pnpm --filter @takt/api test      # uji path policy, redaksi, SQL guard, review data request, tool MCP per role, enkripsi, fencing/SKIP LOCKED, idempotensi MR/PR, quota, probe, triage/orchestrator, adapter, connector GitHub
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
Data source: hanya satu statement SELECT/WITH (PostgreSQL lewat extended protocol, jadi server menolak statement kedua), transaksi `READ ONLY`, fungsi berefek samping (`pg_terminate_backend`, `dblink`, `lo_*`, `sleep`, `load_file`, …) ditolak, row limit, timeout koneksi dan query, redaksi PII, audit per run. Credential data source hanya boleh global atau milik project itu. Pakai user database yang memang read-only. Reviewer data request menerima bukti dari platform (query yang dijalankan analis dan isi export) dan boleh menjalankan ulang query read-only.
Detail dan batasan: [`docs/DECISIONS.md`](docs/DECISIONS.md).
