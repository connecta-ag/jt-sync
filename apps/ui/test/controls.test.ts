// VS2 server: pause and resume through Store (also while an engine holds its lock), the global pause, the CSRF
// guard, the job runner with an injected transport, the Unix socket transport and the reactivation checks.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { adoptionSuspension, archivedSuspension } from '../../sync/gate.ts';
import { Store } from '../../sync/store.ts';
import type { FlowDetail, Job, JobAccepted, JobsResponse, PauseAllResponse, PauseResponse } from '../server/api-types.ts';
import { ADOPTION_SUSPENSION, ARCHIVED_SUSPENSION, suspensionReactivation, suspensionReason } from '../server/flows.ts';
import { createHandler, type UiOptions } from '../server/http.ts';
import { JobStore, socketTransport, type ActionRequest, type ActionTransport } from '../server/jobs.ts';
import { seedFixture, TEST_ORIGIN } from './seed.ts';

const ORIGIN = TEST_ORIGIN;
const good = {'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin'};

/** A transport the test drives: each request waits until the test answers it. */
function scripted() {
  const calls: {request: ActionRequest; send: (line: object | string) => void; close: () => void; fail: (error: Error) => void}[] = [];
  const transport: ActionTransport = (req, onData) => new Promise((resolve, reject) => {
    calls.push({request: req, send: line => onData(typeof line === 'string' ? line : JSON.stringify(line) + '\n'), close: resolve, fail: reject});
  });
  return {transport, calls};
}

async function start(t: TestContext, patch: Partial<UiOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jt-sync-ui-vs2-'));
  const seeded = seedFixture(root);
  const fake = scripted();
  const options: UiOptions = {etcDir: seeded.etcDir, stateDir: seeded.stateDir, webDir: join(root, 'web'), systemctl: false, now: () => seeded.now,
    jobs: new JobStore(fake.transport), ...patch};
  const server: Server = createServer(createHandler(options));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.close(); rmSync(root, {recursive: true, force: true}); });
  const port = (server.address() as AddressInfo).port;
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = good) =>
    new Promise<{status: number; json: any}>((done, fail) => {
      const req = request({host: '127.0.0.1', port, path, method, headers}, res => {
        let text = ''; res.setEncoding('utf8'); res.on('data', chunk => text += chunk);
        res.on('end', () => { try { done({status: res.statusCode!, json: JSON.parse(text)}); } catch { done({status: res.statusCode!, json: text}); } });
      });
      req.on('error', fail);
      req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
  const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) => call('POST', path, body, {...good, ...headers});
  const get = (path: string) => call('GET', path, undefined, {});
  const pauseRows = (flow: string) => {
    const store = new Store(join(seeded.stateDir, `${flow}.sqlite`));
    try { return store.pauseState() as {flow: string; paused: number; reason: string | null}[]; } finally { store.close(); }
  };
  return {root, seeded, fake, call, post, get, pauseRows};
}
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 200 && !(await check()); i++) await new Promise(done => setTimeout(done, 5)); };

test('Flow pause and resume: the flow row with the operator, the global row untouched, while the engine holds its lock', async t => {
  const {post, get, pauseRows, seeded} = await start(t);
  // A running engine owns the process lock (sidecar); pause and resume never need it.
  const engine = new Store(join(seeded.stateDir, 'demo.sqlite'));
  engine.acquireLock();
  t.after(() => engine.close());
  const paused = await post('/api/v1/flows/demo/pause', {reason: '  Customer\nasked   '}, {'x-remote-user': 'alice'});
  assert.equal(paused.status, 200, JSON.stringify(paused.json));
  assert.deepEqual((paused.json as PauseResponse).pause, [{scope: 'demo', reason: 'Customer asked (by alice)'}]);
  assert.equal(engine.pauseReason('demo'), 'demo: Customer asked (by alice)', 'The engine sees the pause before its next write');
  const detail = (await get('/api/v1/flows/demo')).json as FlowDetail;
  assert.equal(detail.summary.health, 'paused');
  // Default reason without operator; a long reason is cut at 200 characters.
  assert.deepEqual((await post('/api/v1/flows/demo/pause')).json.pause, [{scope: 'demo', reason: 'Operator pause from the web UI'}]);
  assert.equal((await post('/api/v1/flows/demo/pause', {reason: 'x'.repeat(500)})).json.pause[0].reason.length, 200);

  // A global pause stays when the flow is resumed.
  assert.equal((await post('/api/v1/pause-all', {reason: 'incident'})).status, 200);
  const resumed = await post('/api/v1/flows/demo/resume');
  assert.equal(resumed.status, 200);
  assert.deepEqual((resumed.json as PauseResponse).pause, [{scope: '*', reason: 'incident'}]);
  assert.deepEqual(pauseRows('demo').map(row => [row.flow, row.paused]), [['*', 1], ['demo', 0]]);
  assert.equal(engine.pauseReason('demo'), '*: incident');
});

test('Pause refuses a flow that never ran (no state file is created) and unknown flows', async t => {
  const {post, seeded} = await start(t);
  const staging = await post('/api/v1/flows/staging/pause', {reason: 'x'});
  assert.equal(staging.status, 409);
  assert.equal(staging.json.error.code, 'state_missing');
  assert.ok(!existsSync(join(seeded.stateDir, 'staging.sqlite')));
  for (const path of ['/api/v1/flows/nope/pause', '/api/v1/flows/soak/pause', '/api/v1/flows/Bad_Name/resume', '/api/v1/flows/demo/other', '/api/v1/nothing'])
    assert.equal((await post(path)).status, 404, path);
  assert.equal((await post('/api/v1/flows/demo/pause', 'not json')).status, 400);
  assert.equal((await post('/api/v1/flows/demo/pause', [1])).status, 400);
  assert.equal((await post('/api/v1/flows/demo/pause', {reason: 'y'.repeat(20_000)})).status, 400, 'Body larger than 16 KiB');
});

test('Pause all writes * to every flow with state and keeps a loop breaker reason; resume all clears only *', async t => {
  const {post, pauseRows, seeded} = await start(t);
  const all = await post('/api/v1/pause-all', {reason: 'Incident'}, {'x-remote-user': 'ops<script>'});
  assert.equal(all.status, 200);
  const result = all.json as PauseAllResponse;
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'Incident (by opsscript)');
  assert.deepEqual(result.results.map(r => [r.flow, r.ok, r.skipped]), [['demo', true, false], ['mobile-app', true, false], ['ops', true, false], ['staging', true, true]]);
  assert.ok(!existsSync(join(seeded.stateDir, 'staging.sqlite')), 'A flow that never ran gets no state file');
  // mobile-app carries its own pause (as a loop breaker would): both rows, its reason unchanged.
  assert.deepEqual(pauseRows('mobile-app').map(row => [row.flow, row.paused, row.reason]), [['*', 1, 'Incident (by opsscript)'], ['mobile-app', 1, 'Maintenance window; owner pause']]);
  for (const flow of ['demo', 'ops']) assert.deepEqual(pauseRows(flow).filter(row => row.paused).map(row => row.flow), ['*']);

  const resumed = await post('/api/v1/resume-all');
  assert.equal(resumed.status, 200);
  assert.equal((resumed.json as PauseAllResponse).ok, true);
  assert.deepEqual(pauseRows('mobile-app').filter(row => row.paused).map(row => [row.flow, row.reason]), [['mobile-app', 'Maintenance window; owner pause']]);
  for (const flow of ['demo', 'ops']) assert.deepEqual(pauseRows(flow).filter(row => row.paused), []);
});

test('Pause all reports a flow it cannot write and still pauses the others', async t => {
  const {post, root} = await start(t);
  const {writeFileSync} = await import('node:fs');
  writeFileSync(join(root, 'state', 'ops.sqlite'), 'not a sqlite file');
  const all = (await post('/api/v1/pause-all')).json as PauseAllResponse;
  assert.equal(all.ok, false);
  const ops = all.results.find(r => r.flow === 'ops')!;
  assert.equal(ops.ok, false);
  assert.ok(!ops.message.includes(root), 'No host path in the message');
  assert.ok(all.results.find(r => r.flow === 'demo')!.ok);
});

test('CSRF guard: JSON content type, our Origin and same-origin Sec-Fetch-Site on every write', async t => {
  const {call, post} = await start(t);
  const refused = async (headers: Record<string, string>, label: string) => {
    const res = await call('POST', '/api/v1/flows/demo/pause', {reason: 'x'}, headers);
    assert.equal(res.status, 403, label);
    assert.equal(res.json.error.code, 'csrf', label);
  };
  await refused({origin: ORIGIN}, 'no content type');
  await refused({...good, 'content-type': 'text/plain'}, 'text/plain (a form could send it)');
  await refused({...good, 'content-type': 'application/x-www-form-urlencoded'}, 'form');
  await refused({...good, origin: 'https://evil.example'}, 'foreign origin');
  await refused({...good, origin: 'null'}, 'opaque origin');
  await refused({...good, origin: 'http://localhost:5173'}, 'localhost outside development');
  await refused({...good, 'sec-fetch-site': 'cross-site'}, 'cross-site');
  await refused({...good, 'sec-fetch-site': 'same-site'}, 'same-site');
  await refused({...good, origin: 'https://jt-sync.example.com.evil.example'}, 'origin prefix');
  assert.equal((await call('DELETE', '/api/v1/flows/demo/pause', undefined, {'content-type': 'text/plain', origin: 'https://evil.example'})).status, 403);
  assert.equal((await call('PUT', '/api/v1/flows/demo/pause', {}, good)).status, 405);
  // Accepted: same origin; no Origin and no Sec-Fetch-Site (curl); Sec-Fetch-Site none; charset.
  assert.equal((await post('/api/v1/flows/demo/resume')).status, 200);
  assert.equal((await call('POST', '/api/v1/flows/demo/resume', {}, {'content-type': 'application/json'})).status, 200);
  assert.equal((await call('POST', '/api/v1/flows/demo/resume', {}, {'content-type': 'application/json; charset=utf-8', 'sec-fetch-site': 'none'})).status, 200);
});

test('CSRF guard: development accepts localhost origins; JT_SYNC_UI_ORIGIN replaces instance.publicUrl', async t => {
  const dev = await start(t, {allowLocalOrigins: true});
  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:8787', 'http://localhost'])
    assert.equal((await dev.post('/api/v1/flows/demo/resume', {}, {origin})).status, 200, origin);
  assert.equal((await dev.post('/api/v1/flows/demo/resume', {}, {origin: 'http://localhost.evil.example'})).status, 403);
  const other = await start(t, {origins: ['https://ops.example']});
  assert.equal((await other.post('/api/v1/flows/demo/resume', {}, {origin: 'https://ops.example'})).status, 200);
  assert.equal((await other.post('/api/v1/flows/demo/resume', {}, {origin: ORIGIN})).status, 403);
});

test('Jobs: 202 at once, 409 while the flow has a running job, redacted log lines, terminal states and the job list', async t => {
  const {post, get, fake} = await start(t);
  const started = await post('/api/v1/flows/mobile-app/stop', {}, {'x-remote-user': 'alice'});
  assert.equal(started.status, 202);
  const {jobId} = started.json as JobAccepted;
  assert.deepEqual(fake.calls[0]!.request, {action: 'stop', flow: 'mobile-app', operator: 'alice'});
  const conflict = await post('/api/v1/flows/mobile-app/start');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, 'job_running');
  assert.equal(conflict.json.error.details.jobId, jobId);
  assert.equal(fake.calls.length, 1, 'The conflicting request reached no helper');
  // Another flow is independent.
  assert.equal((await post('/api/v1/flows/ops/start')).status, 202);

  const call = fake.calls[0]!;
  call.send({type: 'log', line: 'stopping jt-sync-engine@mobile-app.service'});
  call.send('{"type":"log","line":"GET https://api.trello.com/1/cards?key=K123&token=T456 failed"}\n{"type":"log","li');
  call.send('ne":"Authorization: Basic c2VjcmV0"}\nplain text line\n');
  await until(async () => ((await get(`/api/v1/jobs/${jobId}`)).json as Job).logs.length === 4);
  let job = (await get(`/api/v1/jobs/${jobId}`)).json as Job;
  assert.equal(job.status, 'running');
  assert.deepEqual(job.logs, ['stopping jt-sync-engine@mobile-app.service', 'GET https://api.trello.com/1/cards?[redacted] failed', 'Authorization: [redacted]', 'plain text line']);
  assert.ok(!JSON.stringify(job).includes('T456') && !JSON.stringify(job).includes('c2VjcmV0'));
  call.send({type: 'done', ok: true, exitCode: 0, message: 'flow mobile-app stopped'});
  call.close();
  await until(async () => ((await get(`/api/v1/jobs/${jobId}`)).json as Job).status !== 'running');
  job = (await get(`/api/v1/jobs/${jobId}`)).json as Job;
  assert.equal(job.status, 'succeeded');
  assert.equal(job.exitCode, 0);
  assert.equal(job.operator, 'alice');
  assert.ok(job.finishedAt && job.logs.at(-1) === 'flow mobile-app stopped');
  // Free again; a failed action, a helper that closes without a result and an unreachable helper all fail.
  assert.equal((await post('/api/v1/flows/mobile-app/start')).status, 202);
  fake.calls[2]!.send({type: 'done', ok: false, exitCode: 4, message: 'start of flow mobile-app FAILED'}); fake.calls[2]!.close();
  const third = (await post('/api/v1/flows/staging/start')).json as JobAccepted;
  fake.calls[3]!.close();
  const fourth = (await post('/api/v1/flows/demo/stop')).json as JobAccepted;
  fake.calls[4]!.fail(new Error('The action helper is not available (jt-sync-ui-action.socket not running)'));
  await until(async () => ((await get('/api/v1/jobs?limit=100')).json as JobsResponse).jobs.filter(j => j.status === 'running').length === 1);
  const list = ((await get('/api/v1/jobs')).json as JobsResponse).jobs;
  assert.deepEqual(list.map(j => [j.flow, j.action, j.status]), [['demo', 'stop', 'failed'], ['staging', 'start', 'failed'], ['mobile-app', 'start', 'failed'], ['ops', 'start', 'running'], ['mobile-app', 'stop', 'succeeded']]);
  assert.equal(list[2]!.exitCode, 4);
  assert.equal(list[2]!.error, 'start of flow mobile-app FAILED');
  assert.equal(list.find(j => j.id === third.jobId)!.error, 'The action helper closed the connection without a result');
  assert.match(list.find(j => j.id === fourth.jobId)!.error!, /not available/);
  assert.deepEqual(((await get('/api/v1/jobs?flow=mobile-app&limit=1')).json as JobsResponse).jobs.map(j => j.action), ['start']);
  for (const path of ['/api/v1/jobs?limit=0', '/api/v1/jobs?limit=101', '/api/v1/jobs?flow=Bad_Name']) assert.equal((await get(path)).status, 400, path);
  assert.equal((await get('/api/v1/jobs/nope')).status, 404);
  assert.equal((await post('/api/v1/flows/nope/start')).status, 404);
});

test('Job store keeps the last 100 jobs and drops output beyond 2000 lines', async () => {
  const transport: ActionTransport = async (_request, onData) => {
    onData(Array.from({length: 2100}, (_, i) => JSON.stringify({type: 'log', line: `line ${i}`})).join('\n') + '\n');
    onData(JSON.stringify({type: 'done', ok: true, exitCode: 0, message: 'ok'}) + '\n');
  };
  const store = new JobStore(transport);
  const first = store.start({action: 'start', flow: 'f0', operator: null});
  for (let i = 1; i < 120; i++) store.start({action: 'start', flow: `f${i}`, operator: null});
  await new Promise(done => setTimeout(done, 20));
  assert.equal(store.list(null, 1000).length, 100);
  assert.equal(store.get(first.id), undefined);
  const last = store.list(null, 1)[0]!;
  assert.equal(last.flow, 'f119');
  assert.equal(last.logs.length, 2001);
  assert.equal(last.logs.at(-1), '… further output dropped');
});

test('suspensionReactivation: the adoption note only for the adoption suspension or an adoption hold; archived pairs their own', () => {
  const adoption = suspensionReactivation(ADOPTION_SUSPENSION, false);
  assert.equal(adoption.reactivable, false);
  assert.match(adoption.reactivateNote!, /^Adoption not complete/);
  assert.match(suspensionReactivation(null, true).reactivateNote!, /^Adoption not complete/);
  assert.match(suspensionReactivation(ARCHIVED_SUSPENSION, true).reactivateNote!, /^Adoption not complete/, 'an adoption hold wins');
  const archived = suspensionReactivation(ARCHIVED_SUSPENSION, false);
  assert.equal(archived.reactivable, false);
  assert.equal(archived.reactivateNote, 'To sync it again, reopen the card and use Complete adoption on this page; reactivate does not release it');
  assert.equal(suspensionReason(ARCHIVED_SUSPENSION), 'Card archived when the board was taken over: nothing is synced for it');
  assert.deepEqual(suspensionReactivation('Card deleted in Trello', false), {reactivable: true, reactivateNote: null});
  assert.deepEqual(suspensionReactivation(null, false), {reactivable: true, reactivateNote: null});
  assert.equal(suspensionReason('Card deleted in Trello'), 'Card deleted in Trello');
});

test('Reactivate: only reactivable pairs of the flow; incomplete adoptions and archived suspensions are refused', async t => {
  assert.deepEqual([ADOPTION_SUSPENSION, ARCHIVED_SUSPENSION], [adoptionSuspension, archivedSuspension], 'The UI copies match gate.ts');
  const {post, get, fake, seeded} = await start(t);
  const demo = new Store(join(seeded.stateDir, 'demo.sqlite'));
  const adopted = demo.addPair('demo', 'eeeeeeeeeeeeeeeeeeeeeee1', '29001');
  demo.suspend(adopted.id, adoptionSuspension);
  const archived = demo.addPair('demo', 'eeeeeeeeeeeeeeeeeeeeeee2', '29002');
  demo.suspend(archived.id, archivedSuspension);
  const held = demo.addPair('demo', 'eeeeeeeeeeeeeeeeeeeeeee3', '29003');
  demo.hold('trello', 'eeeeeeeeeeeeeeeeeeeeeee3', 'adoption', 'Adoption footer not yet replaced');
  demo.close();
  const detail = (await get('/api/v1/flows/demo')).json as FlowDetail;
  const suspended = Object.fromEntries(detail.suspendedPairs.map(p => [p.pairId, p.reactivable]));
  assert.deepEqual(suspended, {3: true, [adopted.id]: false, [archived.id]: false});
  assert.match(detail.suspendedPairs.find(p => p.pairId === adopted.id)!.reactivateNote!, /adopt-apply/);
  const archivedRow = detail.suspendedPairs.find(p => p.pairId === archived.id)!;
  assert.doesNotMatch(`${archivedRow.reason} ${archivedRow.reactivateNote}`, /adopt-apply|Adoption not complete/);
  assert.deepEqual(detail.heldFields.map(h => [h.pairId, h.reactivable]), [[2, true]]);
  assert.deepEqual(detail.recordHolds.map(h => [h.recordId, h.field, h.pairId, h.reactivable]).sort(),
    [['bbbbbbbbbbbbbbbbbbbbbbb9', 'create', null, false], ['eeeeeeeeeeeeeeeeeeeeeee3', 'adoption', held.id, false]]);

  for (const pair of [adopted.id, archived.id, held.id, 999]) {
    const res = await post(`/api/v1/flows/demo/pairs/${pair}/reactivate`);
    assert.equal(res.status, 409, String(pair));
    assert.equal(res.json.error.code, 'not_reactivable');
  }
  // Pair 3 belongs to demo; ops's own state file does not know it.
  assert.equal((await post('/api/v1/flows/ops/pairs/3/reactivate')).status, 409);
  for (const bad of ['0', 'abc', '1e3', '1234567890']) assert.equal((await post(`/api/v1/flows/demo/pairs/${bad}/reactivate`)).status, 400, bad);
  assert.equal(fake.calls.length, 0);
  const ok = await post('/api/v1/flows/demo/pairs/3/reactivate', {}, {'x-remote-user': 'alice'});
  assert.equal(ok.status, 202);
  assert.deepEqual(fake.calls[0]!.request, {action: 'reactivate', flow: 'demo', operator: 'alice', pairId: 3});
  assert.equal((ok.json as JobAccepted).job.pairId, 3);
});

test('Without a job store host actions answer 503, the job list is empty and a job id is not found', async t => {
  const {post, get} = await start(t, {jobs: undefined});
  assert.equal((await post('/api/v1/flows/demo/start')).status, 503);
  assert.deepEqual((await get('/api/v1/jobs')).json, {jobs: []});
  const one = await get('/api/v1/jobs/00000000-0000-4000-8000-000000000000');
  assert.equal(one.status, 404);
  assert.equal(one.json.error.code, 'job_not_found');
});

test('Comment and create holds of a pair are not reactivable: reactivate.ts never clears them', async t => {
  const {get, seeded} = await start(t);
  const demo = new Store(join(seeded.stateDir, 'demo.sqlite'));
  const pair = demo.addPair('demo', 'fffffffffffffffffffffff1', '29101');
  demo.hold('jira', '29101', 'comments', 'Comment outcome unknown; searching for the existing copy, no resend');
  demo.hold('trello', 'fffffffffffffffffffffff1', 'create', 'Create outcome unknown');
  demo.close();
  const detail = (await get('/api/v1/flows/demo')).json as FlowDetail;
  const holds = detail.recordHolds.filter(h => h.pairId === pair.id);
  assert.deepEqual(holds.map(h => [h.field, h.reactivable]).sort(), [['comments', false], ['create', false]]);
  for (const hold of holds) assert.match(hold.reactivateNote!, /not released by reactivate/);
});

test('JobStore keeps the helper result when the socket fails on teardown, and sets status with finishedAt', async () => {
  let fail: (error: Error) => void = () => {};
  const store = new JobStore((_req, onData) => new Promise<void>((_resolve, reject) => {
    fail = reject;
    onData(JSON.stringify({type: 'log', line: 'host lock held'}) + '\n' + JSON.stringify({type: 'done', ok: true, exitCode: 0, message: 'flow mobile-app stopped'}) + '\n');
  }));
  const job = store.start({action: 'stop', flow: 'mobile-app', operator: 'alice'});
  await until(() => job.logs.length === 2);
  assert.deepEqual([job.status, job.finishedAt], ['running', null], 'The result waits until the transport settles');
  fail(Object.assign(new Error('read ECONNRESET'), {code: 'ECONNRESET'}));
  await until(() => job.status !== 'running');
  assert.deepEqual([job.status, job.exitCode, job.error], ['succeeded', 0, null]);
  assert.ok(job.finishedAt);
  // Without a result the transport error is the job's error.
  const lost = new JobStore(() => Promise.reject(new Error('read ECONNRESET'))).start({action: 'start', flow: 'mobile-app', operator: null});
  await until(() => lost.status !== 'running');
  assert.deepEqual([lost.status, lost.exitCode, lost.error], ['failed', null, 'read ECONNRESET']);
  assert.ok(lost.finishedAt);
});

test('Socket transport: one JSON request line, then NDJSON progress until the helper closes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-ui-sock-'));
  const path = join(dir, 'action.sock');
  let received = '';
  const helper = createNetServer(socket => {
    socket.setEncoding('utf8');
    socket.on('data', chunk => received += chunk);
    socket.on('end', () => {
      socket.write(JSON.stringify({type: 'log', line: 'host lock held'}) + '\n');
      socket.end(JSON.stringify({type: 'done', ok: true, exitCode: 0, message: 'flow mobile-app started, first cycle complete'}) + '\n');
    });
  });
  await new Promise<void>(done => helper.listen(path, done));
  t.after(() => { helper.close(); rmSync(dir, {recursive: true, force: true}); });
  const store = new JobStore(socketTransport(path));
  const job = store.start({action: 'start', flow: 'mobile-app', operator: 'alice'});
  await until(() => job.status !== 'running');
  assert.equal(job.status, 'succeeded', job.error ?? '');
  assert.deepEqual(job.logs, ['host lock held', 'flow mobile-app started, first cycle complete']);
  assert.deepEqual(JSON.parse(received), {action: 'start', flow: 'mobile-app', operator: 'alice'});
  assert.ok(received.endsWith('\n'));
  const missing = new JobStore(socketTransport(join(dir, 'missing.sock'))).start({action: 'stop', flow: 'mobile-app', operator: null});
  await until(() => missing.status !== 'running');
  assert.equal(missing.status, 'failed');
  assert.equal(missing.error, 'The action helper is not available (jt-sync-ui-action.socket not running)');
});

test('Identity: GET /api/v1/me reports operator and validates proxy sign-out URLs only in proxy mode', async t => {
  const proxy = await start(t, {auth: {mode: 'proxy'}});
  const signOut = '/oauth2/sign_out?rd=https%3A%2F%2Flogin.example.org%2Flogout';
  assert.deepEqual((await proxy.call('GET', '/api/v1/me', undefined, {'x-remote-user': 'alice@example.org', 'x-sign-out-url': signOut})).json,
    {operator: 'alice@example.org', signOutUrl: signOut});
  assert.deepEqual((await proxy.call('GET', '/api/v1/me', undefined, {'x-remote-user': 'alice'})).json, {operator: 'alice', signOutUrl: null});
  for (const bad of ['https://evil.example/oauth2/sign_out', '//evil.example/oauth2/sign_out', '/oauth2/sign_out?rd=javascript:alert(1)', '/flows/new', '/oauth2/sign_out"onclick']) {
    assert.equal((await proxy.call('GET', '/api/v1/me', undefined, {'x-remote-user': 'alice', 'x-sign-out-url': bad})).json.signOutUrl, null, bad);
  }
  // Missing operator header in proxy mode is rejected with 401.
  assert.equal((await proxy.call('GET', '/api/v1/me', undefined, {})).status, 401);

  // Without proxy mode, X-Sign-Out-Url is never trusted.
  const none = await start(t);
  assert.deepEqual((await none.call('GET', '/api/v1/me', undefined, {'x-remote-user': 'alice', 'x-sign-out-url': signOut})).json,
    {operator: 'alice', signOutUrl: null});
});
