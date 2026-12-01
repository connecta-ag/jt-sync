import assert from 'node:assert/strict';
import test from 'node:test';
import {Http, ProviderError, type ReadFailure} from '../http.ts';
import {cardId, fixture, json} from './fixture.ts';

for (const provider of ['jira', 'trello'] as const) {
  for (const failure of ['connection', 'timeout', 502, 503, 504] as const) {
    test(`${provider} GET retries ${failure} twice with growing pauses and a redacted path`, async () => {
      let time = 0;
      const starts: number[] = [], failures: ReadFailure[] = [];
      const http = new Http(provider, provider === 'jira' ? {email: 'unit', token: 'sensitive-token'} : {key: 'sensitive-key', token: 'sensitive-token'}, {jiraSite: 'https://example.atlassian.net',
        now: () => time, sleep: async ms => {time += ms;}, onReadFailure: failure => failures.push(failure),
        fetch: async (_input, init) => {
          assert.equal(init?.method, 'GET'); starts.push(time);
          if (starts.length > 2) return json({ok: true});
          if (failure === 'connection') throw new TypeError('sensitive-token');
          if (failure === 'timeout') throw new DOMException('sensitive-key', 'TimeoutError');
          return json({}, failure);
        }
      });
      const route = provider === 'jira' ? '/rest/api/3/myself' : '/1/members/me';
      assert.deepEqual(await http.read(`${route}?key=sensitive-key&token=sensitive-token`), {ok: true});
      assert.deepEqual(starts, [0, 1000, 4000]);
      assert.deepEqual(failures.map(f => [f.route, f.attempt, f.retrying]), [[route, 1, true], [route, 2, true]]);
      assert.doesNotMatch(JSON.stringify(failures), /sensitive|\?|key=|token=/);
    });
  }
}

for (const status of [null, 429, 502, 503, 504] as const) {
  test(`GET still raises its existing error after three failed attempts (${status})`, async () => {
    let time = 0, calls = 0;
    const failures: ReadFailure[] = [];
    const http = new Http('trello', {key: 'unit', token: 'unit'}, {
      now: () => time, sleep: async ms => {time += ms;}, onReadFailure: f => failures.push(f),
      fetch: async () => {calls++; if (status === null) throw new Error('secret'); return json({}, status);}
    });
    await assert.rejects(http.read('/1/members/me'), error => {
      assert.ok(error instanceof ProviderError); assert.equal(error.status, status);
      assert.equal(error.message, status === null ? 'trello: request failed; outcome may be unknown' : `trello: provider rejected request (HTTP ${status})`);
      return true;
    });
    assert.equal(calls, 3);
    assert.deepEqual(failures.map(f => f.retrying), [true, true, false]);
  });
}

test('GET retries reacquire the rate slot and respect 503 and 429 Retry-After deadlines', async () => {
  let time = 0;
  const starts: number[] = [];
  const http = new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: 'https://example.atlassian.net',
    now: () => time, sleep: async ms => {time += ms;},
    fetch: async () => {starts.push(time); return starts.length === 1 ? json({}, 503, {'Retry-After': '8'}) : starts.length === 2 ? json({}, 429, {'Retry-After': '10'}) : json({});}
  });
  await http.read('/rest/api/3/myself'); await http.read('/rest/api/3/myself');
  assert.deepEqual(starts, [0, 8000, 18000, 18500]);
});

test('Other HTTP failures and invalid JSON are not retried', async () => {
  for (const status of [400, 401, 403, 404, 500, 501, 200]) {
    let calls = 0;
    const http = new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: 'https://example.atlassian.net', fetch: async () => {calls++; return status === 200 ? new Response('bad json') : json({}, status);}});
    await assert.rejects(http.read('/rest/api/3/myself'), ProviderError);
    assert.equal(calls, 1);
  }
});

for (const name of ['connection', 'timeout']) {
  test(`GET retries a ${name} failure while consuming a response body`, async () => {
    let time = 0, calls = 0;
    const http = new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: 'https://example.atlassian.net',
      now: () => time, sleep: async ms => {time += ms;},
      fetch: async () => ++calls === 3 ? json({ok: true}) : new Response(new ReadableStream({start(controller) {controller.error(name === 'connection' ? new TypeError('secret') : new DOMException('secret', 'TimeoutError'));}}))
    });
    assert.deepEqual(await http.read('/rest/api/3/myself'), {ok: true});
    assert.equal(calls, 3);
  });
}

for (const provider of ['jira', 'trello'] as const) {
  for (const failure of ['connection', 'timeout', 429, 502, 503, 504] as const) {
    test(`${provider} write ${failure} stays one attempt with an unknown or rejected outcome`, async t => {
      const f = fixture(t, async (_input, init) => {
        if (init?.method === 'GET') return json({id: cardId, idBoard: '000000000000000000000001', closed: false});
        if (failure === 'connection') throw new TypeError('secret');
        if (failure === 'timeout') throw new DOMException('secret', 'TimeoutError');
        return json({}, failure);
      });
      const write = () => f.gate.execute(provider === 'jira' ? {provider, action: 'create', projectId: '20001', summary: 'unit'} : {provider, action: 'name', cardId, value: 'unit'});
      if (failure === 429) assert.deepEqual(await write(), {sent: false, reason: 'retry-later', status: 429});
      else await assert.rejects(write(), ProviderError);
      assert.equal(f.writes().length, 1);
      assert.equal(f.store.recentWrites()[0].outcome, typeof failure === 'string' ? 'unknown' : 'rejected');
    });
  }
}
