import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { FlowDetail, FlowsResponse, InstanceResponse, PairsResponse, WritesResponse } from '../server/api-types.ts';
import { deriveHealth, discoverFlows, staleAfterMs } from '../server/flows.ts';
import { createHandler } from '../server/http.ts';
import { secretOldValue, seedFixture, TEST_JIRA_SITE, TEST_ORIGIN } from './seed.ts';

const INDEX = '<!doctype html><title>JT Sync</title>';
async function start(t: TestContext, patch: (root: string) => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'jt-sync-ui-'));
  const seeded = seedFixture(root);
  const webDir = join(root, 'web');
  mkdirSync(join(webDir, 'assets'), {recursive: true});
  writeFileSync(join(webDir, 'index.html'), INDEX);
  writeFileSync(join(webDir, 'assets', 'index-AbC_12-x.js'), 'console.log(1)');
  writeFileSync(join(webDir, 'signet.svg'), '<svg/>');
  writeFileSync(join(webDir, '.hidden'), 'hidden');
  writeFileSync(join(root, 'outside.txt'), 'outside the web root');
  patch(root);
  const server: Server = createServer(createHandler({etcDir: seeded.etcDir, stateDir: seeded.stateDir, webDir, systemctl: false, now: () => seeded.now}));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.close(); rmSync(root, {recursive: true, force: true}); });
  const port = (server.address() as AddressInfo).port;
  // Raw request targets: fetch would normalize "..".
  const get = (path: string, method = 'GET') => new Promise<{status: number; headers: Record<string, string | string[] | undefined>; body: string}>((done, fail) => {
    const req = request({host: '127.0.0.1', port, path, method}, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => body += chunk); res.on('end', () => done({status: res.statusCode!, headers: res.headers, body}));
    });
    req.on('error', fail); req.end();
  });
  const getJson = async <T>(path: string) => { const res = await get(path); assert.equal(res.status, 200, `${path}: ${res.body}`); return {...res, json: JSON.parse(res.body) as T}; };
  return {root, seeded, webDir, get, getJson};
}

test('Discovery reads only flows/*/config.json; root config.json, soak, new, invalid names, files and state files are ignored', t => {
  const root = mkdtempSync(join(tmpdir(), 'jt-sync-ui-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const seeded = seedFixture(root);
  assert.ok(existsSync(join(seeded.etcDir, 'config.json')), 'Stray root config.json exists in fixture');
  const flows = discoverFlows({etcDir: seeded.etcDir, stateDir: seeded.stateDir, systemctl: false});
  assert.deepEqual(flows.map(flow => [flow.flow, flow.unit]), [
    ['demo', 'jt-sync-engine@demo.service'], ['mobile-app', 'jt-sync-engine@mobile-app.service'],
    ['ops', 'jt-sync-engine@ops.service'], ['staging', 'jt-sync-engine@staging.service']]);
  assert.ok(flows.every(flow => !flow.error));
  assert.equal(flows.find(flow => flow.flow === 'mobile-app')!.stateFile, join(seeded.stateDir, 'mobile-app.sqlite'));
});

test('Overview: aggregate counts, UTC today counters, health per flow and the unified stale threshold', async t => {
  const {getJson} = await start(t);
  const {json} = await getJson<FlowsResponse>('/api/v1/flows');
  const by = Object.fromEntries(json.flows.map(flow => [flow.flow, flow]));
  assert.deepEqual(Object.keys(by), ['demo', 'mobile-app', 'ops', 'staging']);
  const demo = by.demo!;
  assert.equal(demo.health, 'active');
  assert.equal(demo.label, 'Demo Board');
  assert.equal(demo.serviceState, 'unknown');
  assert.equal(demo.enabled, null);
  assert.deepEqual(demo.counts, {pairs: 3, suspendedPairs: 1, heldFields: 1, recordHolds: 1, openIntents: 1, intakeWaiting: 1, intakeHeld: 1, unmappedPeople: 1, unmappedLabels: 1});
  assert.equal(demo.lastCycle!.completedCycles, 1234);
  assert.equal(demo.lastCycle!.status, 'complete');
  assert.equal(demo.requestsTodayUtc.jira.requestsSent, 120); // 2020-01-01 is not today
  assert.equal(demo.requestsTodayUtc.trello.rateLimited, 2);
  assert.equal(demo.jiraUrl, `${TEST_JIRA_SITE}/browse/DEMO`);
  assert.equal(demo.trelloUrl, 'https://trello.com/b/DeMo1234');
  assert.equal(by['mobile-app']!.health, 'paused');
  assert.deepEqual(by['mobile-app']!.pause, [{scope: 'mobile-app', reason: 'Maintenance window; owner pause'}]);
  assert.equal(by.ops!.health, 'stale');
  assert.equal(by.ops!.staleAfterMs, 240_000);
  assert.equal(by.staging!.health, 'never_started');
  assert.equal(by.staging!.lastCycle, null);

  const instance = (await getJson<InstanceResponse>('/api/v1/instance')).json;
  assert.equal(instance.jiraSite, TEST_JIRA_SITE);
  assert.equal(instance.publicUrl, TEST_ORIGIN);
  assert.equal(instance.defaultTimeZone, 'UTC');
  assert.equal(instance.footerMarker, 'jt-sync-v1');
  assert.deepEqual(instance.acceptedFooterMarkers, []);
  assert.equal(instance.operatorHeader, 'x-remote-user');
});

test('Stale threshold: max(4 * pollIntervalMs, 240 s), only for a running (or unknown) unit', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const cycle = (agoMs: number) => ({status: 'complete' as const, startedAt: new Date(now - agoMs - 1000).toISOString(), finishedAt: new Date(now - agoMs).toISOString(), completedCycles: 1});
  const health = (agoMs: number, pollIntervalMs = 30_000, serviceState: 'active' | 'inactive' | 'failed' | 'unknown' = 'active') =>
    deriveHealth({serviceState, paused: false, lastCycle: cycle(agoMs), pollIntervalMs, now});
  assert.equal(staleAfterMs(30_000), 240_000);
  assert.equal(staleAfterMs(120_000), 480_000);
  assert.equal(health(240_000), 'active');
  assert.equal(health(240_001), 'stale');
  assert.equal(health(479_000, 120_000), 'active');
  assert.equal(health(480_001, 120_000), 'stale');
  assert.equal(health(900_000, 30_000, 'inactive'), 'stopped');
  assert.equal(health(1000, 30_000, 'failed'), 'error');
  assert.equal(deriveHealth({serviceState: 'active', paused: false, lastCycle: {...cycle(1000), status: 'failed'}, pollIntervalMs: 30_000, now}), 'error');
  assert.equal(deriveHealth({serviceState: 'active', paused: true, lastCycle: cycle(900_000), pollIntervalMs: 30_000, now}), 'paused');
  // A cycle still running counts from its start.
  assert.equal(deriveHealth({serviceState: 'active', paused: false, lastCycle: {status: 'running', startedAt: new Date(now - 300_000).toISOString(), finishedAt: null, completedCycles: 1}, pollIntervalMs: 30_000, now}), 'stale');
  assert.equal(deriveHealth({serviceState: 'active', paused: false, lastCycle: null, pollIntervalMs: 30_000, now}), 'stale');
});

test('A missing state file is never_started and no file is created by any endpoint', async t => {
  const {getJson, get, seeded} = await start(t);
  const before = readdirSync(seeded.stateDir).sort();
  assert.ok(!existsSync(join(seeded.stateDir, 'staging.sqlite')));
  const detail = await getJson<FlowDetail>('/api/v1/flows/staging');
  assert.equal(detail.json.summary.health, 'never_started');
  assert.equal(detail.json.config!.flow, 'staging');
  assert.deepEqual((await getJson<WritesResponse>('/api/v1/flows/staging/writes')).json.writes, []);
  assert.deepEqual((await getJson<PairsResponse>('/api/v1/flows/staging/pairs')).json.pairs, []);
  await getJson('/api/v1/flows');
  assert.equal((await get('/api/v1/health')).status, 200);
  assert.deepEqual(readdirSync(seeded.stateDir).sort(), before);
  assert.ok(!existsSync(join(seeded.stateDir, 'staging.sqlite')));
});

test('Detail: holds with links, suspended pairs, intake, intents, unmapped and a sanitized configuration', async t => {
  const {getJson} = await start(t);
  const {json} = await getJson<FlowDetail>('/api/v1/flows/demo');
  assert.equal(json.summary.flow, 'demo');
  assert.deepEqual(json.heldFields.map(row => [row.field, row.reason, row.issueKey, row.jiraUrl, row.trelloUrl]),
    [['description', 'Unsupported rich text: table', 'DEMO-102', `${TEST_JIRA_SITE}/browse/DEMO-102`, 'https://trello.com/c/Short1xy/102-card']]);
  assert.deepEqual(json.suspendedPairs.map(row => [row.issueKey, row.reason]), [['DEMO-103', 'Card archived']]);
  assert.deepEqual(json.recordHolds.map(row => [row.provider, row.field, row.trelloUrl]), [['trello', 'create', 'https://trello.com/c/bbbbbbbbbbbbbbbbbbbbbbb9']]);
  assert.equal(json.intake.waiting[0]!.title, 'Waiting issue');
  assert.equal(json.intake.held[0]!.reason, 'Copy rule: a second card with the same title');
  assert.equal(json.openIntents.length, 1);
  assert.deepEqual(json.unmappedPeople.map(row => row.name), ['Ada Example']);
  assert.deepEqual(json.unmappedLabels.map(row => row.key), ['needs-review']);
  assert.equal(json.config!.pollIntervalMs, 30_000);
  assert.ok(json.config!.status.lists.length > 0);
  assert.equal(json.config!.customFields.length, 1);
  const mobile = (await getJson<FlowDetail>('/api/v1/flows/mobile-app')).json;
  assert.equal(mobile.summary.health, 'paused');
});

test('Pairs: state derived from suspended_pairs and baselines.held_reason, search and state filter', async t => {
  const {getJson, get} = await start(t);
  const all = (await getJson<PairsResponse>('/api/v1/flows/demo/pairs')).json;
  assert.equal(all.total, 3);
  assert.deepEqual(all.counts, {active: 1, suspended: 1, held: 1});
  assert.deepEqual(all.pairs.map(pair => [pair.issueKey, pair.state]), [['DEMO-103', 'suspended'], ['DEMO-102', 'held'], ['DEMO-101', 'active']]);
  const held = all.pairs.find(pair => pair.state === 'held')!;
  assert.deepEqual(held.heldFields, ['description']);
  assert.equal(held.title, 'Fix login flow');
  assert.equal(held.jiraUrl, `${TEST_JIRA_SITE}/browse/DEMO-102`);
  for (const [query, keys] of [['state=held', ['DEMO-102']], ['state=active', ['DEMO-101']], ['state=suspended', ['DEMO-103']],
    ['search=demo-101', ['DEMO-101']], ['search=LOGIN', ['DEMO-102']], ['search=aaaaaaaaaaaaaaaaaaaaaaa3', ['DEMO-103']], ['search=nothing', []]] as const) {
    assert.deepEqual((await getJson<PairsResponse>(`/api/v1/flows/demo/pairs?${query}`)).json.pairs.map(pair => pair.issueKey), keys, query);
  }
  assert.equal((await get('/api/v1/flows/demo/pairs?state=bogus')).status, 400);
});

test('Writes: newest first, issue key joined, filters by field, outcome and search; old_value never returned', async t => {
  const {getJson, get} = await start(t);
  const res = await getJson<WritesResponse>('/api/v1/flows/demo/writes');
  assert.deepEqual(res.json.writes.map(row => [row.field, row.issueKey, row.outcome, row.httpStatus, row.provider]), [
    ['due', 'DEMO-102', 'deferred', null, 'trello'], ['description', 'DEMO-102', 'rejected', 400, 'jira'],
    ['status', 'DEMO-101', 'applied', 200, 'trello'], ['title', 'DEMO-101', 'applied', 200, 'jira']]);
  assert.deepEqual(res.json.fields, ['description', 'due', 'status', 'title']);
  assert.ok(!res.body.includes(secretOldValue) && !res.body.includes('old_value') && !res.body.includes('oldValue') && !res.body.includes('_hash'));
  const keys = async (query: string) => (await getJson<WritesResponse>(`/api/v1/flows/demo/writes?${query}`)).json.writes.map(row => `${row.issueKey}:${row.field}`);
  assert.deepEqual(await keys('field=title'), ['DEMO-101:title']);
  assert.deepEqual(await keys('outcome=rejected'), ['DEMO-102:description']);
  assert.deepEqual(await keys('search=demo-102'), ['DEMO-102:due', 'DEMO-102:description']);
  assert.deepEqual(await keys('search=DEMO-101&field=status'), ['DEMO-101:status']);
  assert.deepEqual(await keys('search=%25'), []); // LIKE wildcards are literal
  assert.deepEqual(await keys('limit=1'), ['DEMO-102:due']);
  for (const query of ['limit=0', 'limit=501', 'limit=x', 'outcome=bogus', 'field=a%20b']) assert.equal((await get(`/api/v1/flows/demo/writes?${query}`)).status, 400, query);
});

test('No host path or secret leaves the API', async t => {
  const {get, seeded} = await start(t);
  const bodies = await Promise.all(['/api/v1/health', '/api/v1/instance', '/api/v1/flows', ...['demo', 'mobile-app', 'ops', 'staging'].flatMap(flow =>
    [`/api/v1/flows/${flow}`, `/api/v1/flows/${flow}/writes`, `/api/v1/flows/${flow}/pairs`])].map(async path => (await get(path)).body));
  for (const body of bodies) {
    for (const needle of ['credentialsFile', 'stateFile', '.env', '/etc/jt-sync-engine', '/var/lib/jt-sync-engine', seeded.stateDir, seeded.etcDir,
      'never-read', secretOldValue, '.sqlite']) assert.ok(!body.includes(needle), `${needle} leaked`);
  }
});

test('Errors: unknown flow and route are JSON 404s; a broken configuration is an error flow without paths', async t => {
  const {get, getJson} = await start(t, root => writeFileSync(join(root, 'etc', 'flows', 'staging', 'config.json'), '{ not json'));
  for (const path of ['/api/v1/flows/nope', '/api/v1/flows/soak', '/api/v1/flows/new', '/api/v1/flows/..%2f..', '/api/v1/flows/demo/other', '/api/v1/unknown', '/api/v2/flows']) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assert.ok(JSON.parse(res.body).error.code, path);
  }
  const staging = (await getJson<FlowsResponse>('/api/v1/flows')).json.flows.find(flow => flow.flow === 'staging')!;
  assert.equal(staging.health, 'error');
  assert.equal(staging.error, 'Configuration is not valid JSON');
  // VS2: POST exists on the API, behind the CSRF guard (no JSON content type here); other methods do not.
  const post = await get('/api/v1/flows', 'POST');
  assert.equal(post.status, 403);
  assert.equal(JSON.parse(post.body).error.code, 'csrf');
  const patch = await get('/api/v1/flows', 'OPTIONS');
  assert.equal(patch.status, 405);
  assert.equal(patch.headers.allow, 'GET, HEAD, POST, PUT', 'VS3: PUT applies a flow configuration');
  assert.equal((await get('/flows/demo', 'POST')).headers.allow, 'GET, HEAD');
});

test('Corrupt SQLite state file surfaces error without leaking host paths', async t => {
  const {getJson, seeded} = await start(t, root => writeFileSync(join(root, 'state', 'mobile-app.sqlite'), 'not a sqlite file'));
  const mobile = (await getJson<FlowsResponse>('/api/v1/flows')).json.flows.find(flow => flow.flow === 'mobile-app')!;
  assert.equal(mobile.health, 'error');
  assert.ok(mobile.error && mobile.error.startsWith('State file unreadable:'));
  assert.ok(!mobile.error.includes(seeded.stateDir) && !mobile.error.includes('mobile-app.sqlite'));
});

test('Static files: MIME types, immutable assets, SPA fallback, traversal refused', async t => {
  const {get} = await start(t);
  const asset = await get('/assets/index-AbC_12-x.js');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
  const svg = await get('/signet.svg');
  assert.equal(svg.headers['content-type'], 'image/svg+xml');
  assert.equal(svg.headers['cache-control'], 'no-cache');
  for (const path of ['/', '/flows/demo', '/flows/mobile-app?tab=pairs']) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.body, INDEX);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(String(res.headers['content-security-policy']), /default-src 'self'/);
  }
  assert.equal((await get('/assets/missing.js')).status, 404);
  assert.equal((await get('/missing.png')).status, 404);
  assert.equal((await get('/.hidden')).status, 404);
  assert.equal((await get('/', 'HEAD')).body, '');
  for (const path of ['/../outside.txt', '/assets/../../outside.txt', '/%2e%2e/outside.txt', '/..%2foutside.txt', '/assets/..%2f..%2foutside.txt', '/..%5coutside.txt', '/%00', '/%E0%A4%A']) {
    const res = await get(path);
    assert.ok([400, 403, 404].includes(res.status), `${path}: ${res.status}`);
    assert.ok(!res.body.includes('outside the web root'), path);
  }
});
