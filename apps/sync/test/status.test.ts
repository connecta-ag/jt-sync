import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../config.ts';
import { threeWay } from '../field-sync.ts';
import { archiveHandler, listFor, statusHandler, statusValues } from '../fields/status.ts';
import { reactivatePair } from '../reactivate.ts';
import { setup } from './provider-fake.ts';
import type { WriteRow } from '../store.ts';
import { cardId, fixture, issueId, demoConfig } from './fixture.ts';

const config = demoConfig();
const list = (name: string) => config.trello.lists.find(item => item.name.includes(name))!.id;
const [backlog, doing, done, sync, blocked] = [list('Backlog'), list('Doing'), list('Done'), list('Sync Test'), list('Blocked')];
const side = (value: string) => ({value, updatedAt: '2026-11-13T12:00:00Z'});

test('Status group rule: the card list group decides, ordinary lists first, new cards start in the default list', () => {
  assert.equal(listFor(config, '10506'), doing);
  assert.equal(listFor(config, '3'), doing); // In Progress belongs to the Doing group.
  assert.equal(listFor(config, '10100'), backlog);
  assert.equal(listFor(config, '10100', sync), sync); // Already in a list whose group holds the status.
  assert.equal(listFor(config, '10100', config.trello.defaultListId), sync);
  assert.equal(listFor(config, '10506', config.trello.defaultListId), doing);
  assert.equal(listFor(config, 'unknown'), undefined);
  assert.deepEqual(statusValues(config, {idList: blocked}, {fields: {status: {id: '10506'}}}), {trello: undefined, jira: doing});
  assert.equal(config.status.doneStatusId, '10001');
  assert.equal(listFor(config, '10001'), done);
});

test('Status three-way compares groups: a status change inside the group writes nothing', () => {
  const values = statusValues(config, {idList: doing}, {fields: {status: {id: '3'}}});
  assert.deepEqual(threeWay(doing, side(values.trello!), side(values.jira!)), {kind: 'store', value: doing});
  const moved = statusValues(config, {idList: done}, {fields: {status: {id: '3'}}});
  assert.deepEqual(threeWay(doing, side(moved.trello!), side(moved.jira!)), {kind: 'write', target: 'jira', value: done});
});

test('Suspension: the gate refuses every write of a suspended pair; reactivation stores both sides and writes nothing', async t => {
  const f = fixture(t);
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  f.store.setBaseline(pair.id, 'title', 'old');
  f.store.suspend(pair.id, 'Card archived');
  await assert.rejects(f.gate.execute({provider: 'jira', action: 'summary', issueId, value: 'new'}, {pair: pair.id, expected: undefined}), /suspended/);
  assert.equal(f.writes().length, 0);
  f.store.reactivate(pair.id, {title: {trello: 'card title', jira: 'issue title'}});
  assert.equal(f.store.suspension(pair.id), undefined);
  const base = f.store.baseline(pair.id, 'title')!;
  assert.deepEqual([base.value, base.jiraValue], ['card title', 'issue title']);
  // Until one side changes, the differing sides are kept.
  assert.deepEqual(threeWay(base.value, side('card title'), side('issue title'), undefined, base.jiraValue), {kind: 'keep'});
  assert.deepEqual(threeWay(base.value, side('card title'), side('issue edit'), undefined, base.jiraValue), {kind: 'write', target: 'trello', value: 'issue edit'});
  f.store.setBaseline(pair.id, 'title', 'agreed');
  assert.equal(f.store.baseline(pair.id, 'title')!.jiraValue, 'agreed');
  assert.equal(f.writes().length, 0);
});

// Fake provider over the real Http, clients and write gate: the provider itself answers the status write with HTTP 400.
const otherList = (s: ReturnType<typeof setup>, current: string, status = '10100') => s.f.config.status.lists.find((list: any) => list.listId !== current && !list.statusIds.includes(status))!;
const statusRows = (s: ReturnType<typeof setup>): WriteRow[] => s.f.store.writesAfter(0).filter((row: WriteRow) => row.field === 'status');
const statusHolds = (s: ReturnType<typeof setup>) => (s.f.store.heldFields() as {field: string; reason: string}[]).filter(row => row.field === 'status');

test('A definitely rejected status write holds that pair\'s status until reactivate; other pairs and later edits sync', async t => {
  const s = setup(t), {c, i, pair} = s.original();
  const c2 = s.seed(s.card(2, 'DEMO-8 ⁃ second')), i2 = s.seed(s.issue(8, 'second'));
  const pair2 = s.f.store.addPair(s.f.config.flow, c2.id, i2.id);
  for (const [p, card] of [[pair, c], [pair2, c2]] as const) s.f.store.setBaseline(p.id, 'status', card.idList);
  const target = otherList(s, c.idList);
  c.idList = c2.idList = target.listId;
  s.writeErrors.set(`POST /rest/api/3/issue/${i.id}/transitions`, 400);
  for (let n = 0; n < 4; n++) await s.cycle([statusHandler]);
  assert.deepEqual(statusRows(s).map(row => [row.pair_id, row.outcome]), [[pair.id, 'rejected'], [pair2.id, 'applied']], 'One rejected attempt, never repeated; the other pair is written');
  assert.match(s.f.store.baseline(pair.id, 'status')!.heldReason!, /rejected the status write \(HTTP 400\)/);
  assert.ok(statusHolds(s).some(row => /HTTP 400/.test(row.reason)), 'The hold is visible in the status output');
  assert.equal(s.f.store.baseline(pair2.id, 'status')!.heldReason, null);
  assert.equal(s.f.store.pauseReason(s.f.config.flow), undefined);

  // Recovery through reactivate: both current sides become the baseline, nothing is sent; the next edit syncs again.
  s.writeErrors.clear();
  await reactivatePair(s.f.config, s.f.store, s.runtime, pair.id);
  assert.deepEqual(statusHolds(s), []);
  await s.cycle([statusHandler]);
  assert.equal(statusRows(s).length, 2, 'Reactivation alone sends nothing');
  c.idList = s.f.config.status.lists.find((list: any) => list.listId !== target.listId && list.listId !== s.f.config.trello.defaultListId && list.defaultStatusId !== '10100')!.listId;
  c.dateLastActivity = new Date().toISOString();
  await s.cycle([statusHandler]);
  assert.deepEqual(statusRows(s).at(-1)!.outcome, 'applied');
  assert.equal(i.fields.status.id, s.f.config.status.lists.find((list: any) => list.listId === c.idList)!.defaultStatusId);
});

test('A rejected Trello move holds the status; a 429 does not', async t => {
  const s = setup(t), {c, i, pair} = s.original();
  s.f.store.setBaseline(pair.id, 'status', c.idList);
  const target = otherList(s, c.idList);
  i.fields.status.id = target.defaultStatusId; i.fields.updated = new Date().toISOString();
  s.writeErrors.set(`PUT /1/cards/${c.id}`, 429);
  await s.cycle([statusHandler]);
  assert.equal(s.f.store.baseline(pair.id, 'status')!.heldReason, null, 'A 429 is retried later, not held');
  s.writeErrors.set(`PUT /1/cards/${c.id}`, 400);
  for (let n = 0; n < 3; n++) await s.cycle([statusHandler]);
  assert.deepEqual(statusRows(s).map(row => row.http_status), [429, 400], 'The 429 is retried, the 400 is sent once');
  assert.match(s.f.store.baseline(pair.id, 'status')!.heldReason!, /HTTP 400/);
  assert.equal(c.idList, s.f.config.trello.defaultListId);
});

test('A rejected archive Done transition is held, not resent each cycle, and sent again only after reactivate', async t => {
  const s = setup(t), {c, i, pair} = s.original();
  s.f.store.setBaseline(pair.id, 'status', c.idList);
  c.closed = true;
  s.writeErrors.set(`POST /rest/api/3/issue/${i.id}/transitions`, 400);
  for (let n = 0; n < 3; n++) await s.cycle([archiveHandler, statusHandler]);
  assert.equal(statusRows(s).length, 1);
  assert.match(s.f.store.baseline(pair.id, 'status')!.heldReason!, /archive Done transition \(HTTP 400\)/);
  assert.equal(s.f.store.suspension(pair.id), undefined, 'The pair is not reported as archived and done');
  s.writeErrors.clear();
  await reactivatePair(s.f.config, s.f.store, s.runtime, pair.id);
  await s.cycle([archiveHandler, statusHandler]);
  assert.equal(i.fields.status.id, s.f.config.status.doneStatusId);
  assert.ok(s.f.store.suspension(pair.id));
  assert.deepEqual(statusRows(s).map(row => row.outcome), ['rejected', 'applied']);
});
