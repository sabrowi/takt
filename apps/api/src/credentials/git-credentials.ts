import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

/**
 * Provide an HTTPS token to git through GIT_ASKPASS (token never lands in URLs, config or logs).
 * The helper script reads the token from an env var that only the git child process receives.
 */
export function credentialEnvForGit(token: string, sessionsDir: string): Record<string, string> {
  const helper = path.join(sessionsDir, 'git-askpass.sh');
  if (!fs.existsSync(helper)) {
    fs.writeFileSync(helper, '#!/bin/sh\ncase "$1" in\n  Username*) echo "oauth2" ;;\n  *) echo "$HW_GIT_TOKEN" ;;\nesac\n', { mode: 0o700 });
  }
  return { GIT_ASKPASS: helper, HW_GIT_TOKEN: token, GIT_TERMINAL_PROMPT: '0', HW_GIT_NONCE: crypto.randomBytes(4).toString('hex') };
}
