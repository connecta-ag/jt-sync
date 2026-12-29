import assert from 'node:assert/strict';
import test from 'node:test';
import { WriteGate, type WriteOperation } from '../gate.ts';
import { Http } from '../http.ts';
import { cardId, fixture, issueId, json } from './fixture.ts';

// The unit stub returns no field value, so a paired write planned against an absent value.
const planned = {expected: undefined};

test('Refuse a create outside the allowlist without sending any request', async t => {
  const f = fixture(t);
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'create', projectId: '999', summary: 'unit'}), /Allowlist/);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'create', boardId: 'other', listId: 'list', name: 'unit'}), /Allowlist/);
  assert.equal(f.requests.length, 0);
});

test('Read the current card board and refuse a moved card before mutation', async t => {
  const f = fixture(t, async () => json({idBoard: 'not-the-lab'}));
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'unit'}), /Allowlist/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].path, `/1/cards/${cardId}`);
  assert.equal(f.writes().length, 0);
});

test('Read the current issue project and refuse a moved issue before mutation', async t => {
  const f = fixture(t, async () => json({id: issueId, fields: {project: {id: 'not-the-lab'}, security: null}}));
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'summary', issueId, value: 'unit'}), /Allowlist/);
  assert.equal(f.writes().length, 0);
});

test('A create list must still belong to the named allowlisted board', async t => {
  const f = fixture(t, async () => json({idBoard: 'not-the-lab'}));
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'create', boardId: f.config.trello.boardId, listId: 'list', name: 'unit'}), /Allowlist/);
  assert.equal(f.writes().length, 0);
});

for (const flow of ['*', 'demo-flow']) {
  test(`Pause ${flow} blocks writes after checking the allowlist`, async t => {
    const f = fixture(t);
    f.store.pause(flow, 'Unit pause');
    await assert.rejects(f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'unit'}), /Writes paused/);
    assert.equal(f.requests.length, 1);
    assert.equal(f.writes().length, 0);
    f.store.resume(flow);
    await f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'unit'});
    assert.equal(f.writes().length, 1);
  });
}

test('Allowlist refusal takes precedence over pause and dry run', async t => {
  const f = fixture(t);
  f.store.pause('*', 'Unit pause');
  f.config.dryRun = true;
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'create', projectId: '999', summary: 'unit'}), /Allowlist/);
  assert.equal(f.requests.length, 0);
  assert.equal(f.store.recentWrites().length, 0);
});

test('Dry run logs planned hashes, sends no mutation and does not trigger the breaker', async t => {
  const f = fixture(t);
  f.config.dryRun = true;
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  for (let n = 0; n < 4; n++) {
    assert.deepEqual(await f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'new'}, {pair: pair.id, oldValue: 'old', expected: undefined}), {sent: false, reason: 'dry-run'});
  }
  assert.equal(f.writes().length, 0);
  assert.equal(f.store.pauseReason(f.config.flow), undefined);
  assert.equal(f.store.recentWrites().length, 4);
  const row = f.store.recentWrites()[0];
  assert.equal(row.outcome, 'dry-run');
  assert.equal(row.http_status, null);
  assert.notEqual(row.old_hash, row.new_hash);
  assert.equal(f.messages.length, 4);
});

test('The eleventh write to one pair field in ten minutes pauses its flow', async t => {
  const f = fixture(t);
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  for (let n = 0; n < 10; n++) await f.gate.execute({provider: 'trello', action: 'name', cardId, value: String(n)}, planned);
  // The pair is inferred from the target even if the caller leaves it out.
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'summary', issueId, value: 'eleventh'}, planned), /Loop breaker/);
  assert.equal(f.writes().length, 10);
  assert.match(f.store.pauseReason(f.config.flow)!, /ten writes/);
  assert.equal(f.store.recentWrites()[0].pair_id, pair.id);
});

test('Field write history survives a gate restart and expires after ten minutes', async t => {
  const f = fixture(t);
  f.store.addPair(f.config.flow, cardId, issueId);
  for (let n = 0; n < 10; n++) await f.gate.execute({provider: 'trello', action: 'name', cardId, value: String(n)}, planned);
  const restarted = new WriteGate(f.config, f.store, {jira: f.jira, trello: f.trello}, {now: f.now});
  await assert.rejects(restarted.execute({provider: 'trello', action: 'name', cardId, value: 'eleventh'}, planned), /Loop breaker/);
  f.advance(600_001);
  f.store.resume(f.config.flow);
  await restarted.execute({provider: 'trello', action: 'name', cardId, value: 'after-window'}, planned);
  assert.equal(f.writes().length, 11);
});

test('Replaced on 14 November: the 41st flow write in one cycle is deferred, nothing is sent, the flow does not pause', async t => {
  const f = fixture(t);
  for (let n = 0; n < 40; n++) await f.gate.execute({provider: 'jira', action: 'create', projectId: f.config.jira.projectId, summary: `unit ${n}`});
  assert.deepEqual(await f.gate.execute({provider: 'jira', action: 'create', projectId: f.config.jira.projectId, summary: '41st'}), {sent: false, reason: 'deferred'});
  assert.equal(f.writes().length, 40);
  assert.equal(f.store.pauseReason(f.config.flow), undefined);
  assert.equal(f.store.recentWrites(1)[0].outcome, 'deferred');
  await f.gate.beginCycle();
  await f.gate.execute({provider: 'jira', action: 'create', projectId: f.config.jira.projectId, summary: 'new-cycle'});
  assert.equal(f.writes().length, 41);
});

test('Concurrent writes are serialized through the breaker', async t => {
  const f = fixture(t);
  f.store.addPair(f.config.flow, cardId, issueId);
  const results = await Promise.allSettled(Array.from({length: 14}, (_, n) => f.gate.execute({provider: 'trello', action: 'name', cardId, value: String(n)}, planned)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 10);
  assert.equal(f.writes().length, 10);
});

test('Issues with a security level are held without a write', async t => {
  const f = fixture(t, async () => json({id: issueId, fields: {project: {id: '20001'}, security: {id: '123'}}}));
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'summary', issueId, value: 'unit'}), /security level/);
  assert.equal(f.writes().length, 0);
  assert.equal(f.store.heldFields().length, 1);
});

test('Missing security metadata is held without a write', async t => {
  const f = fixture(t, async () => json({id: issueId, fields: {project: {id: '20001'}}}));
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'summary', issueId, value: 'unit'}), /security/);
  assert.equal(f.writes().length, 0);
});

test('Security on the paired issue also refuses a Trello mutation', async t => {
  const f = fixture(t, async input => new URL(String(input)).pathname.startsWith('/rest/')
    ? json({id: issueId, fields: {project: {id: '20001'}, security: {id: 'restricted'}}})
    : json({id: cardId, idBoard: '000000000000000000000001'}));
  f.store.addPair(f.config.flow, cardId, issueId);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'must stay private'}), /security/);
  assert.equal(f.writes().length, 0);
});

test('Security on the origin issue refuses a new Trello counterpart at dispatch time', async t => {
  const f = fixture(t, async input => new URL(String(input)).pathname.startsWith('/rest/')
    ? json({id: issueId, fields: {project: {id: '20001'}, security: {id: 'restricted'}}})
    : json({idBoard: '000000000000000000000001'}));
  const intent = f.store.prepareIntent(f.config.flow, 'jira', issueId, 'trello', {});
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'create', boardId: f.config.trello.boardId, listId: 'list', name: 'must stay private'}, {intent: intent.id}), /security/);
  assert.equal(f.writes().length, 0);
  assert.equal(f.store.intentFor(f.config.flow, 'jira', issueId)?.status, 'pending');
});

test('Only the two named removals can send DELETE and path traversal is refused', async t => {
  const f = fixture(t);
  await f.gate.execute({provider: 'trello', action: 'remove-label', cardId, childId: 'label'});
  await f.gate.execute({provider: 'trello', action: 'remove-member', cardId, childId: 'member'});
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'remove-label', cardId, childId: '..'}), /Invalid record id/);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'delete', cardId} as unknown as WriteOperation), /Unsupported/);
  assert.deepEqual(f.writes().map(row => row.path), [`/1/cards/${cardId}/idLabels/label`, `/1/cards/${cardId}/idMembers/member`]);
  assert.ok(f.writes().every(row => row.method === 'DELETE'));
});

test('Pause is checked again after waiting for a rate slot', async t => {
  const f = fixture(t);
  let time = 0;
  let writes = 0;
  const trello = new Http('trello', {key: 'unit-key', token: 'unit-token'}, {
    now: () => time,
    fetch: async (_url, init) => { if (init?.method !== 'GET') writes++; return json({id: cardId, idBoard: f.config.trello.boardId}); },
    sleep: async ms => { time += ms; f.store.pause('*', 'Paused while waiting'); }
  });
  await trello.read('/1/members/me');
  const gate = new WriteGate(f.config, f.store, {trello});
  await assert.rejects(gate.execute({provider: 'trello', action: 'name', cardId, value: 'unit'}), /Paused while waiting/);
  assert.equal(writes, 0);
  assert.equal(f.store.recentWrites().length, 0);
});

test('Every HTTP answer and unknown write outcome is logged without retrying a create blindly', async t => {
  const f = fixture(t, async () => { throw new Error('https://api.trello.com/1/cards?key=unit-key-secret&token=unit-token-secret'); });
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'create', projectId: '20001', summary: 'unit'}), error => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /unit-key-secret|unit-token-secret|Authorization|https:/);
    return true;
  });
  assert.equal(f.writes().length, 1);
  assert.equal(f.store.recentWrites()[0].outcome, 'unknown');
  assert.equal(f.store.recentWrites()[0].http_status, null);
});

test('Write 429 returns retry later without resend; a later caller waits and reads scope afresh', async t => {
  let writes = 0;
  const f = fixture(t, async (_input, init) => {
    if (init?.method === 'GET') return json({id: cardId, idBoard: '000000000000000000000001'});
    return ++writes === 1 ? json({}, 429, {'Retry-After': '3'}) : json({});
  });
  assert.deepEqual(await f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'unit'}), {sent: false, reason: 'retry-later', status: 429});
  assert.equal(writes, 1);
  assert.deepEqual(f.store.recentWrites().map(row => row.http_status), [429]);
  await f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'fresh-next-cycle'});
  assert.equal(f.requests.filter(row => row.method === 'GET').length, 2);
  assert.ok(f.sleeps.some(ms => ms >= 3000));
  assert.deepEqual(f.store.recentWrites().map(row => row.http_status), [200, 429]);
  assert.deepEqual(f.writes()[1].body, {name: 'fresh-next-cycle'});
});

test('A create rejected with 429 is never automatically resent by the gate', async t => {
  const f = fixture(t, async () => json({}, 429, {'Retry-After': '10'}));
  assert.deepEqual(await f.gate.execute({provider: 'jira', action: 'create', projectId: '20001', summary: 'unit'}), {sent: false, reason: 'retry-later', status: 429});
  assert.equal(f.writes().length, 1);
});

test('Scope and security are acquired after the rate wait, directly before dispatch', async t => {
  const f = fixture(t);
  for (const provider of ['jira', 'trello'] as const) {
    let time = 0, changed = false, writes = 0;
    const http = new Http(provider, provider === 'jira' ? {email: 'unit', token: 'unit'} : {key: 'unit', token: 'unit'}, {jiraSite: 'https://example.atlassian.net',
      now: () => time,
      sleep: async ms => {time += ms; changed = true;},
      fetch: async (_url, init) => {
        if (init?.method !== 'GET') writes++;
        return json(provider === 'jira' ? {id: issueId, fields: {project: {id: '20001'}, security: changed ? {id: 'restricted'} : null}} : {id: cardId, idBoard: changed ? 'moved' : f.config.trello.boardId});
      }
    });
    await http.read(provider === 'jira' ? '/rest/api/3/myself' : '/1/members/me');
    const gate = new WriteGate(f.config, f.store, {[provider]: http});
    await assert.rejects(gate.execute(provider === 'jira' ? {provider, action: 'summary', issueId, value: 'unit'} : {provider, action: 'name', cardId, value: 'unit'}), /Allowlist|security/);
    assert.equal(writes, 0);
  }
  const order: string[] = [];
  const http = new Http('trello', {key: 'unit', token: 'unit'}, {
    sleep: async () => {order.push('wait');},
    fetch: async (_url, init) => {order.push(init!.method!); return json({id: cardId, idBoard: f.config.trello.boardId});}
  });
  await new WriteGate(f.config, f.store, {trello: http}).execute({provider: 'trello', action: 'name', cardId, value: 'unit'});
  assert.deepEqual(order.slice(-2), ['GET', 'PUT']);
});

test('A pair argument cannot disguise a different target', async t => {
  const f = fixture(t);
  const pair = f.store.addPair(f.config.flow, 'other-card', 'other-issue');
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'unit'}, {pair: pair.id}), /Pair does not match/);
  assert.equal(f.writes().length, 0);
});

test('Conflict logging retains the target value observed after waiting, rather than a stale planner value', async t => {
  const f = fixture(t, async () => json({id: cardId, idBoard: '000000000000000000000001', name: 'late human edit'}));
  await f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'winner'}, {oldValue: 'earlier planner snapshot'});
  assert.equal(f.store.recentWrites()[0].old_value, JSON.stringify('late human edit'));
});

test('Footer writes append to the latest human description from the scope read', async t => {
  const f = fixture(t, async () => json({id: cardId, idBoard: '000000000000000000000001', desc: 'Human edit made during the wait\n'}));
  await f.gate.execute({provider: 'trello', action: 'desc', cardId, value: 'stale description'}, {footerLink: {provider: 'jira', id: issueId, url: 'https://example.atlassian.net/browse/DEMO-1'}});
  const body = f.writes()[0].body as {desc: string};
  assert.ok(body.desc.startsWith('Human edit made during the wait\n\n\n---\n\n┆Card'));
  assert.equal(f.store.recentWrites()[0].old_value, JSON.stringify('Human edit made during the wait\n'));
});

test('Jira keys and card short links use canonical ids for the pair breaker', async t => {
  const f = fixture(t);
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  await f.gate.execute({provider: 'jira', action: 'summary', issueId: 'DEMO-1', value: 'first'}, planned);
  await f.gate.execute({provider: 'trello', action: 'name', cardId: 'shortLink', value: 'second'}, planned);
  for (let n = 3; n <= 10; n++) await f.gate.execute({provider: 'jira', action: 'summary', issueId, value: String(n)}, planned);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'eleventh'}, planned), /Loop breaker/);
  assert.ok(f.store.recentWrites().every(row => row.pair_id === pair.id));
  assert.equal(f.writes()[0].path, `/rest/api/3/issue/${issueId}`);
  assert.equal(f.writes()[1].path, `/1/cards/${cardId}`);
});

test('FT1 review fix 1: a target changed since the plan refuses the write without log, pause or loop count', async t => {
  const f = fixture(t, async input => new URL(String(input)).pathname.startsWith('/rest/')
    ? json({id: issueId, fields: {project: {id: '20001'}, security: null, summary: 'old'}})
    : json({id: cardId, idBoard: '000000000000000000000001', closed: false, name: 'fresh human edit'}));
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'planned'}, {pair: pair.id, expected: 'old'}), /Stale plan/);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'planned'}, {pair: pair.id}), /planned against/);
  assert.equal(f.writes().length, 0);
  assert.equal(f.store.recentWrites().length, 0);
  assert.equal(f.store.pauseReason(f.config.flow), undefined);
  await f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'planned'}, {pair: pair.id, expected: 'fresh human edit'});
  assert.equal(f.writes().length, 1);
});

test('FT1 review fix 2: a freshly archived card stops every pair write except the archive Done transition', async t => {
  const f = fixture(t, async input => new URL(String(input)).pathname.startsWith('/rest/')
    ? json({id: issueId, fields: {project: {id: '20001'}, security: null, summary: 'old', status: {id: '10000'}}})
    : json({id: cardId, idBoard: '000000000000000000000001', closed: true, name: 'DEMO-1 ⁃ old'}));
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'summary', issueId, value: 'new'}, {pair: pair.id, expected: 'old'}), /Archived card/);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'name', cardId, value: 'new'}, {pair: pair.id, expected: 'DEMO-1 ⁃ old'}), /Archived card/);
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'transition', issueId, transitionId: '41'}, {pair: pair.id, expected: '10000'}), /Archived card/);
  assert.equal(f.writes().length, 0);
  await f.gate.execute({provider: 'jira', action: 'transition', issueId, transitionId: '41'}, {pair: pair.id, expected: '10000', archive: true});
  assert.deepEqual(f.writes().map(row => row.path), [`/rest/api/3/issue/${issueId}/transitions`]);
});

test('Breaker counts only sent writes per field; footer writes have their own field', async t => {
  let status = 400;
  const f = fixture(t, async (input, init) => init?.method === 'PUT' ? json({}, status) : new URL(String(input)).pathname.startsWith('/rest/')
    ? json({id: issueId, fields: {project: {id: '20001'}, security: null}})
    : json({id: cardId, idBoard: '000000000000000000000001', closed: false, desc: 'human'}));
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  const footerLink = {provider: 'jira' as const, id: issueId, url: 'https://example.atlassian.net/browse/DEMO-1'};
  // Twelve provider rejections do not count.
  for (let n = 0; n < 12; n++) await assert.rejects(f.gate.execute({provider: 'trello', action: 'desc', cardId, value: String(n)}, {pair: pair.id, expected: 'human'}), /rejected/);
  status = 200;
  for (let n = 0; n < 10; n++) await f.gate.execute({provider: 'trello', action: 'desc', cardId, value: String(n)}, {pair: pair.id, expected: 'human'});
  // The description budget is used up, yet a footer repair still has its own.
  await f.gate.execute({provider: 'trello', action: 'desc', cardId, value: 'ignored'}, {pair: pair.id, expected: 'human', footerLink});
  assert.equal(f.store.recentWrites()[0].field, 'footer');
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'desc', cardId, value: 'eleventh'}, {pair: pair.id, expected: 'human'}), /ten writes/);
  assert.equal(f.store.fieldWrites(pair.id, 'description', 0), 10);
  f.config.dryRun = true;
  f.store.resume(f.config.flow);
  await f.gate.execute({provider: 'trello', action: 'desc', cardId, value: 'dry'}, {pair: pair.id, expected: 'human', footerLink});
  assert.equal(f.store.fieldWrites(pair.id, 'footer', 0), 1);
});

test('Counterpart transport is always reserved before scope() so no rate wait can happen after observedOld is read', async t => {
  const f = fixture(t);
  let jiraTime = 0, trelloTime = 0;
  const events: string[] = [];
  const jira = new Http('jira', {email: 'unit', token: 'unit'}, {
    jiraSite: f.config.jira.site,
    now: () => jiraTime,
    sleep: async ms => { events.push('jira-wait'); jiraTime += ms; },
    fetch: async () => { events.push('jira-fetch'); return json({id: issueId, key: 'DEMO-1', fields: {project: {id: f.config.jira.projectId}, security: null, summary: 'old'}}); }
  });
  const trello = new Http('trello', {key: 'unit', token: 'unit'}, {
    now: () => trelloTime,
    sleep: async ms => { events.push('trello-wait'); trelloTime += ms; },
    fetch: async (_url, init) => { events.push(`trello-${init?.method}`); return json({id: cardId, idBoard: f.config.trello.boardId, closed: false, name: 'old'}); }
  });
  // Put both transports in cooldown so every reserve() emits a wait event.
  await jira.read('/rest/api/3/myself');
  await trello.read('/1/members/me');
  events.length = 0;
  const gate = new WriteGate(f.config, f.store, {jira, trello});
  // When a target alias has no context.pair and resolves to a stored pair only during scope(), jira-wait still happens strictly before trello-GET.
  f.store.addPair(f.config.flow, cardId, issueId);
  await gate.execute({provider: 'trello', action: 'name', cardId: 'short-alias', value: 'updated'}, {expected: 'old'});
  assert.ok(events.indexOf('jira-wait') !== -1 && events.indexOf('jira-wait') < events.indexOf('trello-GET'), `Expected jira-wait before trello-GET, got ${events.join(', ')}`);
});

test('Quiet Jira footer-only updates send notifyUsers=false, normal Jira description edits do not', async t => {
  const routes: string[] = [];
  const f = fixture(t, async (input, init) => {
    const url = String(input);
    if (init?.method === 'PUT') { routes.push(url); return new Response(null, {status: 204}); }
    return new URL(url).pathname.startsWith('/rest/')
      ? json({id: issueId, key: 'DEMO-1', fields: {project: {id: '20001'}, security: null, description: null}})
      : json({id: cardId, idBoard: '000000000000000000000001', closed: false, desc: ''});
  });
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  const footerLink = {provider: 'trello' as const, id: cardId, url: 'https://trello.com/c/Card0001'};
  await f.gate.execute({provider: 'jira', action: 'description', issueId, value: {type: 'doc', version: 1, content: []}}, {pair: pair.id, expected: null, footerLink, quiet: true});
  await f.gate.execute({provider: 'jira', action: 'description', issueId, value: {type: 'doc', version: 1, content: []}}, {pair: pair.id, expected: null, quiet: true});
  assert.equal(routes.length, 2);
  assert.ok(routes[0]!.endsWith(`/rest/api/3/issue/${issueId}?notifyUsers=false`), routes[0]);
  assert.ok(routes[1]!.endsWith(`/rest/api/3/issue/${issueId}`), routes[1]);
});
