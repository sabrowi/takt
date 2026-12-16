import * as fs from 'fs';
import * as path from 'path';
import type { AdapterCapabilities } from '@takt/shared';
import { slugify } from '../../common/git';
import { heuristicTriage } from '../../workflow/triage';
import { AdapterResult, AdapterStartOptions, AgentAdapter, AgentEvent, MaterializedMcp, MaterializedSkill, RunningSession } from './types';

/**
 * Deterministic in-process agent used for demos and end-to-end tests without spending quota.
 * Every run is labelled `simulated` in the UI. It performs *real* file operations in its workspace
 * and only emits events for actions it actually performed. Behaviour is steered by directives in the
 * task description: [sim:question] [sim:plan-question] [sim:quota] [sim:reject-once] [sim:reject-twice] [sim:fail-tests] [sim:secret] [sim:slow]
 */
export class SimulatorAdapter implements AgentAdapter {
  readonly runtime = 'simulator';
  constructor(private agentId: string) {}

  async getStatus() {
    return { installed: true, version: '1.0.0', healthy: true };
  }

  async discoverCapabilities(): Promise<AdapterCapabilities> {
    return {
      runtime: this.runtime,
      version: '1.0.0',
      installed: true,
      validated: true,
      nativeStructuredEvents: true,
      nonInteractive: true,
      resume: 'checkpoint',
      toolApproval: 'allowlist',
      skillFormat: 'prompt_injection',
      mcpTransports: [],
      quotaVisibility: 'reactive',
      structuredOutput: true,
      roles: ['orchestrator', 'planner', 'designer', 'developer', 'reviewer', 'researcher', 'data_analyst'],
      notes: ['Simulator deterministik untuk demo/E2E. Resume dari checkpoint (bukan native).', 'Skill di-inject lewat prompt (degraded).'],
    };
  }

  async sendMessage() {
    return { supported: false as const, reason: 'Simulator tidak mendukung pesan saat berjalan.' };
  }

  prepareSkills(_sessionDir: string, skills: MaterializedSkill[]) {
    if (!skills.length) return { mode: 'none' as const, promptAddendum: '' };
    return { mode: 'prompt_injection' as const, promptAddendum: skills.map((s) => `## Skill ${s.slug}\n${s.body}`).join('\n\n') };
  }

  prepareMcp(_sessionDir: string, servers: MaterializedMcp[]) {
    return { supported: false, detail: servers.length ? 'Simulator memakai hooks internal, bukan transport MCP.' : 'tidak ada MCP' };
  }

  resume(opts: AdapterStartOptions & { resumeSessionRef: string }, onEvent: (e: AgentEvent) => void): RunningSession {
    return this.start(opts, onEvent);
  }

  start(opts: AdapterStartOptions, onEvent: (e: AgentEvent) => void): RunningSession {
    let stopped: string | null = null;
    const desc = opts.hooks?.taskDescription ?? '';
    const has = (d: string) => desc.includes(`[sim:${d}]`);
    const stepMs = has('slow') ? 3000 : 350;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const base: AdapterResult = { exitCode: 0, sessionRef: `sim-${opts.runId}`, structuredOutput: null, finalText: '', usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, costUsd: 0, costKind: 'unknown', errorClass: null, error: null, retryAt: null, quota: [], degraded: opts.skills.length ? ['skills:prompt_injection'] : [] };
    const ctx = (opts as AdapterStartOptions & { structuredContext?: Record<string, any> }).structuredContext ?? {};

    const work = async (): Promise<AdapterResult> => {
      const emit = async (e: AgentEvent) => {
        if (stopped) throw new Error('stopped');
        onEvent(e);
        await sleep(stepMs);
      };
      await emit({ kind: 'started', data: { model: opts.modelId ?? 'sim', sessionRef: base.sessionRef, simulated: true } });
      const files = listFiles(opts.cwd).slice(0, 6);
      for (const f of files.slice(0, 3)) await emit({ kind: 'file.reading', data: { path: f } });

      switch (opts.role) {
        case 'orchestrator': {
          const h = heuristicTriage({ title: opts.hooks?.taskTitle ?? '', description: desc, type: 'FEATURE', priority: 'normal' });
          base.structuredOutput = {
            type: h.type,
            priority: h.priority,
            uiRelated: h.uiRelated,
            complexity: h.complexity,
            rationale: `Triage simulasi (${this.agentId}).`,
            suggestedRoles: h.suggestedRoles,
          };
          break;
        }
        case 'planner': {
          const ask = has('plan-question') && !/Jawaban manusia/.test(opts.prompt);
          const steps = bullet(desc, /^\s*[-*]\s+(?!\[)(.+)$/gm).slice(0, 8);
          const ac = bullet(desc, /^\s*(?:AC:|- \[ \])\s*(.+)$/gm);
          await emit({ kind: 'progress', data: { done: 1, total: 2, current: 'menyusun plan' } });
          base.structuredOutput = {
            objective: opts.hooks?.taskTitle ?? 'Objective',
            scope: steps.length ? steps : ['Implementasi sesuai deskripsi task'],
            nonGoals: ['Deploy ke produksi'],
            affectedFiles: files.slice(0, 4),
            dependencies: [],
            steps: steps.length ? steps : ['Analisis', 'Implementasi', 'Test'],
            risks: ['Simulasi: risiko rendah'],
            acceptanceCriteria: ac.length ? ac : ['Perubahan sesuai deskripsi task', 'Test lulus'],
            testStrategy: 'Jalankan test command repository.',
            deploymentNotes: 'Tidak ada migrasi.',
            questions: ask ? [{ question: 'Simulasi: format output mana yang diinginkan?', options: ['JSON', 'CSV'], recommended: 'JSON', blocking: true }] : [],
            uiRelated: /\b(ui|halaman|page|tampilan|button|form|screen)\b/i.test(desc + (opts.hooks?.taskTitle ?? '')),
          };
          break;
        }
        case 'designer': {
          const title = opts.hooks?.taskTitle ?? 'Design';
          fs.writeFileSync(path.join(opts.cwd, 'index.html'), designHtml(title, desc));
          await emit({ kind: 'file.editing', data: { path: 'index.html' } });
          fs.writeFileSync(path.join(opts.cwd, 'spec.md'), `# Design spec: ${title}\n\n- Layout: card + form\n- Tokens: --accent #d99a2b\n- Responsive: 360px – 1440px\n`);
          await emit({ kind: 'file.editing', data: { path: 'spec.md' } });
          base.structuredOutput = { summary: `Prototype HTML untuk "${title}" dengan data dummy.`, entryFile: 'index.html', notes: ['Data dummy', 'Responsive'] };
          break;
        }
        case 'developer': {
          const hooks = opts.hooks!;
          if (has('question') && hooks.isFirstAttempt && !/Jawaban manusia/.test(opts.prompt)) {
            await emit({ kind: 'tool', data: { name: 'mcp__takt_workspace__request_human_input' } });
            await hooks.requestHumanInput({ title: 'Simulasi: endpoint mana yang dipakai?', body: 'Agent butuh klarifikasi sebelum lanjut.', options: ['/v1/pay', '/v2/pay'], recommended: '/v2/pay' });
            return { ...base, suspendedForQuestion: true, finalText: 'waiting for human input' };
          }
          const slug = slugify(hooks.taskTitle, 24).replace(/-/g, '_');
          const hasPkg = fs.existsSync(path.join(opts.cwd, 'package.json'));
          const srcDir = path.join(opts.cwd, hasPkg ? 'src' : 'docs');
          fs.mkdirSync(srcDir, { recursive: true });
          if (has('quota') && this.agentId === 'simulator-a') {
            fs.writeFileSync(path.join(srcDir, `${slug}.partial.md`), `# WIP ${hooks.taskTitle}\n\nLangkah 1 selesai oleh ${this.agentId}.\n`);
            await emit({ kind: 'file.editing', data: { path: path.relative(opts.cwd, path.join(srcDir, `${slug}.partial.md`)) } });
            const resetAt = new Date(Date.now() + 10 * 60_000);
            return { ...base, exitCode: 1, errorClass: 'quota', error: 'Simulated: usage limit reached for this account.', retryAt: resetAt, quota: [{ key: 'sim_window', label: 'Simulated window', usedPct: 100, resetAt, source: 'reactive', confidence: 'high' }] };
          }
          if (hasPkg) {
            const fn = `export_${slug}`.replace(/[^a-zA-Z0-9_]/g, '_');
            fs.writeFileSync(path.join(srcDir, `${slug}.js`), `// ${hooks.taskTitle}\nfunction ${fn}(input) {\n  return { ok: true, input };\n}\nmodule.exports = { ${fn} };\n`);
            await emit({ kind: 'file.editing', data: { path: `src/${slug}.js` } });
            const failing = has('fail-tests') && hooks.revisionNumber === 1;
            fs.mkdirSync(path.join(opts.cwd, 'test'), { recursive: true });
            fs.writeFileSync(
              path.join(opts.cwd, 'test', `${slug}.test.js`),
              `const test = require('node:test');\nconst assert = require('node:assert');\nconst { ${fn} } = require('../src/${slug}.js');\ntest('${slug}', () => {\n  assert.strictEqual(${fn}(1).ok, ${failing ? 'false' : 'true'});\n});\n`,
            );
            await emit({ kind: 'file.editing', data: { path: `test/${slug}.test.js` } });
          } else {
            fs.writeFileSync(path.join(srcDir, `${slug}.md`), `# ${hooks.taskTitle}\n\n${desc.replace(/\[sim:[a-z-]+\]/g, '').trim()}\n`);
            await emit({ kind: 'file.editing', data: { path: `docs/${slug}.md` } });
          }
          // a later revision fixes the secret finding the way a real agent would: by removing the file
          if (has('secret') && hooks.revisionNumber > 1 && fs.existsSync(path.join(srcDir, 'config.local.js'))) {
            fs.rmSync(path.join(srcDir, 'config.local.js'));
            await emit({ kind: 'file.editing', data: { path: path.relative(opts.cwd, path.join(srcDir, 'config.local.js')) } });
          }
          if (has('secret') && hooks.revisionNumber === 1) {
            fs.writeFileSync(path.join(srcDir, 'config.local.js'), `module.exports = { awsKey: 'AKIA${'ABCDEFGHIJKLMNOP'}' };\n`);
            await emit({ kind: 'file.editing', data: { path: path.relative(opts.cwd, path.join(srcDir, 'config.local.js')) } });
          }
          const partial = path.join(srcDir, `${slug}.partial.md`);
          if (fs.existsSync(partial)) {
            fs.appendFileSync(partial, `Langkah 2 dilanjutkan oleh ${this.agentId} dari checkpoint.\n`);
            await emit({ kind: 'file.editing', data: { path: path.relative(opts.cwd, partial) } });
          }
          if (hasPkg) {
            await emit({ kind: 'command.running', data: { command: 'npm test' } });
            await emit({ kind: 'command.finished', data: { exitCode: 0 } });
          }
          base.structuredOutput = {
            summary: `Simulasi implementasi "${hooks.taskTitle}" (revisi ${hooks.revisionNumber}).`,
            functionalChanges: [`Menambah modul ${slug}`],
            reasons: ['Sesuai plan yang disetujui'],
            acceptanceCriteria: (ctx.acceptanceCriteria ?? ['Perubahan sesuai deskripsi task']).map((c: string) => ({ criterion: c, met: true, evidence: 'Simulator: file dibuat + test ditulis' })),
            knownLimitations: ['Dibuat oleh simulator'],
            deploymentNotes: 'Tidak ada migrasi.',
            securityImpact: 'Tidak ada perubahan auth/permission.',
            stepsDone: ['Implementasi', 'Test'],
            stepsRemaining: [],
          };
          break;
        }
        case 'reviewer': {
          await emit({ kind: 'command.running', data: { command: 'git diff --stat (frozen revision)' } });
          const revNo = opts.hooks?.revisionNumber ?? 1;
          const reject = (has('reject-once') && revNo === 1) || (has('reject-twice') && revNo <= 2);
          const testsFailed = (ctx.testResults ?? []).some((t: { status: string }) => t.status === 'failed');
          const ac: string[] = ctx.acceptanceCriteria ?? [];
          base.structuredOutput = {
            verdict: reject || testsFailed ? 'reject' : 'approve',
            summary: reject ? 'Simulasi: ditemukan masalah blocking pada revisi pertama.' : testsFailed ? 'Test gagal.' : 'Perubahan sesuai acceptance criteria.',
            acceptanceCriteria: ac.map((c) => ({ criterion: c, met: !reject && !testsFailed, evidence: 'Simulator review' })),
            findings: reject ? [{ severity: 'major', file: (ctx.changedFiles ?? [])[0] ?? null, line: 1, title: 'Validasi input belum ada', evidence: 'Fungsi menerima input tanpa validasi.', suggestedFix: 'Tambahkan validasi input.', blocking: true }] : [],
            revisionKind: 'light',
            score: reject ? 0.4 : 0.9,
          };
          break;
        }
        case 'researcher': {
          const terms = (opts.hooks?.taskTitle ?? '').toLowerCase().split(/\W+/).filter((w) => w.length > 3);
          const refs: Array<{ file: string; line: number; note: string }> = [];
          for (const f of listFiles(opts.cwd).slice(0, 200)) {
            try {
              const lines = fs.readFileSync(path.join(opts.cwd, f), 'utf8').split('\n');
              lines.forEach((l, i) => {
                if (refs.length < 5 && terms.some((t) => l.toLowerCase().includes(t))) refs.push({ file: f, line: i + 1, note: l.trim().slice(0, 120) });
              });
            } catch {
              /* binary */
            }
          }
          for (const r of refs.slice(0, 3)) await emit({ kind: 'file.reading', data: { path: r.file } });
          base.structuredOutput = {
            summary: 'Jawaban simulasi berbasis pencarian teks di repository.',
            answer: refs.length ? `Ditemukan ${refs.length} referensi terkait di repository.` : 'Tidak ditemukan referensi langsung di repository untuk pertanyaan ini.',
            references: refs,
            functionalChanges: [],
            reasons: [],
            acceptanceCriteria: [],
            knownLimitations: ['Simulator hanya melakukan pencarian kata kunci.'],
            deploymentNotes: '',
            securityImpact: 'Read-only.',
          };
          break;
        }
        case 'data_analyst': {
          const sql = desc.match(/```sql\s*([\s\S]*?)```/)?.[1]?.trim();
          const src = desc.match(/\[source:([^\]]+)\]/)?.[1]?.trim();
          if (!sql || !src || !(opts.hooks as any)?.exportData) {
            base.structuredOutput = { summary: 'Tidak ada query/data source pada deskripsi.', answer: 'Butuh blok ```sql``` dan [source:nama].', functionalChanges: [], reasons: [], acceptanceCriteria: [], knownLimitations: [], deploymentNotes: '', securityImpact: 'Read-only.' };
            break;
          }
          await emit({ kind: 'tool', data: { name: 'mcp__takt_workspace__export_data' } });
          const exp = await (opts.hooks as any).exportData({ dataSourceName: src, sql, format: desc.includes('[format:xlsx]') ? 'xlsx' : desc.includes('[format:json]') ? 'json' : 'csv' });
          base.structuredOutput = {
            summary: `Export ${exp.rows} baris dari ${src}.`,
            answer: `Query read-only dijalankan pada ${src}; hasil tersimpan sebagai artifact.`,
            references: [],
            functionalChanges: [],
            reasons: ['Permintaan data'],
            acceptanceCriteria: [{ criterion: 'Data diekspor', met: exp.rows >= 0, evidence: `artifact ${exp.artifactId}` }],
            knownLimitations: exp.truncated ? ['Hasil dipotong oleh row limit.'] : [],
            deploymentNotes: '',
            securityImpact: 'Read-only, kolom sensitif di-redact.',
          };
          break;
        }
      }
      await emit({ kind: 'usage', data: { inputTokens: 0, outputTokens: 0, costKind: 'unknown', simulated: true } });
      base.finalText = JSON.stringify(base.structuredOutput);
      return base;
    };

    const done = work().catch((e) => ({ ...base, exitCode: 1, errorClass: stopped ? ('stopped' as const) : ('crash' as const), error: stopped ? `Dihentikan: ${stopped}` : String(e) }));
    return {
      pid: null,
      done,
      stop: async (reason: string) => {
        stopped = reason;
      },
    };
  }
}

function listFiles(dir: string, base = dir, out: string[] = []): string[] {
  if (out.length > 400) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name.startsWith('.hw')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, base, out);
    else out.push(path.relative(base, p));
  }
  return out;
}

function bullet(text: string, re: RegExp): string[] {
  return Array.from(text.matchAll(re)).map((m) => m[1].trim()).filter((s) => !s.startsWith('[sim:'));
}

function designHtml(title: string, desc: string) {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>:root{--bg:#0f1117;--card:#181b24;--fg:#e8e9ee;--muted:#9aa0b4;--accent:#d99a2b}*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg);display:grid;place-items:center;min-height:100vh;padding:24px}
.card{background:var(--card);border-radius:14px;padding:28px;max-width:420px;width:100%;box-shadow:0 10px 40px #0006}h1{font-size:20px;margin:0 0 6px}p{color:var(--muted);margin:0 0 18px}label{display:block;font-size:13px;color:var(--muted);margin:12px 0 6px}
input{width:100%;padding:10px 12px;border-radius:8px;border:1px solid #2a2f3d;background:#11141b;color:var(--fg)}button{margin-top:18px;width:100%;padding:11px;border:0;border-radius:8px;background:var(--accent);color:#14161c;font-weight:600;cursor:pointer}.note{font-size:12px;margin:14px 0 0}</style></head>
<body><main class="card"><h1>${esc(title)}</h1><p>${esc(desc.replace(/\[sim:[a-z-]+\]/g, '').slice(0, 140))}</p><label for="a">Field utama</label><input id="a" placeholder="Isi field utama"><label for="b">Field kedua</label><input id="b" placeholder="Isi field kedua"><button type="button">Lanjutkan</button><p class="note">Prototype otomatis dari simulator: struktur saja, bukan desain final.</p></main></body></html>`;
}
