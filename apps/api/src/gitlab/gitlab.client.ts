/** Minimal GitLab REST v4 client for merge requests (https://docs.gitlab.com/api/merge_requests/). */
export interface GitLabMr {
  id: number;
  iid: number;
  web_url: string;
  state: string;
  source_branch: string;
  target_branch: string;
  sha: string;
  title: string;
}

export class GitLabError extends Error {
  constructor(message: string, public status: number, public retryable: boolean) {
    super(message);
  }
}

export class GitLabClient {
  constructor(private baseUrl: string, private token: string, private timeoutMs = 20_000) {}

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/api/v4${path}`, {
        method,
        headers: { 'PRIVATE-TOKEN': this.token, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new GitLabError(`GitLab ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`, res.status, res.status >= 500 || res.status === 429);
      return (text ? JSON.parse(text) : null) as T;
    } catch (e) {
      if (e instanceof GitLabError) throw e;
      throw new GitLabError(`GitLab request failed: ${(e as Error).message}`, 0, true);
    } finally {
      clearTimeout(t);
    }
  }

  private pid(projectPath: string) {
    return encodeURIComponent(projectPath);
  }

  findOpenMrs(projectPath: string, sourceBranch: string) {
    return this.req<GitLabMr[]>('GET', `/projects/${this.pid(projectPath)}/merge_requests?state=opened&source_branch=${encodeURIComponent(sourceBranch)}`);
  }

  createMr(projectPath: string, input: { source_branch: string; target_branch: string; title: string; description: string; remove_source_branch?: boolean; labels?: string }) {
    return this.req<GitLabMr>('POST', `/projects/${this.pid(projectPath)}/merge_requests`, input);
  }

  getMr(projectPath: string, iid: number) {
    return this.req<GitLabMr>('GET', `/projects/${this.pid(projectPath)}/merge_requests/${iid}`);
  }
}
