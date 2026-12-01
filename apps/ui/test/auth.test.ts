// Authentication and bind-safety tests: Basic Auth (plaintext + scrypt hash), constant-time rejection,
// minimal unauthenticated /api/v1/health, proxy mode with configurable operatorHeader, TLS proxy CSRF host check,
// and fail-closed non-loopback bind guard.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { assertSafeBind, AuthConfigError, BASIC_REALM, hashPassword, isLoopbackHost, loadAuthConfig, type AuthConfig } from '../server/auth.ts';
import { createHandler, type UiOptions } from '../server/http.ts';
import { DEFAULT_INSTANCE } from '../server/instance.ts';
import { seedFixture, TEST_ORIGIN } from './seed.ts';

const basicHeader = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

async function start(t: TestContext, patch: Partial<UiOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jt-sync-auth-'));
  const seeded = seedFixture(root);
  const webDir = join(root, 'web');
  mkdirSync(join(webDir, 'assets'), { recursive: true });
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>JT Sync</title>');
  writeFileSync(join(webDir, 'assets', 'app.js'), 'console.log(1)');
  const logs: string[] = [];
  const server: Server = createServer(createHandler({
    etcDir: seeded.etcDir, stateDir: seeded.stateDir, webDir, systemctl: false,
    now: () => seeded.now, log: line => logs.push(line), ...patch
  }));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });
  const port = (server.address() as AddressInfo).port;
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string; json: any }>((done, fail) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
        let text = ''; res.setEncoding('utf8'); res.on('data', c => text += c);
        res.on('end', () => {
          let json: unknown; try { json = JSON.parse(text); } catch { json = text; }
          done({ status: res.statusCode!, headers: res.headers, body: text, json });
        });
      });
      req.on('error', fail);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  return { call, logs, seeded };
}

test('Basic Auth (plaintext password): protects all API and static routes, exposes minimal health only, populates operator', async t => {
  const secret = 's3cr3t-p@ssw0rd-never-logged';
  const auth = loadAuthConfig({ JT_SYNC_ADMIN_USER: 'opsadmin', JT_SYNC_ADMIN_PASSWORD: secret });
  assert.equal(auth.mode, 'basic');
  const { call, logs } = await start(t, { auth });

  // Every API route and static route requires auth when unauthenticated.
  for (const path of ['/', '/flows/demo', '/assets/app.js', '/api/v1/flows', '/api/v1/instance', '/api/v1/flows/demo', '/api/v1/unknown']) {
    const res = await call('GET', path);
    assert.equal(res.status, 401, path);
    assert.equal(res.headers['www-authenticate'], BASIC_REALM, path);
    assert.equal(res.headers['cache-control'], 'no-store', path);
  }
  assert.equal((await call('POST', '/api/v1/health')).status, 401, 'Non-GET on /health is still protected');

  // GET /api/v1/health unauthenticated returns ONLY { ok: true, commit }.
  const unauthHealth = await call('GET', '/api/v1/health');
  assert.equal(unauthHealth.status, 200);
  assert.deepEqual(Object.keys(unauthHealth.json).sort(), ['commit', 'ok']);
  assert.equal(unauthHealth.json.ok, true);
  assert.equal(unauthHealth.json.flowCount, undefined);

  // Wrong credentials, malformed Authorization headers are rejected.
  for (const badAuth of [
    basicHeader('opsadmin', 'wrong'),
    basicHeader('admin', secret),
    basicHeader('opsadmin', secret + 'x'),
    'Bearer some-token',
    'Basic not-valid-colon',
    'Basic '
  ]) {
    assert.equal((await call('GET', '/api/v1/flows', { authorization: badAuth })).status, 401, badAuth);
  }

  // Valid Basic Auth succeeds across API, SPA, and full health.
  const authHeader = basicHeader('opsadmin', secret);
  const fullHealth = await call('GET', '/api/v1/health', { authorization: authHeader });
  assert.equal(fullHealth.status, 200);
  assert.equal(fullHealth.json.flowCount, 4);
  assert.equal((await call('GET', '/api/v1/flows', { authorization: authHeader })).status, 200);
  assert.equal((await call('GET', '/', { authorization: authHeader })).status, 200);

  // Operator comes from the authenticated username, ignoring spoofed X-Remote-User header.
  const paused = await call('POST', '/api/v1/flows/demo/pause', {
    authorization: authHeader,
    'content-type': 'application/json',
    origin: TEST_ORIGIN,
    'sec-fetch-site': 'same-origin',
    'x-remote-user': 'spoofed-user'
  }, { reason: 'auth check' });
  assert.equal(paused.status, 200, paused.body);
  assert.deepEqual(paused.json.pause, [{ scope: 'demo', reason: 'auth check (by opsadmin)' }]);

  // Password and Authorization header never appear in logs.
  for (const line of logs) {
    assert.ok(!line.includes(secret) && !line.includes(authHeader), `Credential leaked in log: ${line}`);
  }
});

test('Basic Auth (scrypt hash): verifies hashed password and rejects invalid hashes at load time', async t => {
  const password = 'correct horse battery staple';
  const hash = hashPassword(password);
  assert.match(hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  const auth = loadAuthConfig({ JT_SYNC_ADMIN_PASSWORD_HASH: hash });
  const { call } = await start(t, { auth });

  assert.equal((await call('GET', '/api/v1/flows', { authorization: basicHeader('admin', 'wrong') })).status, 401);
  assert.equal((await call('GET', '/api/v1/flows', { authorization: basicHeader('admin', password) })).status, 200);

  for (const bad of ['plaintext', 'scrypt$short$deadbeef', 'bcrypt$a$b', 'scrypt$0011223344556677$nothex']) {
    assert.throws(() => loadAuthConfig({ JT_SYNC_ADMIN_PASSWORD_HASH: bad }), AuthConfigError, bad);
  }
  assert.throws(() => loadAuthConfig({ JT_SYNC_AUTH_MODE: 'basic' }), AuthConfigError);
  assert.throws(() => loadAuthConfig({ JT_SYNC_AUTH_MODE: 'invalid' }), AuthConfigError);
  assert.throws(() => loadAuthConfig({ JT_SYNC_ADMIN_USER: 'bad:user', JT_SYNC_ADMIN_PASSWORD: 'pw' }), AuthConfigError);
});

test('Proxy mode: requires valid identity header, reads operator from configured instance.operatorHeader, supports TLS same-host origin', async t => {
  const auth = loadAuthConfig({ JT_SYNC_AUTH_MODE: 'proxy' });
  assert.equal(auth.mode, 'proxy');
  const { call } = await start(t, {
    auth,
    instance: { ...DEFAULT_INSTANCE, jiraSite: 'https://example.atlassian.net', publicUrl: null, operatorHeader: 'x-forwarded-user' }
  });
  // Missing or malformed proxy identity header is rejected with 401 (no Basic challenge).
  const missing = await call('GET', '/api/v1/flows');
  assert.equal(missing.status, 401);
  assert.equal(missing.headers['www-authenticate'], undefined);
  assert.equal((await call('GET', '/api/v1/flows', { 'x-forwarded-user': 'bad user!' })).status, 401);
  assert.equal((await call('GET', '/api/v1/flows', { 'x-forwarded-user': 'proxy-alice' })).status, 200);
  // Behind a TLS proxy without explicit publicUrl, Origin matching https://<Host> with X-Forwarded-Proto: https is accepted.
  const ok = await call('POST', '/api/v1/flows/demo/pause', {
    'content-type': 'application/json',
    host: 'sync.company.example',
    'x-forwarded-proto': 'https',
    origin: 'https://sync.company.example',
    'sec-fetch-site': 'same-origin',
    'x-forwarded-user': 'proxy-alice',
    'x-remote-user': 'ignored-default'
  }, { reason: 'via proxy' });
  assert.equal(ok.status, 200, ok.body);
  assert.deepEqual(ok.json.pause, [{ scope: 'demo', reason: 'via proxy (by proxy-alice)' }]);

  // Mismatched Origin behind TLS proxy is still refused.
  const evil = await call('POST', '/api/v1/flows/demo/pause', {
    'content-type': 'application/json',
    host: 'sync.company.example',
    'x-forwarded-proto': 'https',
    origin: 'https://evil.example',
    'sec-fetch-site': 'same-origin',
    'x-forwarded-user': 'proxy-alice'
  }, { reason: 'nope' });
  assert.equal(evil.status, 403);
});

test('assertSafeBind refuses non-loopback binds without auth unless explicitly allowed', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('::'), false);
  assert.equal(isLoopbackHost('192.168.1.5'), false);

  const none: AuthConfig = { mode: 'none' };
  const proxy: AuthConfig = { mode: 'proxy' };
  const basic = loadAuthConfig({ JT_SYNC_ADMIN_PASSWORD: 'pw' });

  // Loopback without auth is fine.
  for (const host of ['127.0.0.1', '::1', 'localhost']) {
    assert.doesNotThrow(() => assertSafeBind({ host, activated: false, auth: none, allowInsecureNoAuth: false }));
  }
  // Non-loopback without auth is refused.
  for (const host of ['0.0.0.0', '::', '10.0.0.5']) {
    assert.throws(() => assertSafeBind({ host, activated: false, auth: none, allowInsecureNoAuth: false }), AuthConfigError);
  }
  // Non-loopback allowed with Basic Auth, Proxy mode, systemd socket activation, or explicit opt-out.
  assert.doesNotThrow(() => assertSafeBind({ host: '0.0.0.0', activated: false, auth: basic, allowInsecureNoAuth: false }));
  assert.doesNotThrow(() => assertSafeBind({ host: '0.0.0.0', activated: false, auth: proxy, allowInsecureNoAuth: false }));
  assert.doesNotThrow(() => assertSafeBind({ host: '0.0.0.0', activated: true, auth: none, allowInsecureNoAuth: false }));
  assert.doesNotThrow(() => assertSafeBind({ host: '0.0.0.0', activated: false, auth: none, allowInsecureNoAuth: true }));
});
