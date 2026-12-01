// Instance configuration tests: file loading (mode 600/640), env overrides + lockedByEnv, strict field validation,
// atomic writes, GET /api/v1/instance and PUT /api/v1/instance (first-run setup).
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { InstanceResponse } from '../server/api-types.ts';
import { createHandler } from '../server/http.ts';
import {
  DEFAULT_INSTANCE, INSTANCE_FILE, InstanceConfigError, loadInstanceConfig, validateInstanceConfig, writeInstanceConfig
} from '../server/instance.ts';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-instance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('loadInstanceConfig returns defaults when instance.json is missing', t => {
  const dir = tempDir(t);
  const loaded = loadInstanceConfig(dir, { env: {} });
  assert.deepEqual(loaded.config, DEFAULT_INSTANCE);
  assert.deepEqual(loaded.lockedByEnv, {
    jiraSite: false, publicUrl: false, defaultTimeZone: false,
    footerMarker: false, acceptedFooterMarkers: false, operatorHeader: false
  });
});

test('writeInstanceConfig writes mode 0600 and loadInstanceConfig reads mode 0600 and 0640, refusing 0644', t => {
  const dir = tempDir(t);
  const written = writeInstanceConfig(dir, {
    jiraSite: 'https://EXAMPLE.ATLASSIAN.NET/',
    publicUrl: 'https://sync.example.com/',
    defaultTimeZone: 'America/New_York',
    footerMarker: 'acme-v1',
    acceptedFooterMarkers: ['legacy-v1', 'old-v2'],
    operatorHeader: 'X-Forwarded-User'
  });
  assert.deepEqual(written, {
    jiraSite: 'https://example.atlassian.net',
    publicUrl: 'https://sync.example.com',
    defaultTimeZone: 'America/New_York',
    footerMarker: 'acme-v1',
    acceptedFooterMarkers: ['legacy-v1', 'old-v2'],
    operatorHeader: 'x-forwarded-user'
  });
  const file = join(dir, INSTANCE_FILE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(loadInstanceConfig(dir, { env: {} }).config, written);

  chmodSync(file, 0o640);
  assert.deepEqual(loadInstanceConfig(dir, { env: {} }).config, written);

  chmodSync(file, 0o644);
  assert.throws(() => loadInstanceConfig(dir, { env: {} }), InstanceConfigError);
});

test('Environment variables override instance.json and populate lockedByEnv', t => {
  const dir = tempDir(t);
  writeInstanceConfig(dir, {
    jiraSite: 'https://example.atlassian.net',
    publicUrl: 'https://file.example.com',
    defaultTimeZone: 'Europe/Berlin',
    footerMarker: 'file-v1',
    acceptedFooterMarkers: ['file-old'],
    operatorHeader: 'x-file-user'
  });
  const loaded = loadInstanceConfig(dir, {
    env: {
      JT_SYNC_JIRA_SITE: 'https://your-org.atlassian.net/',
      JT_SYNC_PUBLIC_URL: 'http://localhost:8787/',
      JT_SYNC_DEFAULT_TIMEZONE: 'Asia/Tokyo',
      JT_SYNC_FOOTER_MARKER: 'env-v2',
      JT_SYNC_ACCEPTED_FOOTER_MARKERS: 'old-a, old-b',
      JT_SYNC_OPERATOR_HEADER: 'X-Auth-User'
    },
    allowLocalHttp: true
  });
  assert.deepEqual(loaded.config, {
    jiraSite: 'https://your-org.atlassian.net',
    publicUrl: 'http://localhost:8787',
    defaultTimeZone: 'Asia/Tokyo',
    footerMarker: 'env-v2',
    acceptedFooterMarkers: ['old-a', 'old-b'],
    operatorHeader: 'x-auth-user'
  });
  assert.deepEqual(loaded.lockedByEnv, {
    jiraSite: true, publicUrl: true, defaultTimeZone: true,
    footerMarker: true, acceptedFooterMarkers: true, operatorHeader: true
  });
});

test('Strict validation rejects malformed Jira sites, publicUrls, timezones, markers, headers and unknown keys', t => {
  const dir = tempDir(t);
  const badConfigs: Record<string, unknown>[] = [
    { unknownKey: true },
    { jiraSite: 'http://example.atlassian.net' },
    { jiraSite: 'https://example.atlassian.net/jira' },
    { jiraSite: 'https://user:pass@example.atlassian.net' },
    { publicUrl: 'http://sync.example.com' },
    { publicUrl: 'http://localhost:8787' }, // refused when allowLocalHttp is false
    { publicUrl: 'https://sync.example.com/subpath' },
    { publicUrl: 'https://sync.example.com?x=1' },
    { publicUrl: 'https://user:pass@sync.example.com' },
    { defaultTimeZone: 'Mars/Olympus' },
    { defaultTimeZone: '' },
    { footerMarker: 'jira' },
    { footerMarker: 'trello' },
    { footerMarker: 'ab' },
    { footerMarker: 'UPPER-1' },
    { acceptedFooterMarkers: ['jira'] },
    { acceptedFooterMarkers: ['trello'] },
    { acceptedFooterMarkers: ['dup-v1', 'dup-v1'] },
    { acceptedFooterMarkers: ['m01', 'm02', 'm03', 'm04', 'm05', 'm06', 'm07', 'm08', 'm09'] },
    { operatorHeader: 'authorization' },
    { operatorHeader: 'cookie' },
    { operatorHeader: 'bad header' }
  ];
  for (const cfg of badConfigs) {
    assert.throws(() => validateInstanceConfig(cfg, { allowLocalHttp: false }), InstanceConfigError, JSON.stringify(cfg));
  }
  // Dev mode allows http://localhost, still refuses non-localhost http://.
  assert.equal(validateInstanceConfig({ publicUrl: 'http://localhost:5173' }, { allowLocalHttp: true }).publicUrl, 'http://localhost:5173');
  assert.throws(() => validateInstanceConfig({ publicUrl: 'http://evil.example:5173' }, { allowLocalHttp: true }), InstanceConfigError);

  // Malformed JSON file is refused cleanly.
  const file = join(dir, INSTANCE_FILE);
  writeFileSync(file, '{broken', { mode: 0o600 });
  chmodSync(file, 0o600);
  assert.throws(() => loadInstanceConfig(dir, { env: {} }), InstanceConfigError);
});

test('GET /api/v1/instance serves safe fields and lockedByEnv; mutating methods are refused', async t => {
  const dir = tempDir(t);
  writeInstanceConfig(dir, { jiraSite: 'https://example.atlassian.net', defaultTimeZone: 'UTC' });
  const loaded = loadInstanceConfig(dir, { env: { JT_SYNC_PUBLIC_URL: 'https://jt-sync.example.com' } });
  const server: Server = createServer(createHandler({
    etcDir: dir, webDir: join(dir, 'web'), systemctl: false,
    instance: loaded.config, instanceLockedByEnv: loaded.lockedByEnv
  }));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const call = (method: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: string }>((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/v1/instance', method, headers }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', c => body += c); res.on('end', () => done({ status: res.statusCode!, body }));
    });
    req.on('error', fail); req.end();
  });
  const ok = await call('GET');
  assert.equal(ok.status, 200);
  assert.ok(!ok.body.includes(dir), 'No host paths in instance response');
  const data = JSON.parse(ok.body) as InstanceResponse;
  assert.equal(data.jiraSite, 'https://example.atlassian.net');
  assert.equal(data.publicUrl, 'https://jt-sync.example.com');
  assert.equal(data.lockedByEnv.publicUrl, true);
  assert.equal(data.lockedByEnv.jiraSite, false);
  assert.equal((await call('POST', { 'content-type': 'application/json', origin: 'https://jt-sync.example.com', 'sec-fetch-site': 'same-origin' })).status, 405);
  assert.equal((await call('POST', { 'content-type': 'text/plain' })).status, 403);
});

test('PUT /api/v1/instance: validation, CSRF, env locks, flows_exist, live update, 0600 file, setupComplete', async t => {
  const dir = tempDir(t);
  writeInstanceConfig(dir, { publicUrl: 'https://file.example.com' });
  const loaded = loadInstanceConfig(dir, { env: { JT_SYNC_FOOTER_MARKER: 'env-marker' } });
  const logs: string[] = [];
  const instance = loaded.config;
  const server: Server = createServer(createHandler({
    etcDir: dir, webDir: join(dir, 'web'), systemctl: false, instance, instanceLockedByEnv: loaded.lockedByEnv,
    runtimeMode: 'supervisor', log: line => logs.push(line)
  }));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const good = { 'content-type': 'application/json', origin: 'https://file.example.com', 'sec-fetch-site': 'same-origin', 'x-remote-user': 'admin' };
  const call = (method: string, body?: unknown, headers: Record<string, string> = good) => new Promise<{ status: number; json: any }>((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/v1/instance', method, headers }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', c => text += c); res.on('end', () => done({ status: res.statusCode!, json: JSON.parse(text) }));
    });
    req.on('error', fail); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const first = await call('GET');
  assert.deepEqual([first.json.runtimeMode, first.json.setupComplete, first.json.sharedCredentials, first.json.jiraSite], ['supervisor', false, { jira: false, trello: false }, null]);

  const refused: [unknown, Record<string, string>, number, string][] = [
    [{ jiraSite: 'https://example.atlassian.net' }, { ...good, origin: 'https://evil.example' }, 403, 'csrf'],
    [{ jiraSite: 'https://example.atlassian.net' }, { ...good, 'content-type': 'text/plain' }, 403, 'csrf'],
    [{ jiraSite: 'http://example.atlassian.net' }, good, 400, 'invalid_instance'],
    [{ jiraSite: 'https://example.atlassian.net/jira' }, good, 400, 'invalid_instance'],
    [{ defaultTimeZone: 'Mars/Olympus' }, good, 400, 'invalid_instance'],
    [{ acceptedFooterMarkers: ['jira'] }, good, 400, 'invalid_instance'],
    [{ publicUrl: 'https://other.example.com' }, good, 400, 'bad_request'],
    [{ operatorHeader: 'x-other' }, good, 400, 'bad_request'],
    [{}, good, 400, 'bad_request'],
    [{ footerMarker: 'other-marker' }, good, 409, 'env_locked']
  ];
  for (const [body, headers, status, code] of refused) {
    const result = await call('PUT', body, headers);
    assert.equal(result.status, status, JSON.stringify(body));
    assert.equal(result.json.error.code, code, JSON.stringify(body));
  }
  assert.equal(instance.jiraSite, null, 'nothing changed by a refusal');

  // A locked field sent unchanged passes; the changed fields are saved and live at once.
  const saved = await call('PUT', { jiraSite: 'https://EXAMPLE.atlassian.net/', defaultTimeZone: 'Europe/Berlin', footerMarker: 'env-marker', acceptedFooterMarkers: ['old-v1'] });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual([saved.json.jiraSite, saved.json.defaultTimeZone, saved.json.footerMarker, saved.json.acceptedFooterMarkers],
    ['https://example.atlassian.net', 'Europe/Berlin', 'env-marker', ['old-v1']]);
  assert.equal(instance.jiraSite, 'https://example.atlassian.net', 'the live configuration object is updated in place');
  const file = join(dir, INSTANCE_FILE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const written = loadInstanceConfig(dir, { env: {} }).config;
  assert.deepEqual([written.jiraSite, written.defaultTimeZone, written.footerMarker, written.publicUrl, written.acceptedFooterMarkers],
    ['https://example.atlassian.net', 'Europe/Berlin', 'jt-sync-v1', 'https://file.example.com', ['old-v1']], 'env values never land in the file');
  assert.ok(logs.some(line => line === 'instance settings saved by admin: jiraSite, defaultTimeZone, acceptedFooterMarkers'));
  assert.equal(saved.json.setupComplete, false);

  // setupComplete: the site and both shared credential files.
  mkdirSync(join(dir, 'shared'));
  writeFileSync(join(dir, 'shared', 'jira.env'), 'JIRA_EMAIL=sync@example.invalid\nJIRA_API_TOKEN=t\n', { mode: 0o600 });
  assert.deepEqual((await call('GET')).json.sharedCredentials, { jira: true, trello: false });
  writeFileSync(join(dir, 'shared', 'trello.env'), 'TRELLO_API_KEY=k\nTRELLO_API_TOKEN=t\n', { mode: 0o600 });
  const complete = (await call('GET')).json;
  assert.equal(complete.setupComplete, true);
  assert.ok(!JSON.stringify(complete).includes(dir), 'no host path');

  // Once a flow exists the site is fixed; the same site and other fields still save.
  mkdirSync(join(dir, 'flows', 'demo'), { recursive: true });
  const moved = await call('PUT', { jiraSite: 'https://your-org.atlassian.net' });
  assert.equal(moved.status, 409);
  assert.equal(moved.json.error.code, 'flows_exist');
  assert.equal((await call('PUT', { jiraSite: 'https://example.atlassian.net', defaultTimeZone: 'UTC' })).status, 200);
  assert.equal(instance.defaultTimeZone, 'UTC');
});
