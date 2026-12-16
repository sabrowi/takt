import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

/** Credential kinds that are an HTTPS token git can use. */
export const GIT_TOKEN_KINDS = ['gitlab_token', 'github_token', 'api_key', 'generic'];

/** The username git sends with a token: GitHub documents x-access-token, GitLab accepts oauth2 for its tokens. */
export function gitUsernameFor(kind: string | null | undefined): string {
  return kind === 'github_token' ? 'x-access-token' : 'oauth2';
}

const HELPER = '#!/bin/sh\ncase "$1" in\n  Username*) echo "${HW_GIT_USER:-oauth2}" ;;\n  *) echo "$HW_GIT_TOKEN" ;;\nesac\n';

/**
 * Provide an HTTPS token to git through GIT_ASKPASS (token never lands in URLs, config or logs).
 * The helper script reads the token from an env var that only the git child process receives.
 */
export function credentialEnvForGit(token: string, sessionsDir: string, username = 'oauth2'): Record<string, string> {
  const helper = path.join(sessionsDir, 'git-askpass-v2.sh');
  if (!fs.existsSync(helper) || fs.readFileSync(helper, 'utf8') !== HELPER) {
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(helper, HELPER, { mode: 0o700 });
    fs.chmodSync(helper, 0o700);
  }
  return { GIT_ASKPASS: helper, HW_GIT_TOKEN: token, HW_GIT_USER: username, GIT_TERMINAL_PROMPT: '0', HW_GIT_NONCE: crypto.randomBytes(4).toString('hex') };
}
