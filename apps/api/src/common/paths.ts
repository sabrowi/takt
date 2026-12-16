import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';

export class PathPolicyError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

/**
 * Canonicalize a worker-side path and make sure it stays inside an allowed root.
 * Blocks traversal (`..`), relative paths and symlink escapes (realpath is checked, not the literal path).
 */
/** Folder names that hold secrets wherever they appear under a root. */
const SECRET_NAME = /^(bwdata|bitwarden|vaultwarden)/i;
/**
 * A folder holding one of these directly is a home directory (keys, shell history, agent logins): never a workspace.
 * Project-level agent folders (.claude/, .codex/ with settings or skills) are not markers: repositories have them.
 */
const HOME_MARKERS = ['.ssh', '.gnupg', '.aws', '.kube', '.password-store', '.bashrc', '.profile', '.bash_history', '.zshrc', '.claude.json'];

/**
 * Takt itself (its .env, master key, credentials file, backups) plus TAKT_DENIED_PATHS / HW_DENIED_PATHS. An allowed root
 * inside a zone (data/repos) is still usable: the more specific root wins.
 */
export function protectedZones(): string[] {
  const appRoot = path.resolve(__dirname, '../../../..');
  const extra = (process.env.TAKT_DENIED_PATHS ?? process.env.HW_DENIED_PATHS ?? '').split(',').map((s) => s.trim()).filter((s) => path.isAbsolute(s));
  return [...new Set([appRoot, config.dataDir, ...extra].map((z) => safeRealpath(path.resolve(z))))];
}

const within = (p: string, base: string) => p === base || p.startsWith(base + path.sep);

/**
 * Why a canonical path may not be used, or null. `browse` only keeps secrets out of view; `workspace` (the default:
 * a folder agents will work in) also refuses a root itself, a folder above a protected zone and home directories.
 */
export function deniedReason(real: string, roots: string[], purpose: 'browse' | 'workspace' = 'workspace'): string | null {
  const root = roots.filter((r) => within(real, r)).sort((a, b) => b.length - a.length)[0];
  if (!root) return null;
  const segments = path.relative(root, real).split(path.sep).filter(Boolean);
  if (segments.some((s) => s.startsWith('.'))) return 'folder tersembunyi (berawalan titik) tidak boleh dipakai';
  if (segments.some((s) => SECRET_NAME.test(s))) return 'folder berisi data rahasia (password manager)';
  for (const zone of protectedZones()) {
    if (within(real, zone) && !within(root, zone)) return 'folder aplikasi Takt (berisi .env, kunci dan backup)';
  }
  if (purpose === 'browse') return null;
  if (real === root) return `pilih subfolder project, bukan root ${root} itu sendiri`;
  if (protectedZones().some((zone) => within(zone, real) && zone !== real)) return 'folder ini memuat folder aplikasi Takt';
  const marker = HOME_MARKERS.find((m) => fs.existsSync(path.join(real, m)));
  if (marker) return `folder ini tampak seperti folder home (berisi ${marker}); pilih subfolder project-nya`;
  return null;
}

export function validateWorkerPath(input: string, opts: { mustExist?: boolean; roots?: string[]; purpose?: 'browse' | 'workspace' } = {}): string {
  const roots = (opts.roots ?? config.allowedRoots).map((r) => safeRealpath(path.resolve(r)));
  if (!input || typeof input !== 'string') throw new PathPolicyError('path_required', 'Path wajib diisi.');
  if (input.includes('\0')) throw new PathPolicyError('path_invalid', 'Path mengandung karakter tidak valid.');
  if (!path.isAbsolute(input)) throw new PathPolicyError('path_not_absolute', 'Path harus absolut di filesystem worker.');
  const normalized = path.resolve(input);
  let real: string;
  if (fs.existsSync(normalized)) {
    real = fs.realpathSync(normalized);
  } else {
    if (opts.mustExist) throw new PathPolicyError('path_missing', `Path tidak ditemukan: ${normalized}`);
    // Resolve the deepest existing ancestor so a symlinked parent cannot escape.
    let probe = normalized;
    const rest: string[] = [];
    while (!fs.existsSync(probe)) {
      rest.unshift(path.basename(probe));
      probe = path.dirname(probe);
    }
    real = path.join(fs.realpathSync(probe), ...rest);
  }
  const inside = roots.some((r) => real === r || real.startsWith(r + path.sep));
  if (!inside) {
    throw new PathPolicyError('path_outside_allowed_roots', `Path di luar allowed roots: ${real}. Allowed: ${roots.join(', ')}`);
  }
  const denied = deniedReason(real, roots, opts.purpose ?? 'workspace');
  if (denied) throw new PathPolicyError('path_denied', `Path ditolak: ${real}: ${denied}.`);
  return real;
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** Ensure a relative path stays inside a base directory (used for artifacts/publish_artifact). */
export function resolveInside(base: string, rel: string): string {
  const baseReal = safeRealpath(path.resolve(base));
  const target = path.resolve(baseReal, rel);
  const real = fs.existsSync(target) ? fs.realpathSync(target) : target;
  if (real !== baseReal && !real.startsWith(baseReal + path.sep)) {
    throw new PathPolicyError('path_escape', `Path keluar dari direktori yang diizinkan: ${rel}`);
  }
  return real;
}

export function isProtected(file: string, patterns: string[]): boolean {
  return patterns.some((p) => {
    const pat = p.trim();
    if (!pat) return false;
    if (pat.endsWith('/**')) return file === pat.slice(0, -3) || file.startsWith(pat.slice(0, -2));
    if (pat.endsWith('/')) return file.startsWith(pat);
    if (pat.includes('*')) {
      const re = new RegExp('^' + pat.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$');
      return re.test(file);
    }
    return file === pat;
  });
}
