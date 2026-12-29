/* eslint-disable @typescript-eslint/no-explicit-any */
// A custom field mapping added to a live flow: pairs without baseline and without create intent are aligned by
// customStart instead of held. The pure rule first, then the real handler, gate and clients over HTTP stubs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './provider-fake.ts';
import { customFieldsHandler, customKey, customStart, customStartPerCycle, noCounterpart, noCustomBaseline } from '../fields/custom-fields.ts';
import { early, fid, J1, J2, J9, jid, late, many, o1, o2, o3, rig, side, unmapped } from './custom-field-rig.ts';


// ---------------------------------------------------------------------------------------------
// The pure rule.
// ---------------------------------------------------------------------------------------------
test('Start rule: equal sides need no write and are stored at once', () => {
  for (const direction of ['both', 'trelloToJira', 'jiraToTrello'] as const) {
    assert.deepEqual(customStart({direction}, undefined, side(o1), side(o1)), {kind: 'baseline', value: o1, jiraValue: o1});
    assert.deepEqual(customStart({direction}, 'last-change-wins', side(null), side(null)), {kind: 'baseline', value: null, jiraValue: null});
  }
});

test('Start rule 1: a one-way mapping is led by its source, whatever the adoption rule and the change times', () => {
  for (const rule of [undefined, 'trello-leads', 'last-change-wins'] as const) {
    assert.deepEqual(customStart({direction: 'trelloToJira'}, rule, side(o1, early), side(o2, late)), {kind: 'write', target: 'jira', value: o1});
    assert.deepEqual(customStart({direction: 'jiraToTrello'}, rule, side(o1, late), side(o2, early)), {kind: 'write', target: 'trello', value: o2});
  }
  assert.deepEqual(customStart({direction: 'trelloToJira'}, undefined, side(o1), side(null)), {kind: 'write', target: 'jira', value: o1}, 'an empty target is filled');
  assert.deepEqual(customStart({direction: 'jiraToTrello'}, undefined, side(null), side(o2)), {kind: 'write', target: 'trello', value: o2});
});

test('Start rule 1: a two-way mapping is led by Trello by default, with last-change-wins by the record changed later', () => {
  for (const rule of [undefined, 'trello-leads'] as const) assert.deepEqual(customStart({direction: 'both'}, rule, side(o1, early), side(o2, late)), {kind: 'write', target: 'jira', value: o1});
  assert.deepEqual(customStart({direction: 'both'}, 'last-change-wins', side(o1, early), side(o2, late)), {kind: 'write', target: 'trello', value: o2});
  assert.deepEqual(customStart({direction: 'both'}, 'last-change-wins', side(o1, late), side(o2, early)), {kind: 'write', target: 'jira', value: o1});
  assert.deepEqual(customStart({direction: 'both'}, 'last-change-wins', side(o1, early), side(o2, early)), {kind: 'write', target: 'jira', value: o1}, 'equal times: Trello');
  assert.deepEqual(customStart({direction: 'both'}, 'last-change-wins', side(o1, 'no time'), side(o2, late)), {kind: 'hold', reason: noCustomBaseline}, 'unreadable times decide nothing');
  assert.deepEqual(customStart({direction: 'both'}, 'trello-leads', side(o1, 'no time'), side(o2, late)), {kind: 'write', target: 'jira', value: o1}, 'times are read only by last-change-wins');
});

test('Start rule 2: an empty leading value never clears the other side', () => {
  // Two-way: the empty leading side is filled from the other.
  assert.deepEqual(customStart({direction: 'both'}, undefined, side(null), side(o2)), {kind: 'write', target: 'trello', value: o2});
  assert.deepEqual(customStart({direction: 'both'}, 'last-change-wins', side(o1, early), side(null, late)), {kind: 'write', target: 'jira', value: o1});
  assert.deepEqual(customStart({direction: 'both'}, 'last-change-wins', side(null, late), side(o2, early)), {kind: 'write', target: 'trello', value: o2});
  // One-way: nothing is written, both sides are stored as they are.
  assert.deepEqual(customStart({direction: 'trelloToJira'}, undefined, side(null), side(o2)), {kind: 'baseline', value: null, jiraValue: o2});
  assert.deepEqual(customStart({direction: 'jiraToTrello'}, undefined, side(o1), side(null)), {kind: 'baseline', value: o1, jiraValue: null});
  // Other types: zero and an empty-looking text are values; only null is empty.
  assert.deepEqual(customStart({direction: 'trelloToJira'}, undefined, side(0), side(5)), {kind: 'write', target: 'jira', value: 0});
  assert.deepEqual(customStart({direction: 'both'}, undefined, side('card'), side('issue')), {kind: 'write', target: 'jira', value: 'card'});
});

test('Start rule 2: a checkbox whose false is the empty Jira value counts as empty when false', () => {
  const emptyFalse = {true: 'Yes', false: null}, explicit = {true: 'Yes', false: 'No'};
  assert.deepEqual(customStart({direction: 'both', valueMap: emptyFalse}, undefined, side(false), side(true)), {kind: 'write', target: 'trello', value: true}, 'the box is ticked, Jira is not cleared');
  assert.deepEqual(customStart({direction: 'trelloToJira', valueMap: emptyFalse}, undefined, side(false), side(true)), {kind: 'baseline', value: false, jiraValue: true});
  assert.deepEqual(customStart({direction: 'both', valueMap: emptyFalse}, undefined, side(true), side(false)), {kind: 'write', target: 'jira', value: true});
  assert.deepEqual(customStart({direction: 'both', valueMap: explicit}, undefined, side(false), side(true)), {kind: 'write', target: 'jira', value: false}, 'an explicit No is a value');
});

test('Start rule 3: a value without a mapped counterpart on either side is held, never written', () => {
  for (const direction of ['both', 'trelloToJira', 'jiraToTrello'] as const) for (const rule of [undefined, 'last-change-wins'] as const) {
    assert.deepEqual(customStart({direction}, rule, side(unmapped('trello')), side(o2)), {kind: 'hold', reason: noCounterpart});
    assert.deepEqual(customStart({direction}, rule, side(o1), side(unmapped('jira'))), {kind: 'hold', reason: noCounterpart});
    assert.deepEqual(customStart({direction}, rule, side(null), side(unmapped('jira'))), {kind: 'hold', reason: noCounterpart});
    assert.deepEqual(customStart({direction}, rule, side(unmapped('trello')), side(unmapped('jira'))), {kind: 'hold', reason: noCounterpart});
  }
});

// ---------------------------------------------------------------------------------------------
// Through the real handler, gate and clients.
// ---------------------------------------------------------------------------------------------

test('One-way from Trello: differing pairs are aligned 10 per cycle and quietly, equal pairs and Jira-only values stay', async t => {
  const r = rig(t);
  const differing = many(23, () => r.add(o1, J2)), equal = many(4, () => r.add(o2, J2)), jiraOnly = many(2, () => r.add(null, J2)), empty = r.add(null, null);
  const cycles = [await r.cycle(), await r.cycle(), await r.cycle(), await r.cycle()];
  assert.deepEqual(cycles.map(c => c.jira.length), [customStartPerCycle, 10, 3, 0]);
  assert.ok(cycles.every(c => c.trello.length === 0), 'the card is never written by a mapping from Trello');
  assert.ok(r.puts.every(put => put.quiet && put.value.id === J1.id), 'every alignment is a quiet edit to the card value');
  assert.ok(differing.every(p => p.jira().id === J1.id && p.base()?.value === o1 && p.base()?.heldReason === null));
  assert.ok(equal.every(p => p.jira().id === J2.id && p.base()?.value === o2), 'equal pairs are stored, never written');
  assert.ok(jiraOnly.every(p => p.jira().id === J2.id && p.option() === null), 'a value in Jira only is kept');
  assert.deepEqual(jiraOnly.map(p => [p.base()?.value, p.base()?.jiraValue]), [[null, o2], [null, o2]]);
  assert.deepEqual([empty.base()?.value, empty.base()?.jiraValue], [null, null]);
  assert.deepEqual(r.f.store.heldFields(), [], 'no hold at any pair');
  assert.equal(r.f.store.cursor(r.f.config.flow, 'cappedCycles') ?? 0, 0, 'the soft limit of the gate was never reached');
  assert.equal(r.f.store.writesAfter(0).filter((row: any) => row.outcome !== 'applied').length, 0, 'no deferred or rejected write');
});

test('Pairs without a write get their baseline in the first cycle, before the limit', async t => {
  const r = rig(t);
  const differing = many(12, () => r.add(o1, J2)), equal = many(3, () => r.add(o1, J1)), jiraOnly = r.add(null, J2);
  await r.cycle();
  assert.equal(differing.filter(p => p.base()).length, 10);
  assert.ok(differing.filter(p => !p.base()).every(p => p.jira().id === J2.id && p.holds().every(hold => hold === undefined)), 'the rest waits without hold or baseline');
  assert.ok(equal.every(p => p.base()?.value === o1) && jiraOnly.base());
});

test('After the first alignment: a card edit is an ordinary write, a Jira-only pair follows its first card value, Jira edits are not copied', async t => {
  const r = rig(t);
  const aligned = r.add(o1, J2), jiraOnly = r.add(null, J2);
  await r.cycle();
  r.edit(aligned, o2); r.edit(jiraOnly, o1);
  const next = await r.cycle();
  assert.deepEqual(next.jira.map(put => [put.issue, put.quiet, put.value.id]), [[aligned.issueId, false, J2.id], [jiraOnly.issueId, false, J1.id]], 'a later sync write notifies as before');
  aligned.issue().fields[jid] = J1; aligned.issue().fields.updated = new Date().toISOString();
  const last = await r.cycle();
  assert.deepEqual([last.jira.length, last.trello.length, aligned.option()], [0, 0, o2], 'one-way: the card keeps its value');
});

test('Two-way, Trello leads (default): Jira follows the card, an empty card is filled from Jira, nothing is cleared', async t => {
  const r = rig(t, 'both');
  const differs = r.add(o1, J2, {card: early, issue: late}), emptyCard = r.add(null, J2), emptyIssue = r.add(o1, null);
  const first = await r.cycle();
  assert.deepEqual(first.jira.map(put => [put.issue, put.quiet, put.value?.id]), [[differs.issueId, true, J1.id], [emptyIssue.issueId, true, J1.id]]);
  assert.deepEqual(first.trello.map((write: any) => [write.path, write.body]), [[`/1/cards/${emptyCard.cardId}/customField/${fid}/item`, {idValue: o2}]]);
  assert.deepEqual([differs, emptyCard, emptyIssue].map(p => [p.option(), p.jira().id, p.base()?.value]), [[o1, J1.id, o1], [o2, J2.id, o2], [o1, J1.id, o1]]);
  const second = await r.cycle();
  assert.deepEqual([second.jira.length, second.trello.length], [0, 0]);
  assert.deepEqual(r.f.store.heldFields(), []);
});

test('Two-way, last-change-wins: the record changed later leads; an empty later side is filled, not copied', async t => {
  const r = rig(t, 'both');
  r.f.config.adoption = {rule: 'last-change-wins'};
  const jiraLater = r.add(o1, J2, {card: early, issue: late}), cardLater = r.add(o1, J2, {card: late, issue: early}), emptyLater = r.add(o1, null, {card: early, issue: late});
  const first = await r.cycle();
  assert.deepEqual(first.trello.map((write: any) => [write.path, write.body]), [[`/1/cards/${jiraLater.cardId}/customField/${fid}/item`, {idValue: o2}]]);
  assert.deepEqual(first.jira.map(put => [put.issue, put.value.id]), [[cardLater.issueId, J1.id], [emptyLater.issueId, J1.id]]);
  assert.deepEqual([jiraLater, cardLater, emptyLater].map(p => [p.option(), p.jira().id, p.base()?.value]), [[o2, J2.id, o2], [o1, J1.id, o1], [o1, J1.id, o1]]);
});

test('The limit counts card writes and issue writes together, for the whole flow', async t => {
  const r = rig(t, 'both');
  const toJira = many(7, () => r.add(o1, J2)), toCard = many(7, () => r.add(null, J2));
  const first = await r.cycle(), second = await r.cycle(), third = await r.cycle();
  assert.deepEqual([first.jira.length + first.trello.length, second.jira.length + second.trello.length, third.jira.length + third.trello.length], [10, 4, 0]);
  assert.ok(toJira.every(p => p.jira().id === J1.id) && toCard.every(p => p.option() === o2));
});

test('An option without a mapped counterpart is held per pair, never written, and does not use up the limit', async t => {
  const r = rig(t, 'both');
  const boardOnly = many(6, () => r.add(o3, J2)), jiraOnly = many(6, () => r.add(o1, J9)), fine = many(10, () => r.add(o1, J2));
  const first = await r.cycle();
  assert.deepEqual([first.jira.length, first.trello.length], [10, 0], 'the ten mapped pairs behind the held ones are aligned in the same cycle');
  assert.ok(fine.every(p => p.jira().id === J1.id));
  assert.ok(boardOnly.every(p => p.holds()[0] === noCounterpart && !p.base() && p.jira().id === J2.id && p.option() === o3));
  assert.ok(jiraOnly.every(p => p.holds()[1] === noCounterpart && !p.base() && p.jira().id === J9.id && p.option() === o1));
  // The hold ends by itself once the value has a counterpart: the pair is then aligned.
  r.edit(boardOnly[0], o1);
  const second = await r.cycle();
  assert.deepEqual(second.jira.map(put => [put.issue, put.value.id]), [[boardOnly[0].issueId, J1.id]]);
  assert.deepEqual(boardOnly[0].holds(), [undefined, undefined]);
});

test('A write the gate refuses or Jira defers keeps the pair for the next cycle: no baseline, no hold', async t => {
  const r = rig(t);
  const stale = r.add(o1, J2), limited = r.add(o1, J2);
  // Jira changes between the cycle read and the gate's fresh read: the stale plan is refused, nothing is sent.
  r.s.onScope = (issue: string) => { if (issue === stale.issueId) stale.issue().fields[jid] = null; };
  r.s.reject.set(limited.issueId, 429);
  const first = await r.cycle();
  assert.deepEqual(first.jira.map(put => put.issue), [limited.issueId], 'only the rate limited edit was dispatched');
  assert.deepEqual([stale.base(), limited.base(), ...stale.holds(), ...limited.holds()], [undefined, undefined, undefined, undefined, undefined, undefined]);
  r.s.onScope = undefined; r.s.reject.clear(); r.f.advance(5_000);
  stale.issue().fields.updated = new Date().toISOString();
  const second = await r.cycle();
  assert.deepEqual(second.jira.map(put => [put.issue, put.quiet, put.value.id]), [[stale.issueId, true, J1.id], [limited.issueId, true, J1.id]]);
  assert.deepEqual([stale.base()?.value, limited.base()?.value], [o1, o1]);
});

test('A 4xx answer holds that pair as before and the others go on; a read-back that differs is held', async t => {
  const r = rig(t);
  const rejected = r.add(o1, J2), fine = r.add(o1, J2);
  r.s.reject.set(rejected.issueId, 400);
  const first = await r.cycle();
  assert.deepEqual(first.jira.map(put => [put.issue, put.quiet]), [[rejected.issueId, true], [rejected.issueId, false], [fine.issueId, true]], 'the refused quiet edit is tried once as a normal edit');
  assert.match(rejected.base()?.heldReason ?? '', /Provider rejected the custom:.* write \(HTTP 400\)/);
  assert.equal(rejected.jira().id, J2.id);
  assert.equal(fine.base()?.value, o1);
  assert.equal((await r.cycle()).jira.length, 0, 'held until reactivated');

  const other = rig(t), drifting = other.add(o1, J2);
  other.s.onScope = undefined;
  const original = other.f.jira.dispatch.bind(other.f.jira);
  // Jira accepts the edit and an automation rule sets another value at once.
  other.f.jira.dispatch = async (...args: any[]) => { const response = await original(...args); drifting.issue().fields[jid] = null; return response; };
  await other.cycle();
  assert.equal(drifting.base()?.heldReason, 'Custom field read-back differs; check both sides and reactivate');
});

test('Quiet edits: a refusal of notifyUsers=false is met once, then the alignment goes on with normal edits', async t => {
  const r = rig(t);
  const pairs = many(12, () => r.add(o1, J2));
  r.s.refuseQuiet = 403;
  const first = await r.cycle(), second = await r.cycle();
  assert.deepEqual(first.jira.map(put => put.quiet), [true, ...Array(10).fill(false)], 'one refused quiet edit, sent again as a normal one');
  assert.deepEqual(second.jira.map(put => put.quiet), [false, false]);
  assert.ok(pairs.every(p => p.jira().id === J1.id && p.base()?.value === o1 && p.base()?.heldReason === null));
  assert.equal(r.f.store.writesAfter(0).filter((row: any) => row.outcome === 'rejected').length, 1);
});

test('Edit metadata: a field that cannot be set is not written; the alignment waits an hour without baseline and without blocking the rest', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const r = rig(t);
  const pairs = many(12, () => r.add(o1, J2));
  r.s.editable = false;
  const first = await r.cycle();
  assert.deepEqual([first.jira.length, r.s.editReads], [0, 10], 'metadata reads are limited like the writes');
  const second = await r.cycle();
  assert.deepEqual([second.jira.length, r.s.editReads], [0, 12], 'the pairs behind the first ten are not starved');
  assert.ok(pairs.every(p => !p.base() && /cannot be set; the first alignment is tried again after one hour$/.test(p.holds()[1] ?? '')));
  await r.cycle();
  assert.equal(r.s.editReads, 12, 'no read while waiting');
  r.s.editable = true; now += 3_600_001;
  const later = [await r.cycle(), await r.cycle()];
  assert.deepEqual(later.map(c => c.jira.length), [10, 2]);
  assert.ok(pairs.every(p => p.jira().id === J1.id && p.base()?.value === o1 && p.holds()[1] === undefined));
});

test('An empty card at the first alignment is no clear: nothing is written or held, whatever jiraClearable says', async t => {
  for (const jiraClearable of [true, false]) {
    const r = rig(t, 'trelloToJira', {jiraClearable});
    const p = r.add(null, J2);
    for (let n = 0; n < 3; n++) {
      const quiet = await r.cycle();
      assert.deepEqual([quiet.jira.length, quiet.trello.length, p.base()?.value, p.base()?.jiraValue, ...p.holds()], [0, 0, null, o2, undefined, undefined]);
    }
    r.edit(p, o1);
    assert.deepEqual((await r.cycle()).jira.map(put => [put.quiet, put.value.id]), [[false, J1.id]]);
  }
});

test('Dry run: every alignment is planned and logged, nothing is written or stored, and a later real run starts unhindered', async t => {
  const r = rig(t);
  const pairs = many(12, () => r.add(o1, J2)), equal = r.add(o2, J2);
  r.f.config.dryRun = true;
  for (let n = 0; n < 2; n++) {
    const dry = await r.cycle();
    assert.deepEqual([dry.jira.length, dry.trello.length], [0, 0]);
  }
  const planned = r.f.store.writesAfter(0);
  assert.deepEqual([planned.length, planned.every((row: any) => row.outcome === 'dry-run' && row.field === r.key)], [24, true], 'all twelve are planned in each dry cycle');
  assert.ok(pairs.every(p => !p.base() && p.jira().id === J2.id && p.holds().every(hold => hold === undefined)));
  assert.equal(equal.base()?.value, o2);
  r.f.config.dryRun = false;
  assert.deepEqual([(await r.cycle()).jira.length, (await r.cycle()).jira.length], [10, 2]);
  assert.ok(pairs.every(p => p.jira().id === J1.id && p.base()?.value === o1));
});

test('As before: pairs with a create intent follow their origin, unlimited and with normal edits', async t => {
  const r = rig(t, 'both');
  const fromCards = many(12, () => r.created('trello', o1, J2)), fromIssue = r.created('jira', o1, J2);
  const first = await r.cycle();
  assert.deepEqual([first.jira.length, first.jira.every(put => !put.quiet && put.value.id === J1.id)], [12, true], 'twelve card values in one cycle');
  assert.deepEqual(first.trello.map((write: any) => write.body), [{idValue: o2}], 'an issue origin leads its card even where Trello leads adoption');
  assert.ok(fromCards.every(p => p.jira().id === J1.id) && fromIssue.option() === o2);
});

test('As before: pairs with a baseline are not limited, not quiet, and a reactivated difference is kept', async t => {
  const r = rig(t, 'both');
  const changed = many(12, () => r.stored(r.add(o1, J2), o2)), reactivated = r.stored(r.add(o1, J2), o1, o2), issueChanged = r.stored(r.add(o1, J2), o1);
  const first = await r.cycle();
  assert.deepEqual([first.jira.length, first.jira.every(put => !put.quiet && put.value.id === J1.id)], [12, true]);
  assert.deepEqual(first.trello.map((write: any) => [write.path, write.body]), [[`/1/cards/${issueChanged.cardId}/customField/${fid}/item`, {idValue: o2}]]);
  assert.deepEqual([reactivated.option(), reactivated.jira().id, reactivated.base()?.value, reactivated.base()?.jiraValue], [o1, J2.id, o1, o2]);
  assert.ok(changed.every(p => p.base()?.value === o1));
});

test('Through the engine: the limit is counted per cycle and starts again with the next one', async t => {
  const s = setup(t);
  const high = '4'.repeat(24), medium = '5'.repeat(24);
  const mapping: any = {trelloFieldId: fid, trelloType: 'list', jiraFieldId: 'priority', jiraSchema: {type: 'priority', system: 'priority'}, direction: 'trelloToJira', optionMap: {[high]: '2', [medium]: '3'}};
  s.f.config.customFields = [mapping];
  const pairs = many(12, n => {
    const card = s.seed(s.card(n + 1)), issue = s.seed(s.issue(n + 1));
    card.customFieldItems = [{idCustomField: fid, idValue: high}];
    return {issue, pair: s.f.store.addPair(s.f.config.flow, card.id, issue.id)};
  });
  const run = async () => { const before = s.writes().length; await s.cycle([customFieldsHandler]); return s.writes().slice(before); };
  const first = await run();
  assert.deepEqual([first.length, first.every((write: any) => write.method === 'PUT' && write.body.fields.priority.id === '2')], [10, true]);
  assert.equal((await run()).length, 2);
  assert.equal((await run()).length, 0);
  assert.ok(pairs.every(p => s.issues.get(p.issue.id).fields.priority.id === '2' && s.f.store.baseline(p.pair.id, customKey(mapping))?.value === high));
  assert.deepEqual(s.f.store.heldFields(), []);
});
