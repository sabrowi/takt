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
export function validateWorkerPath(input: string, opts: { mustExist?: boolean; roots?: string[] } = {}): string {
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
