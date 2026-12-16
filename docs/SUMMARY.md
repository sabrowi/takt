# Ringkasan hasil — Hermes Workspace (untuk review)

Tanggal: 11 Desember 2026 · Lokasi kode: `/root/hermes-workspace` · Belum di-commit (git init di branch `main`).

## Cara membuka

- Dashboard: `http://<ip-server>:4300`, login dengan akun di `data/ADMIN_CREDENTIALS.txt` (admin/owner/member/viewer).
- Semua proses jalan di pm2: `hw-api`, `hw-worker`, `hw-web` (mock GitLab hanya untuk uji/E2E, tidak di pm2). Postgres di Docker (`hw-postgres`, 127.0.0.1:5442).

## Yang dibangun (sesuai PRD)

| Area PRD | Status | Catatan |
|---|---|---|
| Kanban 6 kolom + gate deterministik (§4) | ✅ | Drag divalidasi server. Need Response hanya diisi sistem. Jalur per tipe task (10 tipe) ada di halaman Workflows. |
| Triage Hermes (§3) | ✅ | `hermes -z` memberi tipe/prioritas/kompleksitas/UI + alasan. Fallback heuristik bila gagal. |
| Plan → approval → design → approval → implement → review → Done → MR | ✅ | Revisi maksimal 3 (bisa diatur), lalu eskalasi ke manusia. |
| Project, repo remote/lokal/folder non-git, worktree per task (§5) | ✅ | Allowed roots + realpath. Folder non-git butuh izin tulis eksplisit + snapshot. |
| Dependency/DAG lintas task (§5) | ✅ | Child tertahan sampai dependency Done. Orkestrasi merge lintas repo belum ada (lihat DECISIONS). |
| Role + fallback routing, adapter Claude Code, Codex, Antigravity, OpenCode, Grok (§6) | ✅ | Antigravity dan OpenCode tervalidasi dengan run nyata. Grok belum bisa run penuh (saldo Grok Build habis), jadi agent-nya nonaktif. Routing global belum diubah: agent baru dipakai lewat pin task atau routing per project. |
| Scheduler lease + fencing + checkpoint + handover (§6) | ✅ | Postgres SKIP LOCKED. Worker crash → lease kedaluwarsa → run `lost` → dijalankan ulang. |
| Skills & MCP registry (§6) | ✅ | Import (path/git/zip), scan, approval, versi/rollback, grant per scope/role/agent, tool allowlist, emergency revoke. |
| Human-in-the-loop (§7) | ✅ | Klarifikasi (opsi + rekomendasi), approval plan/desain/izin/eskalasi, kembali ke tahap asal. |
| Prototype desain di origin terisolasi (§7) | ✅ | Port 4320, token bertanda tangan, CSP `connect-src 'none'`, iframe sandbox, screenshot desktop/mobile. |
| Completion report + test nyata (§8) | ✅ | Test dijalankan runner dengan exit code asli. Tanpa command = *not run*, tidak pernah ditampilkan *passed*. |
| GitLab MR / GitHub PR + webhook (§8) | ✅ (GitLab: mock; GitHub: server tiruan di uji) | Idempotent (reconcile berdasarkan branch), webhook dengan secret/HMAC + dedupe, CI gagal → task revisi. Repository tanpa koneksi: branch tetap di server, notifikasi merge manual. |
| Quota pool & bucket (§9) | ✅ | Pool bersama memblokir semua agent di pool. Unknown ditampilkan apa adanya. Paid overage harus disetujui. |
| Dashboard (§10) | ✅ | Overview, Need Response, Semua task, Projects (Kanban/Repo/Context/Settings), Mission Control, Virtual Office (ruangan CSS), Agent Network (peta SVG), Workers, Agents & Models, Usage & Quota, Shared Skills, MCP Servers, Data Sources, Workflows, Credentials, Audit, Settings. Tema gelap/terang, mobile. |
| Realtime snapshot + delta + reconnect (§10) | ✅ | Cursor sequence, tanpa duplikat, resync bila celah > 500. |
| RBAC & keamanan (§11) | ✅ | admin + owner/member/viewer, credential terenkripsi, redaksi, audit append-only, throttle login. |
| Data request read-only (§3, §11) | ✅ | Postgres/MySQL/folder, hanya SELECT, transaksi READ ONLY, redaksi PII, export CSV/JSON/XLSX. |

## Hasil uji

- Unit test: `apps/api` 20/20 lulus, `packages/shared` 16/16 lulus.
- **E2E penuh dengan simulator (PRD §13 + AC-01…AC-09): 88/88 lulus** dalam satu putaran bersih setelah semua perbaikan. Laporan: `data/e2e/2026-12-11T05-11-13-409Z.md`.
  - s1 Feature: plan, approval desain, coding, review ditolak, revisi, satu MR.
  - s2 Question tanpa perubahan kode. s3 Data export read-only (PII diredaksi, query tulis ditolak).
  - s4 Quota habis saat running: checkpoint, lalu fallback. s5 Dua task paralel di repo yang sama.
  - s6 Skill + MCP: grant, deny, emergency revoke. s7 Worker di-kill: lease diambil alih, webhook duplikat, MR tidak ganda.
  - s8 Realtime + reconnect tanpa duplikat. s9 Gate, pertanyaan kembali ke tahap asal, eskalasi, test gagal, secret, isolasi project.
- **Runtime nyata (r1): 12/12 lulus.** Claude Code (haiku, sekitar $0,002) dan Codex sama-sama memakai skill dan tool MCP yang sama, tanpa mengubah file. Laporan: `data/e2e/2026-12-11T01-18-15-423Z.md`.
- Triage Hermes (`hermes -z`) berjalan di setiap task yang dibuat selama pengujian.

## Bug yang ditemukan oleh uji dan sudah diperbaiki

- Webhook pipeline mencocokkan MR hanya dengan `iid`. Akibatnya MR dari task/project lain bisa tertukar (TASK-17/18 di DEMO adalah jejaknya). Sekarang dicocokkan dengan project path + iid + source branch.
- SQL guard meloloskan `SELECT … INTO tabel_baru`. Lapisan transaksi READ ONLY tetap akan menolaknya, tetapi sekarang guard ikut menolak.
- Approve eskalasi (batas revisi) tidak membuka revisi baru, jadi task macet di Review. TASK-24 dibatalkan karena ini.
- Task yang dipin ke agent dengan fallback dimatikan tetap dialihkan ke agent lain bila model tidak ikut dipin.
- Codex: tool MCP diblokir karena mode exec tidak bisa meminta approval.
- Quota: persentase dari window yang sudah lewat `resetAt` masih dipakai, sehingga task Claude tertahan "99%" padahal window 5 jam sudah reset.
- Task yang dibatalkan saat job-nya sedang berjalan meninggalkan job berstatus `leased` selamanya. 5 job seperti itu sudah dirapikan.
- Dedupe task revisi CI hanya memeriksa link CI pertama, jadi sha baru bisa terduplikasi kalau sudah ada beberapa child CI.
- `.gitignore` dengan pola `data/` ikut mengabaikan halaman Data Sources (`apps/web/app/(app)/data/`). Sekarang dikunci ke `/data/*`.
- Password Postgres yang dipakai sama dengan default yang tertulis di `infra/docker-compose.yml`. Password sudah dirotasi; compose sekarang mewajibkan `HW_DB_PASSWORD` dari `infra/.env` (tidak di-commit), dan password lama sudah dicek ditolak.
- Handshake realtime: `subscribe` bisa tiba sebelum auth socket selesai, sehingga Mission Control/Virtual Office macet di "memuat". Sekarang server menunggu auth dan client mencoba ulang.

## Perlu keputusan Anda

1. **Akses dari luar:** saat ini HTTP biasa di port 4300/4310/4320 (0.0.0.0). Sebaiknya pasang reverse proxy HTTPS dan tutup 4310/4320 dari internet.
2. **GitLab/GitHub nyata:** koneksi terdeteksi dari URL remote; pasang token di Credentials dan pilih di repository. Webhook opsional ke `/api/webhooks/gitlab` atau `/api/webhooks/github`.
3. **Isolasi:** saat ini tingkat proses (worktree, env bersih, allowlist CLI, cgroup). Untuk pekerjaan berisiko, jalankan worker di container/VM terpisah.
4. **Commit:** kode belum di-commit. `.gitignore` sudah dicek: `.env`, `infra/.env`, dan `data/` tidak ikut, dan tidak ada secret di file yang akan di-commit. Bila setuju, saya buat commit awal.
5. **Auto-start setelah reboot:** `pm2 save` belum dijalankan karena ikut menyimpan proses pm2 Anda yang lain.

Detail keputusan teknis: `docs/DECISIONS.md`. Cara menjalankan: `README.md`.
