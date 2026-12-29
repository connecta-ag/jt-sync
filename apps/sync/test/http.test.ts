import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readAdoptionInput } from '../adopt-read.ts';
import type { AdoptConfig } from '../config.ts';
import { Engine } from '../engine.ts';
import { Http, HttpPacer, retryAfter, type RateLimitEvent } from '../http.ts';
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

test('Jira requests force English answers; Trello requests carry no language headers', async () => {
  const seen: Record<string, Headers> = {};
  for (const provider of ['jira', 'trello'] as const) {
    const auth = provider === 'jira' ? {email: 'unit@example.invalid', token: 'unit'} : {key: 'unit', token: 'unit'};
    const http = new Http(provider, auth, {
      ...fakeClock(),
      ...(provider === 'jira' ? {jiraSite: 'https://example.atlassian.net'} : {}),
      fetch: async (_input, init) => { seen[provider] = new Headers(init?.headers); return json({}); }
    });
    await http.read(provider === 'jira' ? '/rest/api/3/myself' : '/1/members/me');
  }
  assert.equal(seen.jira.get('accept-language'), 'en');
  assert.equal(seen.jira.get('x-force-accept-language'), 'true');
  assert.equal(seen.trello.get('accept-language'), null);
  assert.equal(seen.trello.get('x-force-accept-language'), null);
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

test('HttpPacer keeps production 500 / 1,500 / 2,500 ms write spacing by default and allows opt-in lab exactWriteSlots', async () => {
  let time = 0;
  const starts: number[] = [];
  const pacer = new HttpPacer({minSpacingMs: 120, tokenMinFloor: 35, exactWriteSlots: true, now: () => time, sleep: async ms => { time += ms; }});
  const a = new Http('trello', {key: 'k', token: 't'}, {pacer, now: () => time, sleep: async ms => { time += ms; }, fetch: async () => { starts.push(time); return json({}, 200, {'x-rate-limit-api-token-remaining': '34', 'x-rate-limit-api-token-max': '100'}); }});
  const b = new Http('trello', {key: 'k', token: 't'}, {pacer, now: () => time, sleep: async ms => { time += ms; }, fetch: async () => { starts.push(time); return json({}, 200, {'x-rate-limit-api-token-remaining': '80', 'x-rate-limit-api-token-max': '100'}); }});
  await a.read('/1/members/me'); // t=0, sets nextAt=120 and tokenWindowUntil=10000 (remaining 34 < 35)
  await b.read('/1/members/me'); // waits until t=10000 via shared pacer
  await b.read('/1/members/me'); // waits 120ms -> t=10120
  assert.deepEqual(starts, [0, 10000, 10120]);

  // Production default pins consecutive 1-, 2-, and 3-request reservation intervals at 500 / 1,500 / 2,500 ms (matching main).
  for (const [requests, expectedGap] of [[1, 500], [2, 1500], [3, 2500]] as const) {
    let tProd = 0;
    const prod = new HttpPacer({now: () => tProd, sleep: async ms => { tProd += ms; }});
    await prod.reserve(requests);
    const first = tProd;
    await prod.reserve(requests);
    assert.equal(tProd - first, expectedGap, `Production default spacing for ${requests}-request writes must be ${expectedGap} ms`);
  }

  // Explicit lab-only exactWriteSlots removes the extra lead gap.
  let tLab = 0;
  const labPacer = new HttpPacer({minSpacingMs: 100, exactWriteSlots: true, now: () => tLab, sleep: async ms => { tLab += ms; }});
  await labPacer.reserve(2); // t=0 -> nextAt=200
  await labPacer.reserve(2); // waits to t=200 -> nextAt=400
  await labPacer.reserve(3); // waits to t=400 -> nextAt=700
  assert.equal(tLab, 400);
});

test('Engine.wake interrupts poll sleep immediately and onCycle reports each completed cycle', async t => {
  const f = fixture(t);
  f.store.releaseLock();
  f.config.pollIntervalMs = 60_000;
  const runtime = {
    gate: f.gate,
    missing: {},
    flushCounters: () => {},
    trello: {cards: async () => []},
    jira: {issues: async () => [], issuesById: async () => []}
  };
  const engine = new Engine(f.config, f.store, runtime as never, {sync: false});
  const abort = new AbortController();
  const seen: number[] = [];
  const started = Date.now();
  const loop = engine.run(abort.signal, () => {}, {
    onCycle: count => {
      seen.push(count);
      if (count < 3) queueMicrotask(() => engine.wake());
      else abort.abort();
    }
  });
  await loop;
  assert.deepEqual(seen, [1, 2, 3]);
  assert.ok(Date.now() - started < 2000, 'wake() should skip the 60s poll sleep');
});

test('Failed parallel snapshot reads in Engine.cycle and readAdoptionInput drain sibling reads before rejecting', async t => {
  const f = fixture(t);
  let slowSettled = false;
  let flushedAfterSlow = false;
  const runtime = {
    gate: f.gate,
    missing: {},
    flushCounters: () => { flushedAfterSlow = slowSettled; },
    trello: {cards: async () => { throw new Error('trello boom'); }},
    jira: {
      issues: async () => { await new Promise(resolve => setTimeout(resolve, 40)); slowSettled = true; return []; },
      issuesById: async () => []
    }
  };
  const engine = new Engine(f.config, f.store, runtime as never, {sync: false});
  await assert.rejects(engine.cycle(), /trello boom/);
  assert.equal(slowSettled, true, 'Slow sibling read must settle before cycle() rejects');
  assert.equal(flushedAfterSlow, true, 'Counters must flush only after slow sibling settles');

  // Same guarantee in readAdoptionInput: a failing Jira metadata read waits for the slow Trello read to settle.
  const jiraEnv = join(f.directory, 'adopt-jira.env'), trelloEnv = join(f.directory, 'adopt-trello.env');
  writeFileSync(jiraEnv, 'JIRA_EMAIL=unit@example.invalid\nJIRA_API_TOKEN=unit-secret\n', {mode: 0o600});
  writeFileSync(trelloEnv, 'TRELLO_API_KEY=unit-key\nTRELLO_API_TOKEN=unit-token\n', {mode: 0o600});
  const adoptConfig: AdoptConfig = {
    flow: 'unit',
    jira: {site: f.config.jira.site, projectId: f.config.jira.projectId, projectKey: f.config.jira.projectKey, credentialsFile: jiraEnv},
    trello: {boardShortLink: 'DemoBrd1', boardId: f.config.trello.boardId, credentialsFile: trelloEnv},
    titleSeparator: f.config.titleSeparator,
    allowlist: {boardIds: [], projectIds: []}
  };
  let adoptSlowSettled = false;
  await assert.rejects(readAdoptionInput(adoptConfig, {
    ...fakeClock(),
    fetch: async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/boards/DemoBrd1')) return json({id: f.config.trello.boardId, name: 'Demo', shortLink: 'DemoBrd1', closed: false});
      if (path.startsWith('/rest/api/3/project/')) return json({}, 403); // Fatal non-retryable Jira error.
      if (path.endsWith('/lists')) { await new Promise(resolve => setTimeout(resolve, 40)); adoptSlowSettled = true; return json([]); }
      return json([]);
    }
  }), /HTTP 403/);
  assert.equal(adoptSlowSettled, true, 'readAdoptionInput must drain slow sibling Trello read before rejecting');
});

test('Engine.cycle resolves synchronous store inputs before starting any parallel provider read', async t => {
  const f = fixture(t);
  let trelloStarted = 0, jiraStarted = 0, pairedStarted = 0;
  const runtime = {
    gate: f.gate,
    missing: {},
    flushCounters: () => {},
    trello: {cards: async () => { trelloStarted++; return []; }},
    jira: {
      issues: async () => { jiraStarted++; return []; },
      issuesById: async () => { pairedStarted++; return []; }
    }
  };
  const originalCursor = f.store.cursor.bind(f.store);
  f.store.cursor = ((flow: string, key: string) => {
    if (key === 'jiraUpdatedSince') throw new SyntaxError('corrupt cursor JSON');
    return originalCursor(flow, key);
  }) as typeof f.store.cursor;
  const engine = new Engine(f.config, f.store, runtime as never, {sync: false});
  await assert.rejects(engine.cycle(), /corrupt cursor JSON/);
  assert.equal(trelloStarted, 0, 'Trello read must not start when cursor read throws');
  assert.equal(jiraStarted, 0, 'Jira read must not start when cursor read throws');
  assert.equal(pairedStarted, 0, 'Paired Jira read must not start when cursor read throws');
});
