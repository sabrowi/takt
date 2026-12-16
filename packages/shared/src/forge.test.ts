import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forgeDefaults, githubApiUrl, parseRemoteUrl } from './forge';

test('remote: https with credentials, .git and nested groups', () => {
  assert.deepEqual(parseRemoteUrl('https://user:tok@gitlab.example.com/group/sub/repo.git'), { host: 'gitlab.example.com', path: 'group/sub/repo', webBase: 'https://gitlab.example.com', forge: 'gitlab' });
  assert.deepEqual(parseRemoteUrl('http://10.0.0.5:8080/team/app'), { host: '10.0.0.5:8080', path: 'team/app', webBase: 'http://10.0.0.5:8080', forge: null });
});

test('remote: scp-like and ssh:// map to the https web origin without the ssh port', () => {
  assert.deepEqual(parseRemoteUrl('git@github.com:acme/widgets.git'), { host: 'github.com', path: 'acme/widgets', webBase: 'https://github.com', forge: 'github' });
  assert.deepEqual(parseRemoteUrl('ssh://git@gitlab.corp.id:2222/ops/infra.git'), { host: 'gitlab.corp.id', path: 'ops/infra', webBase: 'https://gitlab.corp.id', forge: 'gitlab' });
});

test('remote: local paths and junk are not remotes', () => {
  for (const u of ['/srv/git/a.git', 'file:///srv/git/a.git', '', 'not a url', 'https://host/', 'git@host:../etc', 'ftp://host/a/b']) assert.equal(parseRemoteUrl(u), null, u);
});

test('remote: forge only from a host that says so', () => {
  assert.equal(parseRemoteUrl('https://git.company.com/a/b')?.forge, null);
  assert.equal(parseRemoteUrl('https://notgitlab.io/a/b')?.forge, null);
  assert.equal(parseRemoteUrl('https://gitlab.com/a/b')?.forge, 'gitlab');
  assert.equal(parseRemoteUrl('https://my-gitlab.local/a/b')?.forge, 'gitlab');
});

test('forge defaults: GitLab path, GitHub owner/repo, GitHub Enterprise API URL', () => {
  assert.deepEqual(forgeDefaults('git@gitlab.com:g/s/r.git'), { gitlab: { baseUrl: 'https://gitlab.com', projectPath: 'g/s/r' }, github: {} });
  assert.deepEqual(forgeDefaults('https://github.com/acme/widgets.git'), { gitlab: {}, github: { apiUrl: 'https://api.github.com', owner: 'acme', repo: 'widgets' } });
  assert.deepEqual(forgeDefaults('https://ghe.corp.com/acme/widgets', 'github').github, { apiUrl: 'https://ghe.corp.com/api/v3', owner: 'acme', repo: 'widgets' });
  assert.deepEqual(forgeDefaults('https://git.company.com/a/b'), { gitlab: {}, github: {} });
  assert.deepEqual(forgeDefaults('https://github.com/acme/widgets/extra', 'github'), { gitlab: {}, github: {} });
  assert.equal(githubApiUrl('https://www.github.com'), 'https://api.github.com');
});
