/** Code hosting platforms Takt can open merge/pull requests on. */
export type ForgeKind = 'gitlab' | 'github';

export interface RemoteInfo {
  /** Host as written in the URL, with a port only for http(s) URLs (an ssh port is not the web port). */
  host: string;
  /** Repository path without leading slash and without `.git`, e.g. `group/sub/repo`. */
  path: string;
  /** Web origin of the host, always http(s): `https://gitlab.example.com`. */
  webBase: string;
  /** Platform guessed from the host name; null when the host does not say (self-hosted under a custom name). */
  forge: ForgeKind | null;
}

/**
 * Parse a Git remote URL: `https://host/group/repo.git`, `ssh://git@host:2222/group/repo.git`,
 * `git@host:group/repo.git`. Credentials in the URL are dropped. Local paths and `file://` return null.
 */
export function parseRemoteUrl(input: string): RemoteInfo | null {
  const url = (input ?? '').trim();
  if (!url || url.startsWith('/') || url.startsWith('file:')) return null;
  let host = '';
  let rest = '';
  let webBase = '';
  const scp = url.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    const http = u.protocol === 'http:' || u.protocol === 'https:';
    if (!http && u.protocol !== 'ssh:' && u.protocol !== 'git+ssh:') return null;
    host = http ? u.host : u.hostname;
    rest = decodeURIComponent(u.pathname);
    webBase = `${http ? u.protocol : 'https:'}//${host}`;
  } else if (scp) {
    host = scp[1];
    rest = scp[2];
    webBase = `https://${host}`;
  } else {
    return null;
  }
  const path = rest.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!host || !path || path.split('/').some((s) => !s || s === '..')) return null;
  const name = host.toLowerCase().replace(/:\d+$/, '');
  const forge: ForgeKind | null = name === 'github.com' || name.endsWith('.github.com') ? 'github' : /(^|[.-])gitlab([.-]|$)/.test(name) ? 'gitlab' : null;
  return { host, path, webBase, forge };
}

export interface ForgeSettings {
  gitlab: { baseUrl?: string; projectPath?: string };
  github: { apiUrl?: string; owner?: string; repo?: string };
}

/** GitHub REST base: api.github.com for github.com, `<host>/api/v3` for GitHub Enterprise Server. */
export function githubApiUrl(webBase: string): string {
  return /^https?:\/\/(www\.)?github\.com$/i.test(webBase) ? 'https://api.github.com' : `${webBase.replace(/\/$/, '')}/api/v3`;
}

/** Settings to prefill for a remote: GitLab base URL + project path, or GitHub owner/repo. */
export function forgeDefaults(remoteUrl: string, forge?: ForgeKind | null): ForgeSettings {
  const r = parseRemoteUrl(remoteUrl);
  const kind = forge ?? r?.forge ?? null;
  if (!r || !kind) return { gitlab: {}, github: {} };
  if (kind === 'gitlab') return { gitlab: { baseUrl: r.webBase, projectPath: r.path }, github: {} };
  const [owner, repo, ...more] = r.path.split('/');
  if (!owner || !repo || more.length) return { gitlab: {}, github: {} };
  return { gitlab: {}, github: { apiUrl: githubApiUrl(r.webBase), owner, repo } };
}
