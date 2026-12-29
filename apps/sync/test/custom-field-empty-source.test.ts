/* eslint-disable @typescript-eslint/no-explicit-any */
// A clear is a change from a value to empty. A side that never had a value clears nothing and holds nothing:
// a new card without a cost centre beside Jira's default is a quiet, stable state.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './provider-fake.ts';
import { cannotBeEmpty, customDecision, customEmpty, customFieldsHandler, customKey } from '../fields/custom-fields.ts';
import { fid, J1, J2, jid, o1, o2, rig, selectSchema, side } from './custom-field-rig.ts';

const mapping = (direction: 'both' | 'trelloToJira' | 'jiraToTrello', jiraClearable?: boolean): any => ({trelloFieldId: fid, trelloType: 'list', jiraFieldId: jid, jiraSchema: selectSchema, direction, jiraClearable});
const jiraDefault = {defaultValue: {id: J2.id}};
const noWrites = (cycle: {jira: unknown[]; trello: unknown[]}) => assert.deepEqual([cycle.jira.length, cycle.trello.length], [0, 0]);

test('Decision: only a change from a value to empty is a clear', () => {
  for (const direction of ['both', 'trelloToJira'] as const) {
    const removed = customDecision(mapping(direction, false), {value: o1, jiraValue: o1}, side(null), side(o1));
    assert.deepEqual([removed.decision, removed.cannotClear], [{kind: 'write', target: 'jira', value: null}, true], 'a value removed on the card');
    assert.equal(customDecision(mapping(direction, true), {value: o1, jiraValue: o1}, side(null), side(o1)).cannotClear, false);
    for (const jiraClearable of [true, false, undefined]) {
      const never = customDecision(mapping(direction, jiraClearable), {value: null, jiraValue: o1}, side(null), side(o1));
      assert.deepEqual([never.decision, never.cannotClear], [{kind: 'keep'}, false], 'empty in the baseline too: nothing to do');
    }
  }
  assert.deepEqual(customDecision(mapping('both'), {value: o1, jiraValue: null}, side(o1), side(null)).decision, {kind: 'keep'}, 'an issue that was always empty');
  assert.deepEqual(customDecision(mapping('both'), {value: o1, jiraValue: o1}, side(o1), side(null)).decision, {kind: 'write', target: 'trello', value: null}, 'a value removed in Jira');
  assert.deepEqual([null, false, 0, '', o1].map(value => customEmpty({}, value)), [true, false, false, false, false]);
  assert.deepEqual([null, false, true].map(value => customEmpty({valueMap: {true: 'Yes', false: null}}, value)), [true, true, false]);
});

test('A new card without a value keeps Jira\'s default, without write or hold, for both jiraClearable settings', async t => {
  for (const jiraClearable of [true, false]) {
    const r = rig(t, 'trelloToJira', {jiraClearable}, jiraDefault);
    const created = [r.created('trello', null, J2), r.created('trello', null, J2)], adopted = r.add(null, J2);
    for (let n = 0; n < 4; n++) {
      noWrites(await r.cycle());
      assert.deepEqual(r.f.store.heldFields(), [], `no hold in cycle ${n + 1}`);
    }
    assert.ok([...created, adopted].every(p => p.jira().id === J2.id && p.option() === null), 'the default stays');
    assert.deepEqual([...created, adopted].map(p => [p.base()?.value, p.base()?.jiraValue, p.base()?.heldReason]), Array(3).fill([null, o2, null]));
    // The first value on the card is an ordinary change.
    r.edit(created[0], o1); r.edit(adopted, o1);
    assert.deepEqual((await r.cycle()).jira.map(put => [put.issue, put.quiet, put.value.id]), [[created[0].issueId, false, J1.id], [adopted.issueId, false, J1.id]]);
    noWrites(await r.cycle());
    assert.deepEqual([created[0].base()?.value, created[1].jira().id, r.f.store.heldFields()], [o1, J2.id, []]);
  }
});

test('Two-way: nothing at the start of a new card without a value; a later value on either side syncs', async t => {
  for (const jiraClearable of [true, false]) {
    const r = rig(t, 'both', {jiraClearable}, jiraDefault);
    const cardFirst = r.created('trello', null, J2), issueFirst = r.created('trello', null, J2);
    for (let n = 0; n < 3; n++) noWrites(await r.cycle());
    assert.deepEqual([cardFirst.option(), cardFirst.jira().id, issueFirst.option(), r.f.store.heldFields()], [null, J2.id, null, []], 'the default is neither cleared nor copied to the card');
    r.edit(cardFirst, o1); r.setJira(issueFirst, J1);
    const next = await r.cycle();
    assert.deepEqual(next.jira.map(put => [put.issue, put.quiet, put.value.id]), [[cardFirst.issueId, false, J1.id]]);
    assert.deepEqual(next.trello.map((write: any) => [write.path, write.body]), [[`/1/cards/${issueFirst.cardId}/customField/${fid}/item`, {idValue: o1}]]);
    assert.deepEqual([cardFirst.base()?.value, issueFirst.base()?.value], [o1, o1]);
    noWrites(await r.cycle());
  }
});

test('A real clear, a value removed on the card, still clears a clearable Jira field', async t => {
  for (const direction of ['trelloToJira', 'both'] as const) for (const jiraClearable of [true, undefined]) {
    const r = rig(t, direction, {jiraClearable}, jiraDefault);
    const p = r.stored(r.add(null, J1), o1), fromIntent = r.stored(r.created('trello', null, J1), o1);
    const first = await r.cycle();
    assert.deepEqual(first.jira.map(put => [put.issue, put.quiet, put.value]), [[p.issueId, false, null], [fromIntent.issueId, false, null]]);
    assert.deepEqual([p.jira(), p.base()?.value, p.base()?.jiraValue, fromIntent.jira(), r.f.store.heldFields()], [null, null, null, null, []]);
    noWrites(await r.cycle());
  }
});

test('A real clear of a non-clearable Jira field is held while the card stays empty; the next value on either side ends it', async t => {
  const r = rig(t, 'both', {jiraClearable: false});
  const refused = (p: any) => r.f.store.cursor(r.f.config.flow, `clearRefused:${p.pair.id}:${r.key}`);
  const cardNext = r.stored(r.add(null, J1), o1), issueNext = r.stored(r.add(null, J1), o1), never = r.created('trello', null, J2);
  for (let n = 0; n < 3; n++) {
    noWrites(await r.cycle());
    assert.deepEqual([cardNext.holds()[1], issueNext.holds()[1], never.holds()[1]], [cannotBeEmpty, cannotBeEmpty, undefined], `cycle ${n + 1}: the removed values are held, the never set card is not`);
  }
  assert.deepEqual([cardNext.jira().id, cardNext.base()?.value, cardNext.base()?.jiraValue, cardNext.base()?.heldReason, refused(cardNext)], [J1.id, null, o1, null, true], 'both sides are recorded, no reactivate is needed');
  r.edit(cardNext, o2); r.setJira(issueNext, J2);
  const next = await r.cycle();
  assert.deepEqual(next.jira.map(put => [put.issue, put.value.id]), [[cardNext.issueId, J2.id]]);
  assert.deepEqual(next.trello.map((write: any) => write.body), [{idValue: o2}]);
  assert.deepEqual([cardNext.holds()[1], issueNext.holds()[1], refused(cardNext) ?? null, refused(issueNext) ?? null, r.f.store.heldFields()], [undefined, undefined, null, null, []]);
  noWrites(await r.cycle());

  // One-way: a Jira edit does not reach the card, so the removed value stays open.
  const oneWay = rig(t, 'trelloToJira', {jiraClearable: false}), p = oneWay.stored(oneWay.add(null, J1), o1);
  noWrites(await oneWay.cycle());
  oneWay.setJira(p, J2);
  noWrites(await oneWay.cycle());
  assert.deepEqual([p.holds()[1], p.jira().id], [cannotBeEmpty, J2.id]);
  // Made clearable afterwards: the recorded state is not cleared in retrospect, and nothing is held.
  oneWay.mapping.jiraClearable = true;
  noWrites(await oneWay.cycle());
  assert.deepEqual([p.holds()[1], p.jira().id], [undefined, J2.id]);
});

test('Existing pairs held only because the card never had a value lose the hold on their next cycle', async t => {
  for (const direction of ['trelloToJira', 'both'] as const) {
    const r = rig(t, direction, {jiraClearable: false}, jiraDefault);
    // As the handler left them before: both sides stored, the record hold raised again every cycle.
    const pairs = [r.stored(r.add(null, J2), null, o2), r.stored(r.created('trello', null, J2), null, o2), r.stored(r.created('jira', null, J2), null, o2)];
    for (const p of pairs) r.f.store.hold('jira', p.issueId, r.key, cannotBeEmpty);
    assert.equal(r.f.store.heldFields().length, 3);
    for (let n = 0; n < 2; n++) {
      noWrites(await r.cycle());
      assert.deepEqual(r.f.store.heldFields(), []);
    }
    assert.ok(pairs.every(p => p.jira().id === J2.id && p.option() === null && p.base()?.value === null && p.base()?.jiraValue === o2));
  }
});

test('Symmetric: an issue that never had a value never clears the card; a value removed in Jira does', async t => {
  for (const direction of ['both', 'jiraToTrello'] as const) {
    const r = rig(t, direction);
    const p = r.created('jira', o1, null), removed = r.stored(r.add(o1, null), o1);
    const first = await r.cycle();
    assert.deepEqual([first.jira.length, first.trello.map((write: any) => [write.path, write.body])], [0, [[`/1/cards/${removed.cardId}/customField/${fid}/item`, {idValue: ''}]]], 'only the real clear is written');
    for (let n = 0; n < 2; n++) noWrites(await r.cycle());
    assert.deepEqual([p.option(), p.jira(), p.base()?.value, p.base()?.jiraValue, removed.option(), r.f.store.heldFields()], [o1, null, o1, null, null, []]);
    r.setJira(p, J2);
    assert.deepEqual((await r.cycle()).trello.map((write: any) => write.body), [{idValue: o2}], 'the first Jira value is an ordinary change');
  }
});

test('Lab Priority through the engine: a default beside an empty card is quiet for stored and new pairs; a chosen priority still reaches the card', async t => {
  const s = setup(t);
  const high = '4'.repeat(24), medium = '5'.repeat(24); // The fake's default priority is 3 (Medium).
  const m: any = {trelloFieldId: fid, trelloType: 'list', jiraFieldId: 'priority', jiraSchema: {type: 'priority', system: 'priority'}, direction: 'both', jiraClearable: false, optionMap: {[high]: '2', [medium]: '3'}};
  s.f.config.customFields = [m];
  const key = customKey(m), flow = s.f.config.flow;
  let n = 0;
  const pair = (origin?: 'trello' | 'jira', priority = '3') => {
    const card = s.seed(s.card(++n)), issue = s.seed(s.issue(n));
    issue.fields.priority = {id: priority};
    const stored = s.f.store.addPair(flow, card.id, issue.id);
    if (origin) s.f.store.setIntentStatus(s.f.store.prepareIntent(flow, origin, origin === 'trello' ? card.id : issue.id, origin === 'trello' ? 'jira' : 'trello', {}).id, 'complete', stored.id);
    return {card, issue, id: stored.id};
  };
  const old = Array.from({length: 3}, () => pair('jira'));
  for (const p of old) { s.f.store.setBaseline(p.id, key, null, null, medium); s.f.store.hold('jira', p.issue.id, key, cannotBeEmpty); }
  const fromIssue = pair('jira'), fromCard = pair('trello'), chosen = pair('jira', '2');
  const run = async () => { const before = s.writes().length; await s.cycle([customFieldsHandler]); return s.writes().slice(before); };
  const first = await run();
  assert.deepEqual(first.map((write: any) => [write.path, write.body]), [[`/1/cards/${chosen.card.id}/customField/${fid}/item`, {idValue: high}]]);
  assert.deepEqual(s.f.store.heldFields(), [], 'the old holds are gone after one cycle and no new one is raised');
  for (let cycle = 0; cycle < 2; cycle++) assert.deepEqual([(await run()).length, s.f.store.heldFields()], [0, []]);
  assert.ok([...old, fromIssue, fromCard].every(p => s.issues.get(p.issue.id).fields.priority.id === '3' && s.cards.get(p.card.id).customFieldItems.length === 0));
  assert.deepEqual([fromIssue, fromCard].map(p => [s.f.store.baseline(p.id, key)?.value, s.f.store.baseline(p.id, key)?.jiraValue]), [[null, medium], [null, medium]]);
});
