import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Engine } from '../engine.ts';
import { Http, retryAfter, type RateLimitEvent } from '../http.ts';
import { createRuntime } from '../runtime.ts';
import { fixture, json } from './fixture.ts';

/** A fake clock so a rate wait advances time instead of spinning against the real Date.now(). */
function fakeClock() {
  let time = 0;
  return {now: () => time, sleep: async (ms: number) => { time += ms; }};
}

test('Read 429 honors Retry-After and all requests have fixed spacing', async () => {
  let time = 0;
  const starts: number[] = [];
  const http = new Http('jira', {email: 'unit@example.invalid', token: 'unit-secret'}, {jiraSite: 'https://example.atlassian.net',
    now: () => time, sleep: async ms => { time += ms; },
    fetch: async () => { starts.push(time); return starts.length === 1 ? json({}, 429, {'Retry-After': '2'}) : json({ok: true}); }
  });
  assert.deepEqual(await http.read('/rest/api/3/myself'), {ok: true});
  await http.read('/rest/api/3/myself');
  assert.ok(starts[1] - starts[0] >= 2000);
  assert.ok(starts[2] - starts[1] >= 500);
  assert.equal(retryAfter('Fri, 13 Nov 2026 12:00:02 GMT', Date.parse('2026-11-13T12:00:00Z')), 2000);
});

test('Trello transport errors and HTTP errors never reveal secrets or URLs', async () => {
  for (const response of ['network', 'http'] as const) {
    const http = new Http('trello', {key: 'unit-sensitive-key', token: 'unit-sensitive-token'}, {
      ...fakeClock(),
      fetch: async () => {
        if (response === 'network') throw new Error('https://api.trello.com/?key=unit-sensitive-key&token=unit-sensitive-token');
        return json({message: 'unit-sensitive-key unit-sensitive-token'}, 403);
      }
    });
    await assert.rejects(http.read('/1/members/me'), error => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.stack!, /unit-sensitive|https:|Authorization|key=|token=/);
      return true;
    });
  }
});

test('Redirect following is disabled and credentials cannot be routed to another host', async () => {
  let calls = 0;
  const http = new Http('trello', {key: 'unit-key', token: 'unit-token'}, {
    ...fakeClock(), fetch: async (_url, init) => { calls++; assert.equal(init?.redirect, 'error'); return json({}); }
  });
  await http.read('/1/members/me');
  await assert.rejects(http.read('//elsewhere.invalid/1/members/me'));
  await assert.rejects(http.read('/1/../../elsewhere'));
  assert.equal(calls, 1);
});

test('A waking rate waiter rechecks a backoff extended while it slept', async () => {
  let time = 0, extended = false;
  const starts: number[] = [];
  const http = new Http('trello', {key: 'unit', token: 'unit'}, {
    now: () => time,
    sleep: async ms => {
      if (!extended) {extended = true; (http as unknown as {blockedUntil: number}).blockedUntil = 5000;}
      time += ms;
    },
    fetch: async () => {starts.push(time); return json({});}
  });
  await http.read('/1/members/me');
  await http.read('/1/members/me');
  assert.deepEqual(starts, [0, 5000]);
});

test('Mutation capability cannot be forged by a caller', async () => {
  const http = new Http('trello', {key: 'unit', token: 'unit'}, {fetch: async () => {throw new Error('Must not fetch');}});
  await assert.rejects(http.dispatch(Symbol('fake') as never, 'DELETE', '/1/cards/unit', undefined, () => {}), /capability required/);
  assert.equal('send' in http, false);
});

test('HTTP 429 invokes onRateLimit and createRuntime logs the wait without leaking secrets', async t => {
  const events: RateLimitEvent[] = [];
  let calls = 0;
  const http = new Http('trello', {key: 'unit-key-secret', token: 'unit-token-secret'}, {
    ...fakeClock(),
    onRateLimit: event => events.push(event),
    fetch: async () => (++calls === 1 ? json({}, 429, {'Retry-After': '3'}) : json({ok: true}))
  });
  assert.deepEqual(await http.read('/1/members/me'), {ok: true});
  assert.deepEqual(events, [{provider: 'trello', waitMs: 3000}]);

  const f = fixture(t);
  const jiraEnv = join(f.directory, 'jira.env'), trelloEnv = join(f.directory, 'trello.env');
  writeFileSync(jiraEnv, 'JIRA_EMAIL=unit@example.invalid\nJIRA_API_TOKEN=unit-jira-secret\n', {mode: 0o600});
  writeFileSync(trelloEnv, 'TRELLO_API_KEY=unit-key-secret\nTRELLO_API_TOKEN=unit-token-secret\n', {mode: 0o600});
  f.config.jira.credentialsFile = jiraEnv;
  f.config.trello.credentialsFile = trelloEnv;
  const logs: string[] = [];
  let jiraCalls = 0;
  const runtime = createRuntime(f.config, f.store, {
    log: line => logs.push(line),
    ...fakeClock(),
    fetch: async () => (++jiraCalls === 1 ? json({}, 429, {'Retry-After': '7'}) : json({issues: []}))
  });
  await runtime.jira!.issues();
  assert.deepEqual(logs, ['jira 429: waiting 7s']);
});

test('Engine persists lastCompletedCycle across a subsequent running or failed cycle', async t => {
  const f = fixture(t);
  let fail = false;
  const runtime = {
    gate: f.gate,
    missing: {},
    flushCounters: () => {},
    trello: {cards: async () => { if (fail) throw new Error('boom'); return []; }},
    jira: {issues: async () => [], issuesById: async () => []}
  };
  const engine = new Engine(f.config, f.store, runtime as never, {sync: false});
  await engine.cycle();
  const afterComplete = f.store.status(f.config.flow, f.config.jira.site) as {lastCycle: {id: string; status: string}; lastCompletedCycle: {id: string; status: string}};
  assert.equal(afterComplete.lastCycle.status, 'complete');
  assert.deepEqual(afterComplete.lastCompletedCycle, afterComplete.lastCycle);

  fail = true;
  await assert.rejects(engine.cycle(), /boom/);
  const afterFail = f.store.status(f.config.flow, f.config.jira.site) as {lastCycle: {id: string; status: string}; lastCompletedCycle: {id: string; status: string}};
  assert.equal(afterFail.lastCycle.status, 'failed');
  assert.deepEqual(afterFail.lastCompletedCycle, afterComplete.lastCompletedCycle);
});
