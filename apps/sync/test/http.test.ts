import assert from 'node:assert/strict';
import test from 'node:test';
import { Http, retryAfter } from '../http.ts';
import { json } from './fixture.ts';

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
      sleep: async () => {},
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
    sleep: async () => {}, fetch: async (_url, init) => { calls++; assert.equal(init?.redirect, 'error'); return json({}); }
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
