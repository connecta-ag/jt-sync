import assert from 'node:assert/strict';
import test from 'node:test';
import {Http} from '../http.ts';
import {Store} from '../store.ts';
import {Engine} from '../engine.ts';
import {JiraClient} from '../clients/jira.ts';
import {TrelloClient} from '../clients/trello.ts';
import {fixture, json} from './fixture.ts';

const headers = (remaining: number) => ({'x-rate-limit-api-token-remaining': String(remaining), 'x-rate-limit-api-token-max': '100'});

test('Daily counters stay in memory until flushed, add one row per provider/day and preserve daily and cycle token lows', async t => {
  const f = fixture(t), day = new Date().toISOString().slice(0, 10);
  let time = Date.parse(day + 'T12:00:00Z'), calls = 0, flushes = 0;
  const http = new Http('trello', {key: 'secret-key', token: 'secret-token'}, {
    now: () => time, sleep: async ms => {time += ms;},
    fetch: async () => ++calls === 1 ? json({}, 429, {...headers(19), 'Retry-After': '2'}) : calls === 2 ? json({}, 502, headers(30)) : json({}, 200, headers(calls === 3 ? 25 : 80))
  });
  const flush = () => http.flushCounters(rows => {flushes++; f.store.addRequestCounters(rows);});
  await http.read('/1/members/me');
  assert.deepEqual(f.store.requestCounters(), []);
  flush(); flush();
  assert.equal(flushes, 1);
  assert.deepEqual(f.store.requestCounters(day).map(row => ({...row})), [{provider: 'trello', day, requestsSent: 3, rateLimited: 1, failedConnections: 0, timeouts: 0, serverErrors: 1, readRetries: 2, tokenRemainingMin: 19, tokenMax: 100, cycleTokenRemainingMin: 19}]);
  await http.read('/1/members/me'); flush();
  const rows = f.store.requestCounters(day);
  assert.equal(rows.length, 1); assert.equal(rows[0].requestsSent, 4);
  assert.equal(rows[0].tokenRemainingMin, 19); assert.equal(rows[0].cycleTokenRemainingMin, 80);
  assert.deepEqual((f.store.status(f.config.flow) as {requestCounters: unknown}).requestCounters, rows);
  assert.doesNotMatch(JSON.stringify(rows), /secret|https:|\/1\/|key=|token=/);
  const reopened = new Store(f.config.stateFile);
  try {assert.deepEqual(reopened.requestCounters(day), rows);} finally {reopened.close();}
});

test('Counters separate failed connections, timeouts and UTC days', async t => {
  const f = fixture(t);
  let time = Date.parse('2026-11-13T23:59:59.900Z'), calls = 0;
  const http = new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: 'https://example.atlassian.net',
    now: () => time, sleep: async ms => {time += ms;},
    fetch: async () => {calls++; if (calls === 1) throw new TypeError('secret'); if (calls === 2) throw new DOMException('secret', 'TimeoutError'); return json({});}
  });
  await http.read('/rest/api/3/myself'); http.flushCounters(rows => f.store.addRequestCounters(rows));
  const [first, next] = f.store.requestCounters();
  assert.equal(first.day, '2026-11-13'); assert.equal(first.requestsSent, 1); assert.equal(first.failedConnections, 1); assert.equal(first.readRetries, 1);
  assert.equal(next.day, '2026-11-14'); assert.equal(next.requestsSent, 2); assert.equal(next.timeouts, 1); assert.equal(next.readRetries, 1);
  assert.equal(next.failedConnections, 0); assert.equal(next.tokenRemainingMin, null);
});

test('Response-body transport failures count once and invalid JSON is not a connection failure', async t => {
  const f = fixture(t); let time = 0, calls = 0;
  const http = new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: 'https://example.atlassian.net',
    now: () => time, sleep: async ms => {time += ms;},
    fetch: async () => ++calls === 1 ? new Response(new ReadableStream({start(c) {c.error(new TypeError('secret'));}})) : json({})
  });
  await http.read('/rest/api/3/myself'); http.flushCounters(rows => f.store.addRequestCounters(rows));
  assert.equal(f.store.requestCounters()[0].failedConnections, 1);
  assert.equal(f.store.requestCounters()[0].requestsSent, 2);
  const bad = new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: 'https://example.atlassian.net', fetch: async () => new Response('bad json'), now: () => time});
  await assert.rejects(bad.read('/rest/api/3/myself'));
  bad.flushCounters(rows => f.store.addRequestCounters(rows));
  assert.equal(f.store.requestCounters()[0].failedConnections, 1);
});

test('All mutation attempts count too, without becoming read retries', async t => {
  const f = fixture(t, async () => {throw new DOMException('secret', 'TimeoutError');});
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'create', projectId: '20001', summary: 'unit'}));
  f.jira.flushCounters(rows => f.store.addRequestCounters(rows));
  const row = f.store.requestCounters()[0];
  assert.equal(row.requestsSent, 1); assert.equal(row.timeouts, 1); assert.equal(row.readRetries, 0);
  assert.equal(f.writes().length, 1); assert.equal(f.store.recentWrites()[0].outcome, 'unknown');
});

for (const remaining of [19, 20, 99]) {
  test(`Trello remaining budget ${remaining} ${remaining < 20 ? 'waits a full window' : 'keeps normal spacing'}`, async () => {
    let time = 0; const starts: number[] = [];
    const http = new Http('trello', {key: 'unit', token: 'unit'}, {
      now: () => time, sleep: async ms => {time += ms;}, fetch: async () => {starts.push(time); return json({}, 200, headers(remaining));}
    });
    await http.read('/1/members/me'); await http.read('/1/members/me');
    assert.deepEqual(starts, [0, remaining < 20 ? 10000 : 500]);
  });
}

test('Low token budget and Retry-After both apply, and a waking waiter sees a newer budget deadline', async () => {
  let time = 0; const starts: number[] = [];
  const http = new Http('trello', {key: 'unit', token: 'unit'}, {
    now: () => time, sleep: async ms => {time += ms;}, fetch: async () => {starts.push(time); return starts.length === 1 ? json({}, 429, {...headers(10), 'Retry-After': '12'}) : json({});}
  });
  await http.read('/1/members/me'); assert.deepEqual(starts, [0, 12000]);
  let extended = false;
  const other = new Http('trello', {key: 'unit', token: 'unit'}, {
    now: () => time, sleep: async ms => {if (!extended) {extended = true; (other as unknown as {tokenWindowUntil: number}).tokenWindowUntil = time + 15000;} time += ms;},
    fetch: async () => {starts.push(time); return json({});}
  });
  await other.read('/1/members/me'); await other.read('/1/members/me');
  assert.deepEqual(starts.slice(-2), [12000, 27000]);
});

test('Engine flushes counters once per completed or failed cycle', async t => {
  let reject = false, flushes = 0;
  const f = fixture(t, async input => new URL(String(input)).pathname.endsWith('/search/jql') ? json({issues: [], isLast: true}, reject ? 500 : 200) : json([]));
  const runtime = {gate: f.gate, missing: {}, jira: new JiraClient(f.config, f.jira, f.gate), trello: new TrelloClient(f.config, f.trello, f.gate),
    flushCounters: () => {flushes++; for (const http of [f.jira, f.trello]) http.flushCounters(rows => f.store.addRequestCounters(rows));}};
  const engine = new Engine(f.config, f.store, runtime, {sync: false});
  await engine.cycle(); await engine.cycle();
  assert.equal(flushes, 2); assert.deepEqual(f.store.requestCounters().map(row => row.requestsSent), [2, 2]);
  reject = true; await assert.rejects(engine.cycle());
  assert.equal(flushes, 3); assert.deepEqual(f.store.requestCounters().map(row => row.requestsSent), [3, 3]);
  assert.equal(f.store.requestCounters().find(row => row.provider === 'jira')!.serverErrors, 1);
});
