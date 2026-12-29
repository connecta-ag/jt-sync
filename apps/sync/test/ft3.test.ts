import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig, validateConfig, type UserMapEntry } from '../config.ts';
import { cardDate, zonedDate, zonedTime } from '../fields/due.ts';
import { labelMap, labelsHandler, labelValues, mergeLabels, ruleLabel } from '../fields/labels.ts';
import { decidePeople, peopleHandler } from '../fields/people.ts';
import type { CycleContext } from '../engine.ts';
import { nameKey, proposeUsers } from '../users.ts';
import { cardId, fixture, issueId, json, demoConfig } from './fixture.ts';

const [ann, bob, eve] = ['a', 'b', 'e'].map(letter => ({trelloMemberId: letter.repeat(24), jiraAccountId: `acc-${letter}`, displayName: letter, confirmed: letter !== 'e'})) as UserMapEntry[];
const users = [ann, bob, eve], stranger = 'f'.repeat(24);
const A = ann.trelloMemberId, B = bob.trelloMemberId;

test('People: a Jira assignee is added to the card; nobody is removed', () => {
  assert.deepEqual(decidePeople(users, [stranger], 'acc-a', {members: [], assignee: null}), {kind: 'add-member', memberId: A});
  assert.deepEqual(decidePeople(users, [B], 'acc-a', {members: [B], assignee: 'acc-b'}), {kind: 'add-member', memberId: A}, 'changed assignee');
  assert.deepEqual(decidePeople(users, [], 'acc-a', undefined, 'jira'), {kind: 'add-member', memberId: A}, 'new pair from Jira');
  assert.deepEqual(decidePeople(users, [A], 'acc-a', {members: [], assignee: null}), {kind: 'none'}, 'already a member');
});

test('People: the first mapped member becomes the assignee of an unassigned issue', () => {
  assert.deepEqual(decidePeople(users, [stranger, B, A], null, {members: [], assignee: null}), {kind: 'assign', accountId: 'acc-b'});
  assert.deepEqual(decidePeople(users, [A], null, undefined, 'trello'), {kind: 'assign', accountId: 'acc-a'}, 'new card with the creator as member');
  assert.deepEqual(decidePeople(users, [A], null, undefined, 'jira'), {kind: 'assign', accountId: 'acc-a'}, 'Automation member on a card made from Jira');
  assert.deepEqual(decidePeople(users, [stranger, eve.trelloMemberId], null, {members: [], assignee: null}), {kind: 'none'}, 'unconfirmed and unmapped people are ignored');
  assert.deepEqual(decidePeople(users, [A, B], 'acc-a', {members: [A], assignee: 'acc-a'}), {kind: 'none'}, 'a further member changes nothing');
  assert.deepEqual(decidePeople(users, [A], null, {members: [A], assignee: 'acc-a'}), {kind: 'none'}, 'an unassign in Jira is kept');
  assert.deepEqual(decidePeople(users, [A], 'acc-unmapped', {members: [A], assignee: null}), {kind: 'none'}, 'an unmapped assignee is left alone');
});

test('People: removing the assignee member moves the assignee to the next mapped member or clears it', () => {
  assert.deepEqual(decidePeople(users, [stranger, B], 'acc-a', {members: [A, B], assignee: 'acc-a'}), {kind: 'assign', accountId: 'acc-b'});
  assert.deepEqual(decidePeople(users, [stranger], 'acc-a', {members: [A], assignee: 'acc-a'}), {kind: 'assign', accountId: null});
  assert.deepEqual(decidePeople(users, [], null, {members: [A], assignee: null}), {kind: 'none'}, 'removing a member while unassigned changes nothing');
});

test('People after reactivate: a stored difference writes nothing; only a later Jira change adds the member', () => {
  const base = {members: [], assignee: 'acc-a'};
  assert.deepEqual(decidePeople(users, [], 'acc-a', base), {kind: 'none'});
  assert.deepEqual(decidePeople(users, [stranger], 'acc-a', base), {kind: 'none'}, 'an unmapped member changes nothing either');
  assert.deepEqual(decidePeople(users, [], 'acc-b', base), {kind: 'add-member', memberId: B});
});

test('Gate: a board label is created only for a pair, after a fresh read of its issue and card', async t => {
  const board = demoConfig().trello.boardId;
  let security: unknown = null, closed = false;
  const f = fixture(t, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/labels')) return init?.method === 'POST' ? json({id: 'new'}) : json([]);
    if (url.pathname.startsWith('/rest/')) return json({id: issueId, fields: {project: {id: '20001'}, security, summary: 'x'}});
    return json({id: cardId, idBoard: board, closed, name: 'x'});
  });
  const pair = f.store.addPair(f.config.flow, cardId, issueId).id;
  const create = (context: object) => f.gate.execute({provider: 'trello', action: 'create-label', boardId: board, name: 'Confidential_case'}, context);
  await assert.rejects(create({}), /only for a pair/);
  security = {id: '10000'};
  await assert.rejects(create({pair, expected: undefined}), /security level/);
  security = null; closed = true;
  await assert.rejects(create({pair, expected: undefined}), /Archived card/);
  closed = false; f.store.suspend(pair, 'Card archived');
  await assert.rejects(create({pair, expected: undefined}), /suspended/);
  assert.equal(f.writes().length, 0);
  f.store.reactivate(pair, {});
  await create({pair, expected: undefined});
  assert.deepEqual(f.writes().map(w => w.path), ['/1/labels']);
  assert.ok(f.requests.slice(0, f.requests.findIndex(r => r.method === 'POST')).some(r => r.path === `/rest/api/3/issue/${issueId}`), 'fresh issue read before the create');
  assert.deepEqual(f.store.recentWrites().map(row => [row.field, row.pair_id]), [['board-label', pair]]);
});

test('Label name rule and explicit map; unnamed and ambiguous labels are never mapped', () => {
  assert.equal(ruleLabel('PM / QA  Setup'), 'PM_/_QA_Setup');
  assert.equal(ruleLabel('Feedback\trequired'), 'Feedback_required');
  const config = demoConfig();
  config.labels = {map: [{trello: 'Bug', jira: 'defect'}]};
  const board = [{id: '1', name: 'Feedback required', color: 'yellow'}, {id: '2', name: '', color: 'red'}, {id: '3', name: 'Bug', color: 'red'}, {id: '4', name: 'defect', color: null},
    {id: '5', name: 'a b', color: null}, {id: '6', name: 'a_b', color: null}];
  const map = labelMap(config, board);
  assert.equal(map.boardOf.get('Feedback_required'), '1');
  assert.equal(map.boardOf.get('defect'), '3', 'the explicit map wins over the rule');
  assert.ok(map.ambiguous.has('a_b'));
  assert.equal(map.jiraOf.has('2'), false);
  const values = labelValues(map, {labels: board.slice(0, 2).concat(board[4])}, {fields: {labels: ['Feedback_required', 'jt-sync-test', 'a_b']}});
  assert.deepEqual(values, {trello: ['Feedback_required'], jira: ['Feedback_required'], unmapped: ['a_b', 'jt-sync-test']});
  assert.deepEqual(labelValues(map, {labels: []}, {fields: {labels: ['new-one']}}, true).jira, ['new-one'], 'with createMissingBoardLabels every Jira label is mappable');
});

test('Label set rule: each addition or removal applies to the other side, untouched labels stay', () => {
  const times = {trello: '2026-11-13T10:00:00Z', jira: '2026-11-13T11:00:00Z'};
  assert.deepEqual(mergeLabels(['x', 'y'], ['x'], ['x'], ['x'], times), {trello: ['x', 'y'], jira: ['x', 'y']});
  assert.deepEqual(mergeLabels(['x'], ['x', 'y'], ['x', 'y'], ['x', 'y'], times), {trello: ['x'], jira: ['x']});
  assert.deepEqual(mergeLabels(['x', 'z'], ['y'], ['x', 'y'], ['x', 'y'], times), {trello: ['z'], jira: ['z']}, 'removals and additions on both sides at once');
  assert.deepEqual(mergeLabels(['x'], [], ['x'], [], times), {trello: ['x'], jira: []}, 'reactivated sides stay different until one changes');
});

test('Due date: 17:00 Europe/Berlin across both daylight saving changes; Trello to Jira uses the Berlin date', () => {
  const zone = 'Europe/Berlin';
  assert.equal(zonedTime('2026-03-28', '17:00', zone), '2026-03-28T16:00:00.000Z');
  assert.equal(zonedTime('2026-03-29', '17:00', zone), '2026-03-29T15:00:00.000Z');
  assert.equal(zonedTime('2026-10-24', '17:00', zone), '2026-10-24T15:00:00.000Z');
  assert.equal(zonedTime('2026-10-25', '17:00', zone), '2026-10-25T16:00:00.000Z');
  assert.equal(zonedTime('2026-03-29', '02:30', zone), '2026-03-29T01:30:00.000Z', 'a wall time inside the gap resolves to a real instant');
  assert.equal(zonedDate('2026-11-20T23:30:00.000Z', zone), '2026-11-21');
  assert.equal(zonedDate('2026-07-31T22:00:00.000Z', zone), '2026-08-01');
  assert.equal(zonedDate('2026-07-31T21:59:00.000Z', zone), '2026-07-31');
  const config = demoConfig();
  assert.equal(cardDate(config, {due: '2026-11-20T08:15:00.000Z'}), cardDate(config, {due: '2026-11-20T16:00:00.000Z'}), 'a time change is no date change');
  assert.equal(cardDate(config, {due: null}), null);
});

test('Configuration: user map, label switch and due defaults are validated', () => {
  const config = demoConfig();
  // Owner confirmation of 13 November 2026: nine people; the shared account "Trello" stays unmapped.
  assert.deepEqual(config.users!.filter(user => user.confirmed).map(user => user.displayName), ['Carol Example', 'Zoë Example', 'Dave Example', 'Erin Example', 'Frank Example', 'Grace ExamplE', 'Heidi Example', 'Ivan Straße', 'Alice Example']);
  assert.equal(config.users!.find(user => user.displayName === 'Trello')!.confirmed, false);
  for (const broken of [{users: [{...ann}, {...ann}]}, {labels: {map: [{trello: 'a', jira: 'has space'}]}}, {due: {timeZone: 'Mars/Base'}}, {due: {time: '25:00'}}]) {
    assert.throws(() => validateConfig({...structuredClone(config), ...broken}), /Invalid/);
  }
});

test('User proposal matches by name regardless of case, accents and word order; ambiguous names stay unmatched', () => {
  assert.equal(nameKey('Example  Alice'), nameKey('alice example'));
  assert.equal(nameKey('Zoë Example'), nameKey('Zoe Example'));
  const proposal = proposeUsers(
    [{id: A, fullName: 'Alice Example'}, {id: B, fullName: 'Twin'}, {id: stranger, fullName: 'Solo'}],
    [{accountId: 'acc-a', displayName: 'Example Alice'}, {accountId: 'acc-t1', displayName: 'Twin'}, {accountId: 'acc-t2', displayName: 'Twin'}],
    [{trelloMemberId: A, jiraAccountId: 'acc-a', displayName: 'x', confirmed: true}],
    {trello: {id: A, fullName: 'Alice Example'}, jira: {accountId: 'acc-a', displayName: 'Example Alice'}});
  assert.deepEqual(proposal.users, [{trelloMemberId: A, jiraAccountId: 'acc-a', displayName: 'Alice Example', confirmed: true}]);
  assert.deepEqual(proposal.noMatch, {trello: ['Twin', 'Solo'], jira: ['Twin', 'Twin']});
  assert.equal(proposal.tokenOwner, 'Alice Example');
});

test('Gate: FT3 operations use add and remove routes and refuse a stale plan or a foreign label or member', async t => {
  const board = demoConfig().trello.boardId;
  const f = fixture(t, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith('/1/labels/')) return json({idBoard: url.pathname.endsWith('/other') ? 'elsewhere' : board});
    if (url.pathname.endsWith('/members')) return json([{id: A}]);
    if (url.pathname.endsWith('/labels')) return init?.method === 'POST' ? json({id: 'new'}) : json([{name: 'Exists'}]);
    if (url.pathname.startsWith('/rest/')) return init?.method !== 'GET' ? new Response(null, {status: 204}) : json({id: issueId, fields: {project: {id: '20001'}, security: null, labels: ['b', 'a'], assignee: null, duedate: null}});
    return json({id: cardId, idBoard: board, closed: false, idLabels: ['2', '1'], idMembers: [], due: null});
  });
  const pair = f.store.addPair(f.config.flow, cardId, issueId).id;
  await f.gate.execute({provider: 'jira', action: 'label-update', issueId, add: ['c'], remove: ['a']}, {pair, expected: ['a', 'b']});
  await f.gate.execute({provider: 'jira', action: 'assignee', issueId, accountId: 'acc-a'}, {pair, expected: null});
  await f.gate.execute({provider: 'jira', action: 'duedate', issueId, value: '2026-11-20'}, {pair, expected: null});
  await f.gate.execute({provider: 'trello', action: 'add-label', cardId, childId: 'lab'}, {pair, expected: ['1', '2']});
  await f.gate.execute({provider: 'trello', action: 'add-member', cardId, childId: A}, {pair, expected: []});
  await f.gate.execute({provider: 'trello', action: 'due', cardId, value: '2026-11-20T16:00:00Z'}, {pair, expected: null});
  await f.gate.execute({provider: 'trello', action: 'create-label', boardId: board, name: 'Missing'}, {pair, expected: undefined});
  assert.deepEqual(f.writes().map(w => [w.method, w.path, w.body]), [
    ['PUT', `/rest/api/3/issue/${issueId}`, {update: {labels: [{add: 'c'}, {remove: 'a'}]}}],
    ['PUT', `/rest/api/3/issue/${issueId}/assignee`, {accountId: 'acc-a'}],
    ['PUT', `/rest/api/3/issue/${issueId}`, {fields: {duedate: '2026-11-20'}}],
    ['POST', `/1/cards/${cardId}/idLabels`, {value: 'lab'}],
    ['POST', `/1/cards/${cardId}/idMembers`, {value: A}],
    ['PUT', `/1/cards/${cardId}`, {due: '2026-11-20T16:00:00.000Z'}],
    ['POST', '/1/labels', {idBoard: board, name: 'Missing', color: null}]]);
  assert.deepEqual(f.store.recentWrites().map(row => row.field).reverse(), ['labels', 'assignee', 'due', 'labels', 'members', 'due', 'board-label']);
  const before = f.writes().length;
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'label-update', issueId, add: ['c'], remove: []}, {pair, expected: ['a']}), /Stale plan/);
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'label-update', issueId, add: ['has space'], remove: []}, {pair, expected: ['a', 'b']}), /Invalid Jira label/);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'add-label', cardId, childId: 'other'}, {pair, expected: ['1', '2']}), /not a label of the card board/);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'add-member', cardId, childId: B}, {pair, expected: []}), /not a member of the card board/);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'create-label', boardId: board, name: 'Exists'}), /already exists/);
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'create-label', boardId: 'other', name: 'X'}), /Allowlist/);
  f.store.suspend(pair, 'Card archived');
  await assert.rejects(f.gate.execute({provider: 'trello', action: 'due', cardId, value: null}, {pair, expected: null}), /suspended/);
  assert.equal(f.writes().length, before);
});

test('labelsHandler reads board labels afresh each cycle: rename, deletion and duplicate names never act on stale ids', async t => {
  const f = fixture(t);
  f.config.users = [];
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  f.store.setBaseline(pair.id, 'labels', []);
  let labelReads = 0;
  let boardLabels: {id: string; name: string; color: null}[] = [{id: 'l1', name: 'Finance', color: null}, {id: 'l2', name: 'Ops', color: null}];
  const added: string[] = [];
  const runtime = {
    gate: f.gate,
    jira: {url: () => 'https://example.atlassian.net/browse/DEMO-1'},
    trello: {
      labels: async () => { labelReads++; return boardLabels.map(l => ({...l})); },
      addLabel: async (_cardId: string, labelId: string) => { added.push(labelId); return {sent: true, value: {}}; }
    }
  } as unknown as CycleContext['runtime'];
  const runCycle = async (issueLabels: string[]) => {
    const card = {id: cardId, idBoard: f.config.trello.boardId, idList: f.config.trello.defaultListId, name: 'x', desc: '', shortLink: 'abc', closed: false, dateLastActivity: '2026-12-20T00:00:00Z', url: 'https://trello.com/c/abc', labels: [], idMembers: []};
    const issue = {id: issueId, key: 'DEMO-1', fields: {project: {id: f.config.jira.projectId}, security: null, summary: 'x', updated: '2026-12-20T00:01:00Z', created: '2026-12-20T00:00:00Z', description: null, status: {id: '10100', name: 'Backlog', statusCategory: {key: 'new'}}, labels: issueLabels, assignee: null}};
    const c: CycleContext = {config: f.config, store: f.store, runtime, pairs: [pair], cards: [card], issues: [issue], cardMap: new Map([[cardId, card]]), issueMap: new Map([[issueId, issue]])};
    await labelsHandler.run(c);
  };
  await runCycle([]);
  assert.equal(labelReads, 1);
  boardLabels = [{id: 'l1', name: 'Legal', color: null}, {id: 'l2', name: 'Ops', color: null}];
  await runCycle(['Finance']);
  assert.equal(labelReads, 2);
  assert.deepEqual(added, []);
  boardLabels = [{id: 'l1', name: 'Legal', color: null}];
  await runCycle(['Ops']);
  assert.equal(labelReads, 3);
  assert.deepEqual(added, []);
  boardLabels = [{id: 'l1', name: 'Legal', color: null}, {id: 'l3', name: 'Legal', color: null}];
  await runCycle(['Legal']);
  assert.equal(labelReads, 4);
  assert.deepEqual(added, []);
  assert.equal(f.store.baseline(pair.id, 'labels')?.heldReason, null);
});

test('peopleHandler caches display-only board members across cycles while WriteGate blocks adding a removed member', async t => {
  const f = fixture(t);
  f.config.users = [];
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  f.store.setBaseline(pair.id, 'people', {members: [], assignee: null});
  let memberReads = 0;
  let boardMembers = [{id: stranger, fullName: 'Shared'}];
  const runtime = {
    gate: f.gate,
    jira: {url: () => 'https://example.atlassian.net/browse/DEMO-1'},
    trello: {members: async () => { memberReads++; return boardMembers; }}
  } as unknown as CycleContext['runtime'];
  const runCycle = async (cardMembers: string[]) => {
    const card = {id: cardId, idBoard: f.config.trello.boardId, idList: f.config.trello.defaultListId, name: 'x', desc: '', shortLink: 'abc', closed: false, dateLastActivity: '2026-12-20T00:00:00Z', url: 'https://trello.com/c/abc', labels: [], idMembers: cardMembers};
    const issue = {id: issueId, key: 'DEMO-1', fields: {project: {id: f.config.jira.projectId}, security: null, summary: 'x', updated: '2026-12-20T00:00:00Z', created: '2026-12-20T00:00:00Z', description: null, status: {id: '10100', name: 'Backlog', statusCategory: {key: 'new'}}, labels: [], assignee: null}};
    const c: CycleContext = {config: f.config, store: f.store, runtime, pairs: [pair], cards: [card], issues: [issue], cardMap: new Map([[cardId, card]]), issueMap: new Map([[issueId, issue]])};
    await peopleHandler.run(c);
  };
  await runCycle([stranger]);
  await runCycle([stranger]);
  assert.equal(memberReads, 1, 'Second cycle reuses runtime-cached display members');
  boardMembers = [...boardMembers, {id: 'd'.repeat(24), fullName: 'Newcomer'}];
  await runCycle([stranger, 'd'.repeat(24)]);
  assert.equal(memberReads, 2);

  const removedMember = 'e'.repeat(24);
  const f2 = fixture(t, async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === 'GET' && path.endsWith(`/cards/${cardId}`)) return json({id: cardId, idBoard: f.config.trello.boardId, closed: false, idMembers: []});
    if (init?.method === 'GET' && path.endsWith(`/boards/${f.config.trello.boardId}/members`)) return json([]);
    if (init?.method === 'GET' && path.startsWith(`/rest/api/3/issue/${issueId}`)) return json({id: issueId, fields: {project: {id: f.config.jira.projectId}, security: null, summary: 'x'}});
    throw new Error(`Unexpected ${init?.method} ${path}`);
  });
  const pair2 = f2.store.addPair(f2.config.flow, cardId, issueId);
  await assert.rejects(f2.gate.execute({provider: 'trello', action: 'add-member', cardId, childId: removedMember}, {pair: pair2.id, expected: []}), /not a member of the card board/);
  assert.equal(f2.writes().length, 0);
});

test('peopleHandler refreshes board members at most once per cycle when multiple cards carry an unknown former member', async t => {
  const f = fixture(t);
  f.config.users = [];
  const formerMember = '9'.repeat(24);
  const pairs = [1, 2, 3].map(n => {
    const cId = `${n}`.repeat(24), iId = `${90000 + n}`;
    const pair = f.store.addPair(f.config.flow, cId, iId);
    f.store.setBaseline(pair.id, 'people', {members: [], assignee: null});
    return {pair, cId, iId};
  });
  let memberReads = 0;
  const runtime = {
    gate: f.gate,
    jira: {url: (key: string) => `https://example.atlassian.net/browse/${key}`},
    trello: {members: async () => { memberReads++; return [{id: stranger, fullName: 'Active'}]; }}
  } as unknown as CycleContext['runtime'];
  const buildContext = (cardMembers: string[]): CycleContext => {
    const cards = pairs.map(({cId}) => ({id: cId, idBoard: f.config.trello.boardId, idList: f.config.trello.defaultListId, name: 'x', desc: '', shortLink: 'abc', closed: false, dateLastActivity: '2026-12-20T00:00:00Z', url: 'https://trello.com/c/abc', labels: [], idMembers: cardMembers}));
    const issues = pairs.map(({iId}, idx) => ({id: iId, key: `DEMO-${idx + 1}`, fields: {project: {id: f.config.jira.projectId}, security: null, summary: 'x', updated: '2026-12-20T00:00:00Z', created: '2026-12-20T00:00:00Z', description: null, status: {id: '10100', name: 'Backlog', statusCategory: {key: 'new'}}, labels: [], assignee: null}}));
    return {config: f.config, store: f.store, runtime, pairs: pairs.map(p => p.pair), cards, issues, cardMap: new Map(cards.map(c => [c.id, c])), issueMap: new Map(issues.map(i => [i.id, i]))};
  };
  await peopleHandler.run(buildContext([stranger]));
  assert.equal(memberReads, 1);
  await peopleHandler.run(buildContext([formerMember]));
  assert.equal(memberReads, 2, 'Three cards with the same unknown former member must trigger exactly one member refresh in the cycle');
});
