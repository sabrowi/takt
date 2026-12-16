/** Minimal GitHub REST client for pull requests (https://docs.github.com/rest/pulls/pulls). */
export interface GitHubPr {
  number: number;
  html_url: string;
  state: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  title: string;
}

export class GitHubError extends Error {
  constructor(message: string, public status: number, public retryable: boolean) {
    super(message);
  }
}

export class GitHubClient {
  constructor(private apiUrl: string, private token: string, private timeoutMs = 20_000) {}

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.apiUrl.replace(/\/$/, '')}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'takt', 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
        redirect: 'error',
      });
      const text = await res.text();
      if (!res.ok) {
        // secondary rate limits come back as 403 with retry-after or an exhausted remaining count
        const limited = res.status === 429 || (res.status === 403 && (res.headers.get('retry-after') != null || res.headers.get('x-ratelimit-remaining') === '0'));
        throw new GitHubError(`GitHub ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`, res.status, res.status >= 500 || limited);
      }
      return (text ? JSON.parse(text) : null) as T;
    } catch (e) {
      if (e instanceof GitHubError) throw e;
      throw new GitHubError(`GitHub request failed: ${(e as Error).message}`, 0, true);
    } finally {
      clearTimeout(t);
    }
  }

  private repoPath(owner: string, repo: string) {
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  }

  /** Open PRs whose head is `owner:branch` (a fork with the same branch name is a different head). */
  findOpenPrs(owner: string, repo: string, branch: string) {
    return this.req<GitHubPr[]>('GET', `${this.repoPath(owner, repo)}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  }

  createPr(owner: string, repo: string, input: { title: string; head: string; base: string; body: string; draft?: boolean; maintainer_can_modify?: boolean }) {
    return this.req<GitHubPr>('POST', `${this.repoPath(owner, repo)}/pulls`, input);
  }

  getPr(owner: string, repo: string, number: number) {
    return this.req<GitHubPr>('GET', `${this.repoPath(owner, repo)}/pulls/${number}`);
  }

  addLabels(owner: string, repo: string, number: number, labels: string[]) {
    return this.req<unknown>('POST', `${this.repoPath(owner, repo)}/issues/${number}/labels`, { labels });
  }
}
