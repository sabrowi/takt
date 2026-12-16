import type { Repository } from '@prisma/client';
import { config } from '../config';
import { CredentialsService } from '../credentials/credentials.service';
import { credentialEnvForGit, GIT_TOKEN_KINDS, gitUsernameFor } from '../credentials/git-credentials';

/** Where a repository's merge/pull requests go. `none`: the reviewed branch stays on the server for a manual merge. */
export type RepoForge =
  | { kind: 'github'; apiUrl: string; owner: string; repo: string; label: string }
  | { kind: 'gitlab'; baseUrl: string; projectPath: string; label: string }
  | { kind: 'none'; reason: string };

type ForgeFields = Pick<Repository, 'kind' | 'gitlab' | 'github' | 'credentialRefId'>;

export function forgeOf(repo: ForgeFields): RepoForge {
  if (repo.kind === 'local_dir') return { kind: 'none', reason: 'folder non-git' };
  const gh = (repo.github ?? {}) as { apiUrl?: string; owner?: string; repo?: string };
  const gl = (repo.gitlab ?? {}) as { baseUrl?: string; projectPath?: string };
  let target: RepoForge | null = null;
  if (gh.owner && gh.repo) target = { kind: 'github', apiUrl: gh.apiUrl || 'https://api.github.com', owner: gh.owner, repo: gh.repo, label: `GitHub ${gh.owner}/${gh.repo}` };
  else if (gl.baseUrl && gl.projectPath) target = { kind: 'gitlab', baseUrl: gl.baseUrl, projectPath: gl.projectPath, label: `GitLab ${gl.projectPath}` };
  if (!target) return { kind: 'none', reason: 'repository belum terhubung GitLab/GitHub' };
  if (!repo.credentialRefId) return { kind: 'none', reason: `${target.label} tanpa token, jadi PR/MR tidak bisa dibuat` };
  return target;
}

/** Env that lets git authenticate with the repository's token over HTTPS (nothing for ssh keys or no credential). */
export async function repoGitEnv(creds: CredentialsService, repo: Pick<Repository, 'credentialRefId'>): Promise<Record<string, string>> {
  if (!repo.credentialRefId) return {};
  const c = await creds.revealRef(repo.credentialRefId);
  return GIT_TOKEN_KINDS.includes(c.kind) ? credentialEnvForGit(c.value, config.dirs.sessions, gitUsernameFor(c.kind)) : {};
}
