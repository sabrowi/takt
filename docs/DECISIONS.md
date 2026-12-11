# Keputusan teknis, hasil spike, dan penyimpangan dari PRD

Dokumen ini menjawab "Keputusan yang masih terbuka" di PRD §13. Setiap keputusan diambil dengan opsi yang saya
rekomendasikan, sesuai instruksi. Semua bisa diubah, dan dampak tiap perubahan dicatat di bawah.

## 1. Hasil spike integrasi (11 Des 2026, di server ini)

| Komponen | Versi terpasang | Hasil |
|---|---|---|
| Hermes Agent | v0.16.0 (2026.6.5) | `hermes -z "<prompt>"` bisa dipakai sebagai layanan keputusan non-interaktif (±10 detik per triage). Tidak ada API lifecycle task/board yang bisa jadi canonical store. |
| Claude Code | 2.1.341 | `-p --output-format stream-json`: event tool_use, `rate_limit_event` (utilisasi five_hour/seven_day + reset), `total_cost_usd`, `--resume`, `--plugin-dir` untuk skill, `--mcp-config` + `--allowedTools`. Adapter tervalidasi. |
| Codex CLI | 0.173.0 | `exec --json`, `-s read-only/workspace-write`, resume, skill native, MCP via config. Quota dibaca lewat app-server (`account/rateLimits`). Adapter tervalidasi. |
| Grok / OpenCode / Antigravity | terdeteksi atau tidak terpasang | **Belum divalidasi**, jadi agent dinonaktifkan dan task tidak akan di-assign (PRD: adapter wajib lulus validasi). |
| PostgreSQL | 16.15 (Docker) | canonical store + antrian + outbox event + `LISTEN/NOTIFY`. |

## 2. Keputusan arsitektur

| # | Keputusan | Alasan | Dampak / cara mengubah |
|---|---|---|---|
| D1 | **Database backend adalah canonical store.** Hermes dipakai sebagai *decision service* (triage tipe/prioritas/kompleksitas/UI, keputusan routing), bukan pemilik state. Fallback heuristik deterministik bila Hermes gagal/timeout. | Hermes tidak menyediakan lifecycle board yang bisa dikunci/di-fence. Gate harus deterministik di server. | `apps/api/src/hermes/*`. Peran Hermes bisa diperluas tanpa memindahkan state. |
| D2 | **Antrian di Postgres** (`FOR UPDATE SKIP LOCKED`, lease + TTL + heartbeat, fencing token dari sequence, idempotency key) **sebagai pengganti Redis/BullMQ.** | Satu sistem lebih sedikit untuk dijaga. Lease dan fencing berada di transaksi yang sama dengan state task. | Uji: `apps/api/src/test/queue.test.ts`, E2E s5/s7. |
| D3 | **Artifact di filesystem lokal** (`data/artifacts`, immutable per versi, checksum) **sebagai pengganti MinIO/S3.** | Single host. Antarmuka `ArtifactsService` cukup diganti untuk object storage. | Retensi diatur di Settings → Retensi (GC worker). |
| D4 | **Worker sebagai proses terpisah** (`hw-worker`) di host yang sama. | Crash worker tidak menjatuhkan API. Lease yang kedaluwarsa di-reclaim. | Worker tambahan cukup menjalankan `dist/worker.js` dengan `DATABASE_URL` yang sama. |
| D5 | **Isolasi tingkat proses, bukan container/VM.** Tiap task di git worktree sendiri, env disaring (tanpa secret host), allowlist/denylist tool CLI (Claude `--allowedTools/--disallowedTools`, Codex `-s read-only/workspace-write`), batas cgroup via `systemd-run` bila tersedia, timeout per run. | Docker-in-docker atau microVM untuk setiap sesi agent belum disiapkan di host ini. | **Batasan jujur:** agent yang berhasil lolos dari sandbox CLI tetap berjalan sebagai user yang sama. Untuk produksi multi-tenant, jalankan worker di container/VM terpisah dengan user non-root. |
| D6 | **GitLab: mock server** (`tools/mock-gitlab`) untuk demo/E2E. Client REST v4 nyata sudah ada (create/find MR, webhook MR dan pipeline dengan secret, idempotensi). | GitLab CE terlalu berat untuk host ini (RAM). | Untuk GitLab nyata: isi `gitlab.baseUrl`, `gitlab.projectPath`, credential `gitlab_token` di repository, lalu arahkan webhook ke `/api/webhooks/gitlab` dengan secret `HW_GITLAB_WEBHOOK_SECRET`. |
| D7 | **Agent simulator** (deterministik, berlabel *simulated*) untuk project DEMO dan E2E. | Uji rilis tidak boleh menghabiskan quota langganan. Simulator hanya melaporkan aksi yang benar-benar ia lakukan (file, test, commit nyata di worktree). | Tidak bisa dipakai untuk pekerjaan nyata. Matikan dengan `HW_ENABLE_SIMULATOR=false`. |
| D8 | **Auth lokal** (email + password bcrypt, JWT di cookie httpOnly SameSite=Strict, throttle 5 gagal/15 menit). RBAC: admin global + owner/member/viewer per project. | PRD tidak menetapkan SSO. | SSO/OIDC belum ada. |
| D9 | **Notifikasi in-app** (lonceng + inbox Need Response). | Email/Slack butuh kredensial eksternal. | Belum ada kanal email/Slack/webhook keluar. |
| D10 | **Komponen UI ditulis sendiri** dengan gaya shadcn (Tailwind 4), tema gelap default dengan toggle terang, bahasa Indonesia. | CLI shadcn butuh scaffolding interaktif. Komponen sedikit dan mudah dirawat. | `apps/web/components/ui.tsx`. |
| D11 | **Quota:** Claude dari `rate_limit_event` stream-json + observasi reaktif saat error limit. Codex dari app-server. Status *Unknown* ditampilkan apa adanya (policy strict/lenient per pool). Paid overage nonaktif secara default dan harus disetujui admin (tercatat di audit). | Hanya telemetry resmi, tanpa scraping (PRD §9). | Pool Claude tampil *Usage Unknown* sampai ada run Claude yang melaporkan `rate_limit_event`. |
| D12 | **MCP bawaan `hermes-workspace`** (stdio) untuk agent: `get_task_context`, `request_human_input`, `publish_artifact`, `save_checkpoint`, `report_completion`, dan `query_data_source`/`export_data` khusus Data Analyst. Token sesi berlaku per run dengan grant tool. | Satu jalur yang sama untuk Claude dan Codex. | `apps/api/src/mcp/hw-mcp.ts`, `apps/api/src/mcp/internal.controller.ts`. |

| D13 | **Codex: tool MCP yang di-grant disetujui otomatis** (`default_tools_approval_mode = "approve"` + `enabled_tools` = allowlist grant) di `config.toml` per sesi. | `codex exec` berjalan non-interaktif (approval policy *never*), sehingga tanpa ini setiap panggilan MCP ditolak. Persetujuan manusia sudah terjadi di registry: versi MCP di-approve, grant per scope/role/agent, dan allowlist tool. | Tool di luar allowlist tidak dimuat sama sekali. Emergency revoke tetap menghentikan run yang memakainya. |
| D14 | **Pin agent tanpa fallback bersifat mengikat** juga ketika model tidak ikut dipin. | Toggle "izinkan fallback" di form task berlaku untuk agent dan model. | Task menunggu dengan alasan tertulis (mis. runtime belum didukung atau quota) dan tidak dialihkan diam-diam. |
| D15 | **Persentase quota hanya berlaku di window-nya.** Setelah `resetAt` lewat, angka lama diabaikan sampai ada observasi baru (pool *lenient* boleh jalan, *strict* menunggu). | Angka 99% dari window 5 jam yang sudah reset sempat menahan task Claude berjam-jam. | `apps/api/src/quota/quota.service.ts`, uji `src/test/quota.test.ts`. |

## 3. Penyimpangan dan batasan yang diketahui

- **Visual regression otomatis** (P1) belum ada. Desain memakai prototype HTML + screenshot Playwright (desktop/mobile) + approval manual, sesuai minimum MVP.
- **Cross-repo DAG:** dependency antar task (blocking) dan task multi-repo sudah didukung. Orkestrasi MR terkoordinasi lintas repo (merge berurutan otomatis) belum ada; MR dibuat per repo.
- **Worker macOS / terdistribusi** (P2) tidak diuji. Desain lease/fencing sudah mendukung banyak worker.
- **Data connector:** PostgreSQL, MySQL, dan folder lokal. Connector lain ditunda sesuai PRD.
- **Replay sesi, analitik biaya lanjutan, estimasi quota prediktif** (P2) belum ada. Biaya per run dan usage harian dicatat. Untuk akun langganan, biaya adalah estimasi CLI.
- **Virtual Office** adalah 2D (Phaser) dan murni memvisualkan data live. 3D (P3) tidak dibuat.
- **Deploy:** dashboard/API/preview listen di `0.0.0.0` tanpa TLS. Untuk akses dari luar, pasang reverse proxy HTTPS (cookie otomatis `Secure` bila `X-Forwarded-Proto: https` atau `HW_COOKIE_SECURE=true`) dan batasi port 4310/4320 dengan firewall. Preview origin harus tetap berbeda dari origin dashboard.

## 4. Bukti uji

- `packages/shared`: 16 uji gate/workflow.
- `apps/api`: 20 uji, yaitu path policy (traversal, symlink escape), redaksi secret, SQL guard (termasuk `SELECT … INTO`), AES-GCM tamper, keunikan fencing token, klaim job `SKIP LOCKED`, idempotency key, reconcile MR saat timeout/409, dan status quota per window.
- `tools/e2e/run.mjs`: 9 skenario rilis (PRD §13 + AC tambahan), **88/88 lulus** di `data/e2e/2026-12-11T01-19-29-164Z.md`.
- Runtime nyata `r1` (Claude Code + Codex, skill dan MCP yang sama): **12/12 lulus** di `data/e2e/2026-12-11T01-18-15-423Z.md`.
