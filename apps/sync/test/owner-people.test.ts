/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { OwnerField, UserMapEntry } from '../config.ts';
import { decidePeople, ownerConflict, peopleHandler, simulatePeople, type OwnerInput } from '../fields/people.ts';
import { setup } from './provider-fake.ts';
import { intakeWorstCase, intakeWrites } from '../intake.ts';

const person = (id: string, letter: string, confirmed = true): UserMapEntry => ({trelloMemberId: id, jiraAccountId: `acc-${letter}`, displayName: letter, confirmed});
const [A, B, C, D, E] = ['a', 'b', 'c', 'd', 'e'].map(letter => letter.repeat(24));
const users = [person(A, 'a'), person(B, 'b'), person(C, 'c'), person(D, 'd'), person(E, 'e', false)]; // D is confirmed without an option.
const [optA, optB, optC, optX] = ['1', '2', '3', '9'].map(digit => digit.repeat(24));
const owner: OwnerField = {trelloFieldId: 'f'.repeat(24), options: [{optionId: optA, trelloMemberId: A}, {optionId: optB, trelloMemberId: B}, {optionId: optC, trelloMemberId: C}]};
const o = (optionId: string | null): OwnerInput => ({field: owner, optionId});
const decide = (members: string[], assignee: string | null, base: any, optionId: string | null, origin?: 'trello' | 'jira') => decidePeople(users, members, assignee, base, origin, o(optionId));

test('Owner rule 1: the owner leads at first sight and when it changes on the card', () => {
  assert.deepEqual(decide([A, B], 'acc-a', {members: [A, B], assignee: 'acc-a'}, optB), {kind: 'assign', accountId: 'acc-b', backfill: true}, 'baseline without owner key');
  assert.deepEqual(decide([B], null, undefined, optB, 'trello'), {kind: 'assign', accountId: 'acc-b'}, 'a new pair is bounded by intake, not by the backfill limit');
  assert.deepEqual(decide([A, B], 'acc-a', {members: [A, B], assignee: 'acc-a', owner: A}, optB), {kind: 'assign', accountId: 'acc-b'}, 'owner changed on the card');
  assert.deepEqual(decide([A, B], null, {members: [A, B], assignee: null, owner: A}, optB), {kind: 'assign', accountId: 'acc-b'}, 'owner changed, issue unassigned');
  assert.deepEqual(decide([A], 'acc-a', {members: [A], assignee: 'acc-a', owner: A}, optB), {kind: 'add-member', memberId: B, step: true}, 'the owner becomes a member first');
  assert.deepEqual(decide([A], 'acc-a', {members: [A], assignee: 'acc-a'}, optB), {kind: 'add-member', memberId: B, step: true, backfill: true});
  assert.deepEqual(decide([B], 'acc-b', {members: [B], assignee: 'acc-b'}, optB), {kind: 'none'}, 'owner and assignee agree');
  assert.deepEqual(decide([A], 'acc-unmapped', {members: [A], assignee: 'acc-unmapped', owner: null}, optA), {kind: 'assign', accountId: 'acc-a'}, 'an unmapped assignee is replaced by the owner');
});

test('Owner rule 2: a Jira reassignment sets the owner option when the owner did not change', () => {
  const base = {members: [A, B], assignee: 'acc-a', owner: A};
  assert.deepEqual(decide([A, B], 'acc-b', base, optA), {kind: 'set-owner', optionId: optB});
  assert.deepEqual(decide([A], 'acc-b', {members: [A], assignee: 'acc-a', owner: A}, optA), {kind: 'add-member', memberId: B, step: true}, 'the new assignee becomes a member first');
  assert.deepEqual(decide([A, B, D], 'acc-d', {...base, members: [A, B, D]}, optA), {kind: 'none'}, 'a confirmed person without option leaves the owner');
  assert.deepEqual(decide([A, B], 'acc-e', base, optA), {kind: 'none'}, 'an unconfirmed person leaves the owner');
  assert.deepEqual(decide([A, B], null, base, optA), {kind: 'none'}, 'an unassign never clears the owner');
  assert.deepEqual(decide([A, B], 'acc-a', base, optA), {kind: 'none'}, 'nothing changed');
});

test('Owner rule 3: both changed and disagree is held; both changed and agree is quiet', () => {
  const base = {members: [A, B, C], assignee: 'acc-a', owner: A};
  assert.deepEqual(decide([A, B, C], 'acc-c', base, optB), {kind: 'hold', reason: ownerConflict});
  assert.deepEqual(decide([A, B, C], null, base, optB), {kind: 'hold', reason: ownerConflict}, 'unassigned in Jira, owner changed on the card');
  assert.deepEqual(decide([A, B, C], 'acc-b', base, optB), {kind: 'none'});
  assert.deepEqual(decide([A, B, C], 'acc-c', {members: [A, B, C], assignee: 'acc-a'}, optB), {kind: 'assign', accountId: 'acc-b', backfill: true}, 'first sight: the owner leads');
});

test('Owner rule 4: an empty owner is filled, never cleared', () => {
  assert.deepEqual(decide([A], 'acc-a', {members: [A], assignee: 'acc-a'}, null), {kind: 'set-owner', optionId: optA, backfill: true}, 'first sight');
  assert.deepEqual(decide([A, B], 'acc-b', {members: [A, B], assignee: 'acc-a', owner: null}, null), {kind: 'set-owner', optionId: optB}, 'Jira changed');
  assert.deepEqual(decide([], 'acc-b', undefined, null, 'jira'), {kind: 'add-member', memberId: B, step: true}, 'a card made from an issue gets the member first');
  assert.deepEqual(decide([B], 'acc-b', undefined, null, 'jira'), {kind: 'set-owner', optionId: optB});
  assert.deepEqual(decide([A], 'acc-a', {members: [A], assignee: 'acc-a', owner: null}, null), {kind: 'none'}, 'seen and unchanged');
  assert.deepEqual(decide([A], 'acc-a', {members: [A], assignee: 'acc-a', owner: A}, null), {kind: 'none'}, 'cleared on the card: the issue keeps its assignee');
  assert.deepEqual(decide([D], 'acc-d', {members: [D], assignee: 'acc-d'}, null), {kind: 'none'}, 'an assignee without option');
  assert.deepEqual(decide([A], null, {members: [A], assignee: 'acc-a', owner: null}, null), {kind: 'none'}, 'an unassign leaves the empty owner');
});

test('Owner rule 5: where the member rule picks the first mapped member it picks the owner', () => {
  assert.deepEqual(decide([A, B], null, {members: [], assignee: null, owner: B}, optB), {kind: 'assign', accountId: 'acc-b'}, 'unassigned issue gets the owner');
  assert.deepEqual(decide([A], null, {members: [], assignee: null, owner: B}, optB), {kind: 'add-member', memberId: B, step: true}, 'the owner not on the card is added first');
  assert.deepEqual(decide([B, C], 'acc-a', {members: [A, B, C], assignee: 'acc-a', owner: C}, optC), {kind: 'assign', accountId: 'acc-c'}, 'the assignee left the card');
  assert.deepEqual(decide([], 'acc-a', {members: [A], assignee: 'acc-a', owner: A}, optA), {kind: 'none'}, 'the owner left the card: kept, not added back');
  assert.deepEqual(decide([A], 'acc-b', {members: [A], assignee: 'acc-a', owner: null}, optX), {kind: 'add-member', memberId: B}, 'unmapped owner: the member rule as before');
  assert.deepEqual(decidePeople(users, [A, B], null, {members: [], assignee: null}), {kind: 'assign', accountId: 'acc-a'}, 'without owner field: the first member');
});

test('Owner rule 8: an unmapped option does nothing and holds nothing', () => {
  assert.deepEqual(decide([A], 'acc-a', {members: [A], assignee: 'acc-a'}, optX), {kind: 'none'});
  assert.deepEqual(decide([A, B], 'acc-b', {members: [A, B], assignee: 'acc-a', owner: null}, optX), {kind: 'none'});
  assert.deepEqual(decide([A], 'acc-a', {members: [A], assignee: 'acc-a', owner: A}, ''), {kind: 'none'}, 'a value that is no option');
});

test('simulatePeople follows the handler step by step until nothing is left', () => {
  assert.deepEqual(simulatePeople(users, owner, {members: [A], assignee: 'acc-a', optionId: optB}, {members: [A], assignee: 'acc-a', owner: null}).writes,
    [{kind: 'add-member', memberId: B, step: true}, {kind: 'assign', accountId: 'acc-b'}]);
  assert.deepEqual(simulatePeople(users, owner, {members: [A, B], assignee: 'acc-b', optionId: optA}, {members: [A, B], assignee: null, owner: A}).writes, [{kind: 'set-owner', optionId: optB}]);
  assert.deepEqual(simulatePeople(users, undefined, {members: [A], assignee: null, optionId: null}, {members: [], assignee: null}).writes, [{kind: 'assign', accountId: 'acc-a'}]);
  assert.equal(simulatePeople(users, owner, {members: [A, B, C], assignee: 'acc-c', optionId: optB}, {members: [A, B, C], assignee: 'acc-a', owner: A}).held, ownerConflict);
});

// ---------------------------------------------------------------------------------------------
// Through the real handler, gate and clients over the fake providers.
// ---------------------------------------------------------------------------------------------
function rig(t: any, withOwner = true) {
  const s = setup(t);
  s.f.config.users = users;
  if (withOwner) s.f.config.owner = owner;
  const add = (n: number, members: string[], assignee: string | null, optionId: string | null, base?: unknown) => {
    const c = s.seed(s.card(n)), i = s.seed(s.issue(n));
    c.idMembers = [...members];
    if (optionId) c.customFieldItems = [{idCustomField: owner.trelloFieldId, idValue: optionId}];
    i.fields.assignee = assignee ? {accountId: assignee, displayName: assignee} : null;
    const pair = s.f.store.addPair(s.f.config.flow, c.id, i.id);
    s.f.store.setPairDetails(pair.id, i.key, c.url);
    if (base) s.f.store.setBaseline(pair.id, 'people', base);
    return {c, i, pair, base: () => s.f.store.baseline(pair.id, 'people')};
  };
  const run = async (): Promise<any[]> => { const before = s.writes().length; await s.cycle([peopleHandler]); return s.writes().slice(before); };
  return {...s, add, run};
}
const assigned = (w: any) => w.path.endsWith('/assignee') ? w.body.accountId : undefined;

test('Owner handler: first sight assigns the owner; a missing member is added first', async t => {
  const r = rig(t);
  const p = r.add(1, [A, B], 'acc-a', optB, {members: [A, B], assignee: 'acc-a'});
  const q = r.add(2, [A], 'acc-a', optB, {members: [A], assignee: 'acc-a'});
  let writes = await r.run();
  assert.deepEqual(writes.map(w => assigned(w) ?? w.path), ['acc-b', `/1/cards/${q.c.id}/idMembers`]);
  assert.deepEqual(p.base()?.value, {members: [A, B], assignee: 'acc-b', owner: B});
  assert.deepEqual(q.base()?.value, {members: [A], assignee: 'acc-a'}, 'the member step stores nothing');
  writes = await r.run();
  assert.deepEqual(writes.map(assigned), ['acc-b']);
  assert.deepEqual(q.base()?.value, {members: [A, B], assignee: 'acc-b', owner: B});
  assert.deepEqual(await r.run(), [], 'settled');
});

test('Owner handler: an owner change on the card reassigns; a Jira reassignment sets the option', async t => {
  const r = rig(t);
  const p = r.add(1, [A, B], 'acc-a', optB, {members: [A, B], assignee: 'acc-a', owner: A});
  const q = r.add(2, [A, B], 'acc-b', optA, {members: [A, B], assignee: 'acc-a', owner: A});
  const writes = await r.run();
  assert.equal(writes.length, 2);
  assert.equal(assigned(writes[0]), 'acc-b');
  assert.deepEqual([writes[1].method, writes[1].path, writes[1].body], ['PUT', `/1/cards/${q.c.id}/customField/${owner.trelloFieldId}/item`, {idValue: optB}]);
  assert.deepEqual(p.base()?.value, {members: [A, B], assignee: 'acc-b', owner: B});
  assert.deepEqual(q.base()?.value, {members: [A, B], assignee: 'acc-b', owner: B});
  assert.deepEqual(await r.run(), []);
  assert.equal(r.f.store.writesAfter(0).filter((row: any) => row.field === 'owner' && row.outcome === 'applied').length, 1);
});

test('Owner handler: a conflict holds the people field and nothing is written', async t => {
  const r = rig(t);
  const p = r.add(1, [A, B, C], 'acc-c', optB, {members: [A, B, C], assignee: 'acc-a', owner: A});
  assert.deepEqual(await r.run(), []);
  assert.equal(p.base()?.heldReason, ownerConflict);
  assert.deepEqual(p.base()?.value, {members: [A, B, C], assignee: 'acc-a', owner: A}, 'the old baseline is kept');
  r.cards.get(p.c.id).customFieldItems = [{idCustomField: owner.trelloFieldId, idValue: optC}];
  assert.deepEqual(await r.run(), [], 'held until reactivated, even when both sides agree again');
});

test('Owner handler: an empty owner is filled from the assignee, and a cleared owner is not refilled', async t => {
  const r = rig(t);
  const p = r.add(1, [A], 'acc-a', null, {members: [A], assignee: 'acc-a'});
  const q = r.add(2, [A], 'acc-a', null, {members: [A], assignee: 'acc-a', owner: A});
  const writes = await r.run();
  assert.deepEqual(writes.map(w => [w.path, w.body]), [[`/1/cards/${p.c.id}/customField/${owner.trelloFieldId}/item`, {idValue: optA}]]);
  assert.deepEqual(p.base()?.value, {members: [A], assignee: 'acc-a', owner: A});
  assert.deepEqual(q.base()?.value, {members: [A], assignee: 'acc-a', owner: null}, 'cleared on the card: the issue keeps its assignee');
  r.issues.get(q.i.id).fields.assignee = null;
  r.issues.get(q.i.id).fields.updated = new Date().toISOString();
  assert.deepEqual(await r.run(), [], 'an unassign never writes the owner');
});

test('Owner handler: without an owner field the card value is ignored, as before', async t => {
  const r = rig(t, false);
  const p = r.add(1, [A, B], 'acc-a', optB, {members: [A, B], assignee: 'acc-a'});
  const q = r.add(2, [A], 'acc-a', null, {members: [A], assignee: 'acc-a'});
  assert.deepEqual(await r.run(), []);
  assert.deepEqual(p.base()?.value, {members: [A, B], assignee: 'acc-a'}, 'no owner key is stored');
  assert.deepEqual(q.base()?.value, {members: [A], assignee: 'acc-a'});
});

test('Owner handler: switching the rule on writes at most 10 never seen pairs per cycle; seen pairs are not limited', async t => {
  const r = rig(t);
  const pairs = Array.from({length: 12}, (_, n) => r.add(n + 1, [B], null, optB, {members: [B], assignee: null}));
  const seen = r.add(20, [A, B], 'acc-a', optB, {members: [A, B], assignee: 'acc-a', owner: A});
  let writes = await r.run();
  assert.equal(writes.length, 11);
  assert.ok(writes.some(w => w.path === `/rest/api/3/issue/${seen.i.id}/assignee`), 'a change on a seen pair is not limited');
  assert.equal(pairs.filter(p => (p.base()?.value as any).owner === B).length, 10);
  assert.ok(pairs.filter(p => !Object.hasOwn(p.base()?.value as object, 'owner')).every(p => r.issues.get(p.i.id).fields.assignee === null), 'the rest waits, unchanged');
  writes = await r.run();
  assert.equal(writes.length, 2);
  assert.ok(pairs.every(p => (p.base()?.value as any).owner === B));
  assert.deepEqual(await r.run(), []);
});

test('Owner handler: a write the gate refuses keeps the old baseline', async t => {
  const r = rig(t);
  const p = r.add(1, [A, B], 'acc-a', optB, {members: [A, B], assignee: 'acc-a', owner: A});
  // Jira changes between the cycle read and the gate's fresh read: the gate refuses the stale plan.
  r.beforeGet((u: URL) => { if (u.pathname === `/rest/api/3/issue/${p.i.id}` && u.searchParams.get('fields')?.includes('assignee')) r.issues.get(p.i.id).fields.assignee = {accountId: 'acc-c'}; });
  assert.deepEqual(await r.run(), []);
  assert.equal(r.issues.get(p.i.id).fields.assignee.accountId, 'acc-c', 'the gate read the issue fresh before the write');
  assert.deepEqual(p.base()?.value, {members: [A, B], assignee: 'acc-a', owner: A});
  assert.equal(p.base()?.heldReason, null);
});

test('Owner gate: the owner field is written only to a mapped option, never cleared', async t => {
  const r = rig(t);
  const p = r.add(1, [A], 'acc-a', optA, {members: [A], assignee: 'acc-a', owner: A});
  const current = {idCustomField: owner.trelloFieldId, idValue: optA};
  for (const value of [{idValue: ''}, {idValue: optX}, {value: {text: 'x'}}, null]) {
    await assert.rejects(r.runtime.trello.setCustomField(p.c.id, owner.trelloFieldId, value, {pair: p.pair.id, oldValue: current, expected: current}), /mapped options/);
  }
  assert.equal(r.writes().length, 0);
});

test('Intake: an owner field counts one more people write per new record, for either origin', () => {
  const base = {users, customFields: [], labels: {map: [], createMissingBoardLabels: false}} as any;
  assert.equal(intakeWrites({...base, owner}, 'trello'), intakeWrites(base, 'trello') + 1);
  assert.equal(intakeWrites({...base, owner}, 'jira'), intakeWrites(base, 'jira') + 1);
  assert.equal(intakeWorstCase({...base, owner}), intakeWorstCase(base) + 1);
});

// A finished issue is assigned without a notification mail via the edit route with notifyUsers=false.
const quietAssigned = (w: any, issueId: string) => w.method === 'PUT' && w.path === `/rest/api/3/issue/${issueId}` ? w.body.fields.assignee.accountId : undefined;
test('People handler: an assignment on a finished issue is quiet, on an open issue it is a normal one', async t => {
  const r = rig(t, false);
  const done = r.add(1, [A], null, null, {members: [], assignee: null}), open = r.add(2, [B], null, null, {members: [], assignee: null});
  done.i.fields.status = {id: '10001', name: 'Done', statusCategory: {key: 'done'}};
  const writes = await r.run();
  assert.deepEqual(writes.map(w => quietAssigned(w, done.i.id) ?? assigned(w)), ['acc-a', 'acc-b']);
  assert.deepEqual(writes.map(w => w.path), [`/rest/api/3/issue/${done.i.id}`, `/rest/api/3/issue/${open.i.id}/assignee`]);
  assert.deepEqual(r.quietWrites, [`/rest/api/3/issue/${done.i.id}`], 'notifyUsers=false on the finished issue only');
  assert.equal(r.issues.get(done.i.id).fields.assignee.accountId, 'acc-a');
  assert.deepEqual(done.base()?.value, {members: [A], assignee: 'acc-a'});
  assert.deepEqual(await r.run(), [], 'settled');
});

test('People handler: a refused quiet assignment is sent again as a normal one, and the next goes the normal way at once', async t => {
  const r = rig(t, false);
  const p = r.add(1, [A], null, null, {members: [], assignee: null}), q = r.add(2, [B], null, null, {members: [], assignee: null});
  for (const x of [p, q]) x.i.fields.status = {id: '10001', name: 'Done', statusCategory: {key: 'done'}};
  r.writeErrors.set(`PUT /rest/api/3/issue/${p.i.id}`, 403);
  const writes = await r.run();
  assert.deepEqual(writes.map(w => w.path), [`/rest/api/3/issue/${p.i.id}`, `/rest/api/3/issue/${p.i.id}/assignee`, `/rest/api/3/issue/${q.i.id}/assignee`]);
  assert.deepEqual(r.quietWrites, [`/rest/api/3/issue/${p.i.id}`]);
  assert.deepEqual([r.issues.get(p.i.id).fields.assignee.accountId, r.issues.get(q.i.id).fields.assignee.accountId], ['acc-a', 'acc-b']);
  assert.equal(p.base()?.heldReason ?? null, null);
  assert.deepEqual(await r.run(), []);
});
