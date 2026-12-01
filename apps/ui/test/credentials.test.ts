// VS5 credentials API: whoami per distinct token, groups and shared use, the candidate check, write-only saves as jobs
// (verified first, values only on the helper's request line), switch to shared, the CSRF guard, instance_not_configured
// when jiraSite is unset, and no secret, path or file name in any response, job or log line.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CredentialsResponse, FlowsResponse, Job, JobAccepted } from '../server/api-types.ts';
import { fingerprintOf } from '../server/fingerprint.ts';
import { createHandler, type UiOptions } from '../server/http.ts';
import { DEFAULT_INSTANCE } from '../server/instance.ts';
import { JobStore, type ActionRequest, type ActionTransport } from '../server/jobs.ts';
import { FAKE_CREDENTIALS, FAKE_CREDENTIALS_ALT, fakeEnv, fakeProviders } from './fake-providers.ts';
import { seedFixture, TEST_ORIGIN } from './seed.ts';

const good = {'content-type': 'application/json', origin: TEST_ORIGIN, 'sec-fetch-site': 'same-origin', 'x-remote-user': 'alice'};
const BAD = {jira: {email: 'nobody@example.invalid', token: 'fake-wrong-jira-token-must-never-leave'}, trello: {key: 'k', token: 't'}};
const secrets = [FAKE_CREDENTIALS, FAKE_CREDENTIALS_ALT, BAD].flatMap(c => [c.jira.token, c.trello.key, c.trello.token]).filter(value => value.length > 4);
const leaks = (text: string) => secrets.filter(secret => text.includes(secret));

async function start(t: TestContext, opts: { patch?: Partial<UiOptions>; seed?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jt-sync-ui-vs5-cred-'));
  const seeded = opts.seed === false
    ? (() => { const etcDir = join(root, 'etc'), stateDir = join(root, 'state'); mkdirSync(etcDir, {recursive: true}); mkdirSync(stateDir, {recursive: true}); return {etcDir, stateDir, now: Date.now()}; })()
    : seedFixture(root);
  const env = (dir: string, provider: 'jira' | 'trello', creds = FAKE_CREDENTIALS, mode = 0o600) => {
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, `${provider}.env`), fakeEnv(provider, creds), {mode});
    chmodSync(join(dir, `${provider}.env`), mode);
  };
  const shared = join(seeded.etcDir, 'shared'), flowDir = (flow: string) => join(seeded.etcDir, 'flows', flow);
  if (opts.seed !== false) {
    // shared, demo and ops: one account (demo's file in another format); mobile-app: its own; staging: refused token, no Trello file.
    env(shared, 'jira'); env(shared, 'trello'); env(flowDir('ops'), 'jira'); env(flowDir('ops'), 'trello');
    writeFileSync(join(flowDir('demo'), 'jira.env'), `export JIRA_EMAIL="${FAKE_CREDENTIALS.jira.email}"\nJIRA_API_TOKEN=${FAKE_CREDENTIALS.jira.token}  # sync account\n`, {mode: 0o640});
    chmodSync(join(flowDir('demo'), 'jira.env'), 0o640);
    env(flowDir('demo'), 'trello');
    env(flowDir('mobile-app'), 'jira', FAKE_CREDENTIALS_ALT); env(flowDir('mobile-app'), 'trello', FAKE_CREDENTIALS_ALT);
    env(flowDir('staging'), 'jira', BAD);
  }
  const providers = fakeProviders(), calls: ActionRequest[] = [], logs: string[] = [];
  const finishers: (() => void)[] = [];
  const transport: ActionTransport = (req, onData) => new Promise(resolve => {
    calls.push(req);
    finishers.push(() => { onData(JSON.stringify({type: 'log', line: `${req.action} ${req.flow} on the host`}) + '\n' + JSON.stringify({type: 'done', ok: true, exitCode: 0, message: 'done'}) + '\n'); resolve(); });
  });
  const log = (line: string) => logs.push(line);
  const options: UiOptions = {etcDir: seeded.etcDir, stateDir: seeded.stateDir, webDir: join(root, 'web'), systemctl: false, now: () => seeded.now,
    jobs: new JobStore(transport, log), log, providerFetch: providers.fetch, ...opts.patch};
  const server: Server = createServer(createHandler(options));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.close(); rmSync(root, {recursive: true, force: true}); });
  const port = (server.address() as AddressInfo).port;
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = good) =>
    new Promise<{status: number; json: any; text: string}>((done, fail) => {
      const req = request({host: '127.0.0.1', port, path, method, headers}, res => {
        let text = ''; res.setEncoding('utf8'); res.on('data', chunk => text += chunk);
        res.on('end', () => { let json: unknown; try { json = JSON.parse(text); } catch { json = text; } done({status: res.statusCode!, json, text}); });
      });
      req.on('error', fail);
      req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
  return {root, seeded, shared, flowDir, providers, calls, logs, finishers, call, env};
}

test('GET /credentials: one whoami per distinct token, groups, shared use, no value, path or file name', async t => {
  const {seeded, providers, call} = await start(t);
  const res = await call('GET', '/api/v1/credentials', undefined, {'sec-fetch-site': 'same-origin'});
  assert.equal(res.status, 200, res.text);
  const body = res.json as CredentialsResponse;
  // Jira: the shared account (shared, demo, ops), Ada (mobile-app), the refused token (staging). Trello: shared (shared, demo, ops) and Ada (mobile-app).
  const count = (path: string) => providers.requests.filter(r => r.url.endsWith(path)).length;
  assert.equal(count('/rest/api/3/myself'), 3);
  assert.equal(count('/1/members/me'), 2);
  assert.ok(providers.requests.every(r => r.method === 'GET'));
  const fakeJira = fingerprintOf('jira', {JIRA_EMAIL: FAKE_CREDENTIALS.jira.email, JIRA_API_TOKEN: FAKE_CREDENTIALS.jira.token});
  assert.deepEqual(body.shared.jira, {provider: 'jira', status: 'ok', fingerprint: fakeJira, account: {displayName: 'Trello Sync', username: FAKE_CREDENTIALS.jira.email, accountId: '557058:sync-account'},
    matchingFlows: ['demo', 'ops']});
  assert.deepEqual(body.shared.trello.matchingFlows, ['demo', 'ops']);
  assert.equal(body.shared.trello.account?.username, 'trellosync');
  const flow = (name: string) => body.flows.find(f => f.flow === name)!;
  assert.deepEqual(body.flows.map(f => f.flow), ['demo', 'mobile-app', 'ops', 'staging']);
  assert.ok(flow('demo').usesSharedJira && flow('demo').usesSharedTrello, 'Formatting (export, quotes, a comment) does not change the fingerprint');
  assert.equal(flow('mobile-app').jira.account?.displayName, 'Ada Example');
  assert.ok(!flow('mobile-app').usesSharedJira && !flow('mobile-app').usesSharedTrello);
  assert.equal(flow('staging').jira.status, 'invalid');
  assert.equal(flow('staging').jira.error, 'Jira refused these credentials (HTTP 401)');
  assert.equal(flow('staging').trello.status, 'missing');
  const groups = body.groups.map(g => `${g.provider}:${g.shared ? 'shared' : '-'}:${g.flows.join('+')}:${g.status}`);
  assert.deepEqual(groups, ['jira:shared:demo+ops:ok', 'jira:-:mobile-app:ok', 'jira:-:staging:invalid', 'trello:shared:demo+ops:ok', 'trello:-:mobile-app:ok']);
  assert.deepEqual(leaks(res.text), []);
  for (const needle of [seeded.etcDir, '.env', '/etc/', 'JIRA_API_TOKEN', 'TRELLO_API_KEY']) assert.ok(!res.text.includes(needle), needle);
  // A file the engine would refuse (mode 644) is invalid without a provider read.
  chmodSync(join(seeded.etcDir, 'flows/mobile-app/trello.env'), 0o644);
  const before = providers.requests.length;
  const again = (await call('GET', '/api/v1/credentials', undefined, {'sec-fetch-site': 'same-origin'})).json as CredentialsResponse;
  assert.deepEqual({...again.flows.find(f => f.flow === 'mobile-app')!.trello}, {status: 'invalid', fingerprint: null, account: null, error: 'The credential file is unreadable, incomplete or not mode 600/640'});
  assert.equal(providers.requests.length - before, 4, 'mobile-app trello is not read; the other three tokens and the shared Trello are');
  // Origin guard (each read costs provider requests).
  assert.equal((await call('GET', '/api/v1/credentials', undefined, {'sec-fetch-site': 'cross-site'})).status, 403);
  assert.equal((await call('GET', '/api/v1/credentials', undefined, {origin: 'https://evil.example'})).status, 403);
});

test('Flows carry the Trello token fingerprint for the request budget, never the values', async t => {
  const {call} = await start(t);
  const res = await call('GET', '/api/v1/flows', undefined, {});
  const flows = (res.json as FlowsResponse).flows, fp = (flow: string) => flows.find(f => f.flow === flow)!.trelloTokenFingerprint;
  assert.equal(fp('demo'), fingerprintOf('trello', {TRELLO_API_KEY: FAKE_CREDENTIALS.trello.key, TRELLO_API_TOKEN: FAKE_CREDENTIALS.trello.token}));
  assert.equal(fp('ops'), fp('demo'));
  assert.match(fp('mobile-app')!, /^[0-9a-f]{12}$/);
  assert.notEqual(fp('mobile-app'), fp('demo'));
  assert.equal(fp('staging'), null);
  assert.deepEqual(leaks(res.text), []);
});

test('POST /credentials/test: account or refusal, strict format, CSRF; nothing echoed or kept', async t => {
  const {providers, call, calls, logs} = await start(t);
  const ok = await call('POST', '/api/v1/credentials/test', {provider: 'trello', apiKey: FAKE_CREDENTIALS_ALT.trello.key, apiToken: FAKE_CREDENTIALS_ALT.trello.token});
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json, {ok: true, account: {displayName: 'Ada Example', username: 'adaexample', accountId: 'cccccccccccccccccccc0002'}});
  const refused = await call('POST', '/api/v1/credentials/test', {provider: 'jira', email: BAD.jira.email, apiToken: BAD.jira.token});
  assert.deepEqual(refused.json, {ok: false, error: 'Jira refused these credentials (HTTP 401)'});
  const reads = providers.requests.length;
  const bad: Record<string, unknown>[] = [
    {provider: 'jira', email: FAKE_CREDENTIALS.jira.email, apiToken: `${BAD.jira.token}\nJIRA_EMAIL=x@y.z`},
    {provider: 'jira', email: FAKE_CREDENTIALS.jira.email, apiToken: `${BAD.jira.token} #comment`},
    {provider: 'jira', email: FAKE_CREDENTIALS.jira.email, apiToken: `${BAD.jira.token}#x`},
    {provider: 'jira', email: FAKE_CREDENTIALS.jira.email, apiToken: `"${BAD.jira.token}"`},
    {provider: 'jira', email: FAKE_CREDENTIALS.jira.email, apiToken: `${BAD.jira.token}\u0007`},
    {provider: 'jira', email: FAKE_CREDENTIALS.jira.email, apiToken: ''},
    {provider: 'jira', email: 'not-an-address', apiToken: BAD.jira.token},
    {provider: 'trello', apiKey: BAD.jira.token},
    {provider: 'trello', apiKey: 'k1', apiToken: BAD.jira.token, email: 'x@y.z'},
    {provider: 'github', apiToken: BAD.jira.token}
  ];
  for (const body of bad) {
    const res = await call('POST', '/api/v1/credentials/test', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(leaks(res.text), [], res.text);
  }
  assert.equal(providers.requests.length, reads, 'A malformed candidate reaches no provider');
  assert.equal((await call('POST', '/api/v1/credentials/test', {provider: 'trello', apiKey: 'a', apiToken: 'b'}, {...good, 'content-type': 'text/plain'})).status, 403);
  assert.equal((await call('POST', '/api/v1/credentials/test', {provider: 'trello', apiKey: 'a', apiToken: 'b'}, {...good, origin: 'https://evil.example'})).status, 403);
  assert.equal(calls.length, 0, 'Nothing sent to the host');
  assert.deepEqual(logs.flatMap(leaks), []);
});

test('Credentials endpoints return 409 instance_not_configured for Jira when jiraSite is unset, while Trello still works', async t => {
  const {call, providers} = await start(t, {seed: false, patch: {instance: { ...DEFAULT_INSTANCE, jiraSite: null, publicUrl: TEST_ORIGIN }}});
  const testJira = await call('POST', '/api/v1/credentials/test', {provider: 'jira', email: FAKE_CREDENTIALS.jira.email, apiToken: FAKE_CREDENTIALS.jira.token});
  assert.equal(testJira.status, 409, testJira.text);
  assert.equal(testJira.json.error.code, 'instance_not_configured');
  const putJira = await call('PUT', '/api/v1/credentials/shared', {provider: 'jira', email: FAKE_CREDENTIALS.jira.email, apiToken: FAKE_CREDENTIALS.jira.token});
  assert.equal(putJira.status, 409, putJira.text);
  assert.equal(putJira.json.error.code, 'instance_not_configured');
  assert.equal(providers.requests.length, 0);
  // Trello does not depend on jiraSite.
  const testTrello = await call('POST', '/api/v1/credentials/test', {provider: 'trello', apiKey: FAKE_CREDENTIALS.trello.key, apiToken: FAKE_CREDENTIALS.trello.token});
  assert.equal(testTrello.status, 200, testTrello.text);
  assert.equal(testTrello.json.ok, true);
});

test('PUT /credentials/:target: verified before any job; the values go only to the helper line', async t => {
  const {call, calls, logs, finishers} = await start(t);
  // A refused token: 400 before anything is sent to the host.
  const refused = await call('PUT', '/api/v1/credentials/shared', {provider: 'jira', email: BAD.jira.email, apiToken: BAD.jira.token});
  assert.equal(refused.status, 400);
  assert.equal(refused.json.error.code, 'invalid_credentials');
  assert.equal(refused.json.error.message, 'Not saved: Jira refused these credentials (HTTP 401)');
  assert.equal((await call('PUT', '/api/v1/credentials/shared', {provider: 'jira', email: 'x', apiToken: 'y z'})).status, 400);
  assert.equal((await call('PUT', '/api/v1/credentials/nosuch', {provider: 'trello', apiKey: FAKE_CREDENTIALS.trello.key, apiToken: FAKE_CREDENTIALS.trello.token})).status, 404);
  assert.equal((await call('PUT', '/api/v1/credentials/shared', {provider: 'trello', apiKey: FAKE_CREDENTIALS.trello.key, apiToken: FAKE_CREDENTIALS.trello.token}, {...good, origin: 'https://evil.example'})).status, 403);
  assert.equal(calls.length, 0, 'Nothing sent to the host');

  const ok = await call('PUT', '/api/v1/credentials/shared', {provider: 'trello', apiKey: FAKE_CREDENTIALS_ALT.trello.key, apiToken: FAKE_CREDENTIALS_ALT.trello.token});
  assert.equal(ok.status, 202, ok.text);
  const accepted = ok.json as JobAccepted;
  assert.deepEqual({...accepted.job, startedAt: undefined, id: undefined}, {id: undefined, flow: 'shared', action: 'set-credentials', pairId: null, operator: 'alice', startedAt: undefined,
    finishedAt: null, status: 'running', logs: [], exitCode: null, error: null});
  assert.deepEqual(calls, [{action: 'set-credentials', flow: 'shared', operator: 'alice', provider: 'trello', apiKey: FAKE_CREDENTIALS_ALT.trello.key, apiToken: FAKE_CREDENTIALS_ALT.trello.token}]);
  // Shared fan-out blocks concurrent per-flow jobs until it finishes.
  const overlap = await call('POST', '/api/v1/flows/staging/stop', {});
  assert.equal(overlap.status, 409);
  finishers.shift()!();
  await new Promise(done => setTimeout(done, 20));
  const job = (await call('GET', `/api/v1/jobs/${accepted.jobId}`, undefined, {})).json as Job;
  assert.equal(job.status, 'succeeded');
  const list = await call('GET', '/api/v1/jobs?limit=10', undefined, {});
  for (const text of [ok.text, JSON.stringify(job), list.text, ...logs]) assert.deepEqual(leaks(text), [], text);

  // Per-flow targets work uniformly.
  const demo = await call('PUT', '/api/v1/credentials/demo', {provider: 'jira', email: FAKE_CREDENTIALS.jira.email, apiToken: FAKE_CREDENTIALS.jira.token});
  assert.equal(demo.status, 202, demo.text);
  assert.equal(calls.at(-1)!.flow, 'demo');
  assert.equal((await call('PUT', '/api/v1/credentials/mobile-app', {provider: 'jira', email: FAKE_CREDENTIALS.jira.email, apiToken: FAKE_CREDENTIALS.jira.token})).status, 202);
  assert.deepEqual(logs.flatMap(leaks), []);
});

test('POST /flows/:flow/credentials/use-shared: providers, missing shared files, unknown flow, CSRF', async t => {
  const {shared, call, calls} = await start(t);
  const all = await call('POST', '/api/v1/flows/mobile-app/credentials/use-shared', {});
  assert.equal(all.status, 202, all.text);
  assert.equal((all.json as JobAccepted).job.action, 'use-shared-credentials');
  assert.deepEqual(calls.at(-1), {action: 'use-shared-credentials', flow: 'mobile-app', operator: 'alice', providers: ['jira', 'trello']});
  assert.equal((await call('POST', '/api/v1/flows/demo/credentials/use-shared', {providers: ['trello']})).status, 202);
  assert.deepEqual(calls.at(-1)!.providers, ['trello']);
  for (const providers of [[], ['jira', 'jira'], ['github'], 'jira']) assert.equal((await call('POST', '/api/v1/flows/staging/credentials/use-shared', {providers})).status, 400, JSON.stringify(providers));
  assert.equal((await call('POST', '/api/v1/flows/nosuch/credentials/use-shared', {})).status, 404);
  assert.equal((await call('POST', '/api/v1/flows/staging/credentials/use-shared', {}, {...good, 'sec-fetch-site': 'cross-site'})).status, 403);
  assert.equal((await call('GET', '/api/v1/flows/staging/credentials/use-shared', undefined, {})).status, 405);
  rmSync(join(shared, 'trello.env'));
  const missing = await call('POST', '/api/v1/flows/staging/credentials/use-shared', {});
  assert.equal(missing.status, 409);
  assert.equal(missing.json.error.code, 'shared_missing');
  assert.equal((await call('POST', '/api/v1/flows/staging/credentials/use-shared', {providers: ['jira']})).status, 202);
  assert.equal(calls.length, 3);
});
