import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { validateWorkerPath, resolveInside, isProtected, PathPolicyError } from '../common/paths';
import { redact, registerSecret, scanForSecrets, redactDeep } from '../common/redact';
import { encryptSecret, decryptSecret, stableHash } from '../common/crypto';
import { DataSourcesService } from '../datasources/datasources.service';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-test-'));
const root = path.join(tmp, 'root');
const outside = path.join(tmp, 'outside');
fs.mkdirSync(path.join(root, 'proj'), { recursive: true });
fs.mkdirSync(outside, { recursive: true });
fs.symlinkSync(outside, path.join(root, 'escape'));

test('validateWorkerPath: accepts paths inside allowed roots', () => {
  assert.equal(validateWorkerPath(path.join(root, 'proj'), { roots: [root], mustExist: true }), fs.realpathSync(path.join(root, 'proj')));
  assert.equal(validateWorkerPath(path.join(root, 'new-dir/sub'), { roots: [root] }), path.join(fs.realpathSync(root), 'new-dir/sub'));
});

test('validateWorkerPath: rejects relative, traversal, outside roots and symlink escapes', () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as PathPolicyError).code;
    }
    return 'accepted';
  };
  assert.equal(code(() => validateWorkerPath('proj', { roots: [root] })), 'path_not_absolute');
  assert.equal(code(() => validateWorkerPath(path.join(root, '../outside'), { roots: [root] })), 'path_outside_allowed_roots');
  assert.equal(code(() => validateWorkerPath('/etc', { roots: [root] })), 'path_outside_allowed_roots');
  assert.equal(code(() => validateWorkerPath(path.join(root, 'escape'), { roots: [root] })), 'path_outside_allowed_roots');
  assert.equal(code(() => validateWorkerPath(path.join(root, 'escape/child-not-yet-created'), { roots: [root] })), 'path_outside_allowed_roots');
  assert.equal(code(() => validateWorkerPath(path.join(root, 'proj\0x'), { roots: [root] })), 'path_invalid');
  assert.equal(code(() => validateWorkerPath(path.join(root, 'missing'), { roots: [root], mustExist: true })), 'path_missing');
});

test('resolveInside: blocks ../ and symlinks that leave the base dir', () => {
  assert.equal(resolveInside(root, 'proj'), fs.realpathSync(path.join(root, 'proj')));
  assert.throws(() => resolveInside(root, '../outside'), /keluar/);
  assert.throws(() => resolveInside(root, 'escape'), /keluar/);
  assert.throws(() => resolveInside(root, '/etc/passwd'), /keluar/);
});

test('isProtected: glob patterns for protected paths', () => {
  const p = ['.gitlab-ci.yml', 'infra/**', '.env*', 'secrets/'];
  assert.ok(isProtected('.gitlab-ci.yml', p));
  assert.ok(isProtected('infra/k8s/deploy.yaml', p));
  assert.ok(isProtected('.env.production', p));
  assert.ok(isProtected('secrets/key.pem', p));
  assert.ok(!isProtected('src/infra.ts', p));
  assert.ok(!isProtected('docs/.env-example.md', p));
});

test('redact: provider tokens, private keys, credentials in URLs and registered secrets', () => {
  const ghp = 'ghp_' + 'a'.repeat(36);
  const out = redact(`key=AKIAABCDEFGHIJKLMNOP gl=glpat-${'x'.repeat(22)} gh=${ghp} url=https://user:supersecret@host/x password: hunter2hunter2`);
  assert.ok(!out.includes('AKIAABCDEFGHIJKLMNOP'));
  assert.ok(!out.includes('glpat-xxxx'));
  assert.ok(!out.includes(ghp));
  assert.ok(!out.includes('supersecret'));
  assert.ok(!out.includes('hunter2hunter2'));
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----';
  assert.equal(redact(pem), '[REDACTED:private_key]');
  registerSecret('db-pass-7f3a9c');
  assert.equal(redact('connecting with db-pass-7f3a9c now'), 'connecting with [REDACTED:credential] now');
  assert.deepEqual(redactDeep({ a: ['token=abcdef123456'], b: { c: 'db-pass-7f3a9c' } }), { a: ['token=[REDACTED]'], b: { c: '[REDACTED:credential]' } });
});

test('scanForSecrets: finds secrets in added diff lines with line numbers, preview is redacted', () => {
  const hits = scanForSecrets("const ok = 1;\nmodule.exports = { awsKey: 'AKIAABCDEFGHIJKLMNOP' };", 'src/config.js');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 2);
  assert.ok(!hits[0].preview.includes('AKIAABCDEFGHIJKLMNOP'));
  assert.equal(scanForSecrets('nothing to see here').length, 0);
});

test('credential encryption: AES-256-GCM round trip, random IV, tamper detection', () => {
  const a = encryptSecret('glpat-secret-value');
  const b = encryptSecret('glpat-secret-value');
  assert.notEqual(a, b);
  assert.equal(decryptSecret(a), 'glpat-secret-value');
  const raw = Buffer.from(a, 'base64');
  raw[raw.length - 1] ^= 0xff;
  assert.throws(() => decryptSecret(raw.toString('base64')));
});

test('stableHash is independent of key order', () => {
  assert.equal(stableHash({ a: 1, b: { c: 2, d: [1, 2] } }), stableHash({ b: { d: [1, 2], c: 2 }, a: 1 }));
  assert.notEqual(stableHash({ a: 1 }), stableHash({ a: 2 }));
});

test('SQL guard: only single read-only SELECT/WITH statements pass', () => {
  const v = (sql: string) => DataSourcesService.prototype.validateSql.call({}, sql);
  assert.equal(v('SELECT 1;'), 'SELECT 1');
  assert.ok(v('WITH t AS (SELECT 1 AS n) SELECT n FROM t'));
  assert.ok(v('-- comment\nSELECT city, count(*) FROM orders GROUP BY city'));
  for (const bad of [
    'DELETE FROM orders',
    'SELECT 1; DROP TABLE orders',
    "UPDATE orders SET city = 'x'",
    'WITH x AS (DELETE FROM orders RETURNING *) SELECT * FROM x',
    'SELECT * INTO backup FROM orders /* create */ ; ',
    'SELECT pg_sleep(100)',
    "SELECT * FROM dblink('host=evil', 'select 1') AS t(a int)",
    "SELECT pg_read_file('/etc/passwd')",
    'COPY orders TO PROGRAM \'curl evil\'',
    '/* SELECT */ TRUNCATE orders',
    '',
  ]) {
    assert.throws(() => v(bad), Error, `should reject: ${bad}`);
  }
});
