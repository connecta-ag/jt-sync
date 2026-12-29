// VS5 alerts: settings (mask, mode 600, HTTPS, Jira and Trello refused), the test alert, and the 60-second check with
// an injected clock and fetch: pause, stale, hold and rate-limit triggers, deduplication across ticks and restarts,
// recovery on clear, the UTC day rollover of the request counters. No network.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Store } from '../../sync/store.ts';
import { ALERT_CONFIG_FILE, ALERT_STATE_FILE, AlertService, HOLD_RECOVERY_MS, maskWebhook, webhookRefusal, type AlertPayload } from '../server/alerts.ts';
import { setGlobalPause } from '../server/control.ts';
import { createHandler, type UiOptions } from '../server/http.ts';
import { seedFixture, TEST_JIRA_SITE, TEST_ORIGIN } from './seed.ts';

const HOOK = 'https://hooks.example.invalid/services/T000/B000/secret-hook-path';
const T0 = Date.parse('2026-11-30T23:50:00.000Z');

function setup(t: TestContext, options: {status?: number; throws?: boolean} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jt-sync-ui-vs5-alerts-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const seeded = seedFixture(root, T0);
  const clock = {now: T0};
  const sent: {url: string; init: RequestInit; payload: AlertPayload}[] = [], logs: string[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({url: String(url), init: init!, payload: JSON.parse(String(init!.body))});
    if (options.throws) throw new TypeError('fetch failed');
    return new Response(null, {status: options.status ?? 200});
  }) as typeof fetch;
  const source = {etcDir: seeded.etcDir, stateDir: seeded.stateDir, systemctl: false};
  const make = () => new AlertService({dir: seeded.stateDir, source, publicUrl: TEST_ORIGIN, fetch: fetchFn, now: () => clock.now, log: line => logs.push(line)});
  const store = (flow: string, work: (s: Store) => void) => { const s = new Store(join(seeded.stateDir, `${flow}.sqlite`)); try { work(s); } finally { s.close(); } };
  const take = () => sent.splice(0).map(item => item.payload);
  return {root, seeded, clock, sent, logs, source, make, store, take, fetchFn};
}
const counters = (day: string, rateLimited: number, serverErrors = 0) => [
  {provider: 'trello' as const, day, requestsSent: 10, rateLimited, failedConnections: 0, timeouts: 0, serverErrors, readRetries: 0, tokenRemainingMin: null, tokenMax: null}];

test('Webhook URLs: HTTPS only (localhost http in development), Jira and Trello never, masked', () => {
  assert.equal(webhookRefusal(HOOK), null);
  for (const url of [`${TEST_JIRA_SITE}/rest/api/3/issue`, 'https://API.TRELLO.COM/1/cards', 'https://trello.com/b/x', 'https://example.atlassian.net./hook',
    'http://example.atlassian.net/', 'https://atlassian.net/x'])
    assert.match(webhookRefusal(url, true)!, /never go to Jira or Trello/, url);
  assert.match(webhookRefusal('http://hooks.example.invalid/x')!, /must start with https/);
  assert.match(webhookRefusal('http://127.0.0.1:8788/hook')!, /must start with https/);
  assert.equal(webhookRefusal('http://127.0.0.1:8788/hook', true), null);
  assert.equal(webhookRefusal('http://localhost/hook', true), null);
  assert.match(webhookRefusal('http://example.invalid/hook', true)!, /http:\/\/ only for localhost/);
  for (const url of ['not a url', 'https://a.example/x\ny', 'ftp://example.invalid/x', '']) assert.ok(webhookRefusal(url, true), url);
  assert.equal(maskWebhook(HOOK), 'https://hooks.example.invalid/••••');
  assert.equal(maskWebhook('https://ntfy.example.invalid'), 'https://ntfy.example.invalid');
  assert.equal(maskWebhook('https://user:pw@ntfy.example.invalid/?t=1'), 'https://ntfy.example.invalid/••••');
});

test('Settings: saved mode 600 through a rename, URL kept when omitted, cleared with "", never returned', t => {
  const {seeded, make} = setup(t);
  const alerts = make(), file = join(seeded.stateDir, ALERT_CONFIG_FILE);
  assert.deepEqual(alerts.view(), {enabled: false, webhookUrlMasked: null, hasWebhookUrl: false, triggers: {pause: true, stale: true, hold: true, rateLimit: true}, lastDelivery: null});
  assert.throws(() => alerts.save({enabled: true}), /Enter a webhook URL/);
  const view = alerts.save({enabled: true, webhookUrl: ` ${HOOK} `, triggers: {hold: false}});
  assert.deepEqual(view, {enabled: true, webhookUrlMasked: 'https://hooks.example.invalid/••••', hasWebhookUrl: true, triggers: {pause: true, stale: true, hold: false, rateLimit: true}, lastDelivery: null});
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).webhookUrl, HOOK);
  assert.equal(alerts.save({triggers: {hold: true}}).hasWebhookUrl, true, 'Omitted webhookUrl keeps the saved one');
  assert.throws(() => alerts.save({webhookUrl: 'https://api.trello.com/1/webhooks'}), /never go to Jira or Trello/);
  assert.throws(() => alerts.save({webhookUrl: ''}), /Enter a webhook URL/, 'Clearing while enabled is refused');
  assert.deepEqual(alerts.save({enabled: false, webhookUrl: ''}), {enabled: false, webhookUrlMasked: null, hasWebhookUrl: false, triggers: {pause: true, stale: true, hold: true, rateLimit: true}, lastDelivery: null});
  for (const bad of [{enabled: 'yes'}, {webhookUrl: 5}, {triggers: {pause: 'on'}}, {triggers: {email: true}}, {triggers: []}, {smtp: 'x'}]) assert.throws(() => alerts.save(bad), JSON.stringify(bad));
  // A file edited by hand to point at Jira is ignored: alerts stay off and nothing is sent there.
  writeFileSync(file, JSON.stringify({enabled: true, webhookUrl: `${TEST_JIRA_SITE}/rest/api/3/issue`, triggers: {}}), {mode: 0o600});
  assert.deepEqual({...alerts.view(), triggers: undefined}, {enabled: false, webhookUrlMasked: null, hasWebhookUrl: false, triggers: undefined, lastDelivery: null});
});

test('HTTP: GET masks, PUT and POST test are CSRF guarded; the test alert reports the status; logs name the host only', async t => {
  const {root, seeded, make, sent, logs} = setup(t);
  const alerts = make();
  const options: UiOptions = {etcDir: seeded.etcDir, stateDir: seeded.stateDir, webDir: join(root, 'web'), systemctl: false, alerts};
  const server: Server = createServer(createHandler(options));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const good = {'content-type': 'application/json', origin: TEST_ORIGIN, 'sec-fetch-site': 'same-origin', 'x-remote-user': 'alice'};
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = good) => new Promise<{status: number; text: string}>((done, fail) => {
    const req = request({host: '127.0.0.1', port, path, method, headers}, res => { let text = ''; res.setEncoding('utf8'); res.on('data', c => text += c); res.on('end', () => done({status: res.statusCode!, text})); });
    req.on('error', fail); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  assert.equal((await call('POST', '/api/v1/alerts/test', {})).status, 400, 'No URL saved yet');
  assert.equal((await call('PUT', '/api/v1/alerts/config', {webhookUrl: HOOK, enabled: true}, {...good, origin: 'https://evil.example'})).status, 403);
  assert.equal((await call('PUT', '/api/v1/alerts/config', {webhookUrl: HOOK, enabled: true}, {...good, 'content-type': 'text/plain'})).status, 403);
  assert.equal((await call('PUT', '/api/v1/alerts/config', {webhookUrl: `${TEST_JIRA_SITE}/x`})).status, 400);
  const put = await call('PUT', '/api/v1/alerts/config', {webhookUrl: HOOK, enabled: true});
  assert.equal(put.status, 200);
  const get = await call('GET', '/api/v1/alerts/config', undefined, {});
  for (const text of [put.text, get.text]) assert.ok(!text.includes('secret-hook-path'), text);
  assert.equal((await call('POST', '/api/v1/alerts/test', {}, {...good, 'sec-fetch-site': 'cross-site'})).status, 403);
  assert.equal(sent.length, 0);
  const result = await call('POST', '/api/v1/alerts/test', {});
  assert.deepEqual(JSON.parse(result.text), {ok: true, status: 200});
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url, HOOK);
  assert.equal(sent[0]!.init.method, 'POST');
  assert.equal(sent[0]!.init.redirect, 'error');
  assert.equal(new Headers(sent[0]!.init.headers).get('content-type'), 'application/json');
  const {at, ...payload} = sent[0]!.payload;
  assert.deepEqual(payload, {event: 'test', severity: 'info', flow: null, trigger: 'test', summary: 'Test alert from JT Sync (sent by alice)', url: `${TEST_ORIGIN}/`, text: '[JT Sync] Test: Test alert from JT Sync (sent by alice)'});
  assert.ok(!Number.isNaN(Date.parse(at)));
  const view = JSON.parse((await call('GET', '/api/v1/alerts/config', undefined, {})).text);
  assert.deepEqual({...view.lastDelivery, at: undefined}, {at: undefined, event: 'test', trigger: 'test', flow: null, ok: true, status: 200, error: null, host: 'hooks.example.invalid'});
  assert.ok(logs.some(line => line === 'alert test test - to hooks.example.invalid: delivered (HTTP 200)'), logs.join('\n'));
  assert.ok(!logs.some(line => line.includes('secret-hook-path')));
  assert.equal((await call('DELETE', '/api/v1/alerts/config', undefined, good)).status, 405);
});

test('The test alert reports a refusing or unreachable webhook', async t => {
  const failing = setup(t, {status: 500}).make();
  failing.save({webhookUrl: HOOK});
  assert.deepEqual(await failing.sendTest(null), {ok: false, status: 500, error: 'The webhook answered HTTP 500'});
  const down = setup(t, {throws: true}).make();
  down.save({webhookUrl: HOOK});
  assert.deepEqual(await down.sendTest(null), {ok: false, status: null, error: 'No connection to the webhook (network, TLS or a redirect)'});
  assert.equal(down.lastDelivery?.ok, false);
});

test('Check: pause, stale and holds once each; no repeat on the next tick or after a restart; recovery when cleared', async t => {
  const {seeded, make, clock, store, take} = setup(t);
  const alerts = make();
  assert.equal(await alerts.tick(), 0, 'Disabled: nothing checked');
  alerts.save({webhookUrl: HOOK, enabled: true});
  clock.now = T0 + 30_000;
  assert.equal(await alerts.tick(), 3);
  const first = take();
  const byTrigger = Object.fromEntries(first.map(p => [p.trigger, p]));
  assert.deepEqual(first.map(p => `${p.event}:${p.trigger}:${p.flow}:${p.severity}`).sort(), ['alert:hold:demo:warning', 'alert:pause:mobile-app:warning', 'alert:stale:ops:critical']);
  assert.equal(byTrigger.pause!.summary, 'Flow mobile-app paused: Maintenance window; owner pause');
  assert.equal(byTrigger.pause!.url, `${TEST_ORIGIN}/flows/mobile-app`);
  assert.equal(byTrigger.stale!.summary, 'Flow ops: no completed cycle for 6 min (threshold 4 min)');
  assert.equal(byTrigger.hold!.summary, 'Flow demo: 3 new holds: DEMO-102 description; trello record bbbbbbbbbbbbbbbbbbbbbbb9 create; intake trello bbbbbbbbbbbbbbbbbbbbbbb9');
  assert.ok(!JSON.stringify(first).includes('Duplicate card'), 'No titles leave for the webhook');
  assert.equal(statSync(join(seeded.stateDir, ALERT_STATE_FILE)).mode & 0o777, 0o600);

  clock.now += 60_000;
  assert.equal(await alerts.tick(), 0, 'Deduplicated on the next tick');
  assert.equal(await make().tick(), 0, 'And after a restart of the UI service (state file)');

  // A flow resumed, a held field released, a new record hold: one recovery each and one alert for the new hold.
  store('mobile-app', s => s.resume('mobile-app'));
  const db = new DatabaseSync(join(seeded.stateDir, 'demo.sqlite'));
  db.prepare("UPDATE baselines SET held_reason=NULL WHERE field='description'").run();
  db.close();
  store('demo', s => s.hold('jira', '20002', 'status', 'Conflict'));
  clock.now += 60_000;
  assert.equal(await alerts.tick(), 2);
  // The released hold is not "resolved" yet: it stays away for HOLD_RECOVERY_MS first. A record hold of a pair is named by its issue key.
  assert.deepEqual(take().map(p => `${p.event}:${p.trigger}:${p.flow}:${p.severity}:${p.summary}`).sort(), [
    'alert:hold:demo:warning:Flow demo: 1 new hold: DEMO-102 status',
    'recovery:pause:mobile-app:info:Flow mobile-app: writes resumed'
  ]);
  // The stale flow completes a cycle again.
  store('ops', s => s.setCursor('ops', 'lastCycle', {id: 'o2', startedAt: new Date(clock.now - 2000).toISOString(), finishedAt: new Date(clock.now - 1000).toISOString(), status: 'complete'}));
  clock.now += 180_000;
  // By now demo's last cycle is old too (5.5 min), as is the resumed mobile-app's: both become stale while ops recovers.
  assert.deepEqual((await alerts.tick(), take()).map(p => `${p.event}:${p.trigger}:${p.flow}`).sort(), ['alert:stale:demo', 'alert:stale:mobile-app', 'recovery:stale:ops']);
  // Ten minutes after it was first seen missing, the released hold is reported as resolved, once.
  clock.now += HOLD_RECOVERY_MS - 180_000;
  await alerts.tick();
  assert.deepEqual(take().filter(p => p.trigger === 'hold').map(p => `${p.event}:${p.flow}:${p.summary}`), ['recovery:demo:Flow demo: 1 hold resolved']);
  clock.now += 60_000;
  await alerts.tick();
  assert.deepEqual(take().filter(p => p.trigger === 'hold'), []);
});

test('Check: a hold the engine clears and sets again is neither resolved nor new', async t => {
  const {make, clock, store, take, seeded} = setup(t);
  const alerts = make();
  alerts.save({webhookUrl: HOOK, enabled: true});
  clock.now = T0 + 30_000;
  await alerts.tick();
  take();
  for (let round = 0; round < 5; round++) {
    store('demo', s => s.clearHold('trello', 'bbbbbbbbbbbbbbbbbbbbbbb9', 'create'));
    clock.now += 60_000;
    await alerts.tick();
    store('demo', s => s.hold('trello', 'bbbbbbbbbbbbbbbbbbbbbbb9', 'create', 'Copy rule: a second card with the same title'));
    clock.now += 60_000;
    await alerts.tick();
    clock.now += 20 * 60_000;
    await alerts.tick();
  }
  assert.deepEqual(take().filter(p => p.trigger === 'hold'), [], 'No recovery and no new hold for a hold that only blinks');
  assert.ok(!readFileSync(join(seeded.stateDir, ALERT_STATE_FILE), 'utf8').includes('missingSince'), 'A hold that is back carries no pending recovery');
});

test('Check: the global pause alerts once without a flow; a failed delivery is retried; a switched-off trigger drops its keys', async t => {
  const {source, make, clock, take, seeded} = setup(t);
  const alerts = make();
  alerts.save({webhookUrl: HOOK, enabled: true, triggers: {stale: false, hold: false}});
  setGlobalPause(source, true, 'Incident', 'alice');
  clock.now = T0 + 30_000;
  await alerts.tick();
  assert.deepEqual(take().map(p => `${p.trigger}:${p.flow}:${p.url}:${p.summary}`).sort(), [
    `pause:mobile-app:${TEST_ORIGIN}/flows/mobile-app:Flow mobile-app paused: Maintenance window; owner pause`,
    `pause:null:${TEST_ORIGIN}/:Global pause: writes stopped on every flow (Incident (by alice))`]);
  // Delivery failures keep the condition unreported: the next tick sends it again.
  const failing = setup(t, {status: 503});
  const retry = failing.make();
  retry.save({webhookUrl: HOOK, enabled: true, triggers: {stale: false, hold: false}});
  failing.clock.now = T0 + 30_000;
  assert.equal(await retry.tick(), 0);
  assert.equal(failing.take().length, 1);
  assert.equal(await retry.tick(), 0);
  assert.equal(failing.take().length, 1, 'Sent again');
  // Switching the pause trigger off forgets its keys silently; on again, the pauses are reported afresh.
  alerts.save({triggers: {pause: false}});
  clock.now += 60_000;
  assert.equal(await alerts.tick(), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(seeded.stateDir, ALERT_STATE_FILE), 'utf8')).active, {});
  alerts.save({triggers: {pause: true}});
  clock.now += 60_000;
  assert.equal(await alerts.tick(), 2);
});

test('Check: a burst of 5 HTTP 429 or 5 server errors within 10 minutes, across the UTC day boundary; recovery after the window', async t => {
  const {make, clock, store, take} = setup(t);
  const alerts = make();
  alerts.save({webhookUrl: HOOK, enabled: true, triggers: {pause: false, stale: false, hold: false}});
  const day1 = '2026-11-30', day2 = '2026-12-01';
  // The seed already counted 2 × 429 today for demo: the first tick is the baseline, never a burst.
  clock.now = T0 + 60_000;
  assert.equal(await alerts.tick(), 0);
  store('demo', s => s.addRequestCounters(counters(day1, 3)));
  clock.now += 60_000;
  assert.equal(await alerts.tick(), 0, '3 new 429: below the threshold');
  // 23:59 → 00:00 UTC: the new day's counters start at 0; 2 more 429 make 5 within 10 minutes.
  const midnight = Date.parse('2026-12-01T00:00:00.000Z');
  while (clock.now + 60_000 < midnight) { clock.now += 60_000; assert.equal(await alerts.tick(), 0); }
  clock.now = midnight + 30_000;
  store('demo', s => s.addRequestCounters(counters(day2, 2)));
  assert.equal(await alerts.tick(), 1);
  const [burst] = take();
  assert.deepEqual({...burst, at: undefined}, {event: 'alert', severity: 'warning', flow: 'demo', trigger: 'rateLimit', at: undefined,
    summary: 'Flow demo: 5 HTTP 429 and 0 server errors or timeouts in the last 10 minutes', url: `${TEST_ORIGIN}/flows/demo`,
    text: `[JT Sync] Warning: Flow demo: 5 HTTP 429 and 0 server errors or timeouts in the last 10 minutes ${TEST_ORIGIN}/flows/demo`});
  clock.now += 60_000;
  assert.equal(await alerts.tick(), 0, 'Still 5 within the window: reported once');
  clock.now += 60_000;
  assert.equal(await alerts.tick(), 1, 'The three 429 of 23:52 left the 10-minute window');
  assert.deepEqual(take().map(p => `${p.event}:${p.flow}:${p.severity}:${p.summary}`), ['recovery:demo:info:Flow demo: no rate-limit or error burst in the last 10 minutes']);
  // Server errors and timeouts count the same way.
  store('ops', s => s.addRequestCounters(counters(day2, 0, 5)));
  clock.now += 60_000;
  assert.equal(await alerts.tick(), 1);
  assert.match(take()[0]!.summary, /^Flow ops: 0 HTTP 429 and 5 server errors or timeouts/);
  // A restarted UI keeps the burst key and sends no recovery before 10 minutes of fresh samples.
  const restarted = make();
  clock.now += 60_000;
  assert.equal(await restarted.tick(), 0);
  for (let i = 0; i < 10; i++) { clock.now += 60_000; await restarted.tick(); }
  assert.deepEqual(take().map(p => `${p.event}:${p.flow}`), ['recovery:ops']);
});

test('Webhook validation refuses credentials-in-URL and production loopback; transient state errors do not flap pauses, holds or bursts', async t => {
  const {make, seeded, clock, store, take} = setup(t);
  const alerts = make();
  for (const bad of ['https://user:pass@hooks.example.test/x', 'https://127.0.0.1/hook', 'https://localhost/hook', 'https://169.254.169.254/latest']) {
    assert.throws(() => alerts.save({webhookUrl: bad, enabled: true}), /username or password|local or link-local/);
  }
  alerts.save({webhookUrl: HOOK, enabled: true});
  clock.now = T0 + 60_000;
  store('ops', s => { s.pause('ops', 'maintenance'); s.addRequestCounters(counters('2026-11-30', 6)); });
  assert.ok((await alerts.tick()) >= 2); // pause + holds reported (baseline 6 x 429 not a burst)
  const initial = take();
  assert.ok(initial.some(p => p.trigger === 'pause' && p.flow === 'ops'));
  // Temporarily make ops.sqlite unreadable (corrupt bytes): triggers stale/error alert, MUST NOT recover pause/hold or reset 429 baseline.
  const opsPath = join(seeded.stateDir, 'ops.sqlite');
  const backup = readFileSync(opsPath);
  writeFileSync(opsPath, 'corrupt');
  clock.now += 60_000;
  assert.equal(await alerts.tick(), 1);
  const [errAlert] = take();
  assert.equal(errAlert!.trigger, 'stale');
  assert.equal(errAlert!.flow, 'ops');
  assert.equal(errAlert!.event, 'alert');
  // Restore ops.sqlite: recovers stale/error ONLY — no re-alert on pause/holds and no false 429 burst!
  writeFileSync(opsPath, backup);
  clock.now += 60_000;
  assert.equal(await alerts.tick(), 1);
  const [recAlert] = take();
  assert.deepEqual([recAlert!.event, recAlert!.trigger, recAlert!.flow], ['recovery', 'stale', 'ops']);
});
