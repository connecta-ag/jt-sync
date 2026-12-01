/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../config.ts';
import { attachmentsHandler } from '../attachments.ts';
import { customFieldsHandler } from '../fields/custom-fields.ts';
import { descriptionHandler } from '../fields/description.ts';
import { dueHandler } from '../fields/due.ts';
import { labelsHandler } from '../fields/labels.ts';
import { peopleHandler } from '../fields/people.ts';
import { statusHandler } from '../fields/status.ts';
import { titleHandler } from '../fields/title.ts';
import { appendAdf, appendMarkdown, parseAdf } from '../footer.ts';
import { cappedCyclesToPause, writesPerCycle } from '../gate.ts';
import { linkIntent } from '../intents.ts';
import { pairingHandler } from '../pairing.ts';
import { cardId, fixture, issueId, demoConfig } from './fixture.ts';
import { doc, now, p, setup } from './provider-fake.ts';

// FT7 recheck (14 November): F1 bounded by how a pair was established, F2 spread over cycles by the soft write limit,
// and the small points N1 to N4. The fake provider is the recheck's own, ported to provider-fake.ts.
const handlers = [pairingHandler, titleHandler, descriptionHandler, statusHandler, peopleHandler, labelsHandler, dueHandler, attachmentsHandler, customFieldsHandler];
const hold = (s: any, id: string) => s.f.store.heldFields().find((h: any) => h.record_id === id && h.field === 'create')?.reason;
function intentFor(s: any, c: any, status = 'unknown') { const i = s.f.store.prepareIntent(s.f.config.flow, 'trello', c.id, 'jira', {title: c.name, origin: s.cl(c)}); s.f.store.setIntentStatus(i.id, status); return i; }
function copied(s: any, n: number, o: any) { const c = s.seed(s.card(n, o.c.name, o.c.desc)); c.creationType = 'copyCard'; c.sourceId = o.c.id; return c; }
function rich(s: any, c: any) {
  const cfg = s.f.config; cfg.footerFields = demoConfig().footerFields;
  c.idList = cfg.status.lists.find((l: any) => l.defaultStatusId === '10506').listId; c.idMembers = [cfg.users.find((u: any) => u.confirmed).trelloMemberId];
  c.labels = [{id: 'aaaaaaaaaaaaaaaaaaaaaaab', name: 'Label A', color: null}]; c.idLabels = c.labels.map((l: any) => l.id); c.due = '2026-12-01T16:00:00.000Z';
  c.attachments = [{id: 'file1', name: 'File', url: 'https://example.invalid/file'}];
  c.customFieldItems = [{idCustomField: cfg.customFields[0].trelloFieldId, idValue: Object.keys(cfg.customFields[0].optionMap)[0]}, ...cfg.footerFields.map((m: any) => ({idCustomField: m.trelloFieldId, value: {text: 'Human field value'}}))];
}
/** A stored, settled pair whose card a person moves to another list. */
function moved(s: any, n: number) {
  const c = s.seed(s.card(n, `DEMO-${n} ⁃ ordinary ${n}`)), i = s.seed(s.issue(n, `ordinary ${n}`));
  const pair = s.f.store.addPair(s.f.config.flow, c.id, i.id); s.f.store.setPairDetails(pair.id, i.key, c.url);
  c.desc = appendMarkdown('Human', s.jl(i)); i.fields.description = appendAdf(doc(p('Human')), s.cl(c));
  s.f.store.setBaseline(pair.id, 'title', `ordinary ${n}`); s.f.store.setBaseline(pair.id, 'status', c.idList);
  c.idList = s.f.config.status.lists.find((l: any) => l.defaultStatusId === '10506').listId;
  return {c, i, pair};
}
const writesOf = (s: any) => s.writes().length;
async function cycles(s: any, n: number, list = handlers) { const sent: number[] = []; for (let k = 0; k < n; k++) { const before = writesOf(s); await s.cycle(list); sent.push(writesOf(s) - before); } return sent; }

test('F2 (a): three rich copies plus twenty list moves: no pause, everything written within two cycles', async t => {
  const s = setup(t), o = s.original(); s.f.store.suspend(o.pair.id, 'test isolates original');
  for (let n = 2; n <= 4; n++) rich(s, copied(s, n, o));
  const pairs = Array.from({length: 20}, (_, k) => moved(s, 10 + k));
  const sent = await cycles(s, 3);
  assert.equal(s.f.store.pauseReason(s.f.config.flow), undefined);
  assert.equal(sent[0], writesPerCycle);
  assert.equal(sent[2], 0, 'nothing left after two cycles');
  assert.ok(pairs.every(({i}) => i.fields.status.id === '10506'));
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 24);
  assert.ok(!s.f.store.recentWrites(500).some((w: any) => w.outcome === 'rejected'));
  const status = s.f.store.status(s.f.config.flow) as any;
  assert.equal(status.writeLimit.perCycle, 40);
  assert.ok(s.f.store.writeSummary().some((row: any) => row.outcome === 'deferred'));
});

test('F2 (b): thirty recovered creates in one cycle: no pause, all repaired within two cycles', async t => {
  const s = setup(t);
  for (let n = 1; n <= 30; n++) { const c = s.seed(s.card(n, 'source ' + n)); intentFor(s, c); s.seed(s.issue(100 + n, c.name, appendAdf(null, s.cl(c)))); }
  const sent = await cycles(s, 3, [pairingHandler, titleHandler]);
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 30);
  assert.equal(s.f.store.pauseReason(s.f.config.flow), undefined);
  assert.deepEqual(sent, [40, 20, 0]);
  assert.ok(s.f.store.pairs(s.f.config.flow).every((pair: any) => s.f.store.pairEstablished(pair.id) === 'creator'));
});

test('F2 (c): sixty cards moved at once: no pause, all sixty transitions in two cycles; the hard check at 50 is never reached', async t => {
  const s = setup(t), pairs = Array.from({length: 60}, (_, k) => moved(s, 10 + k));
  const sent = await cycles(s, 3, [statusHandler]);
  assert.deepEqual(sent, [40, 20, 0]);
  assert.ok(pairs.every(({i}) => i.fields.status.id === '10506'));
  assert.equal(s.f.store.pauseReason(s.f.config.flow), undefined);
  assert.ok(s.f.store.recentWrites(500).filter((w: any) => w.outcome === 'applied').length === 60);
});

test('F2 (d): three hundred pending writes: the flow pauses after the fifth capped cycle, with the reason', async t => {
  const s = setup(t); Array.from({length: 300}, (_, k) => moved(s, 10 + k));
  const sent = await cycles(s, 6, [statusHandler]);
  assert.deepEqual(sent, [40, 40, 40, 40, 40, 0]);
  assert.equal(s.f.store.pauseReason(s.f.config.flow), `demo-flow: Flow breaker: the limit of ${writesPerCycle} writes per cycle was reached in ${cappedCyclesToPause} consecutive cycles`);
  assert.ok(!/50 writes/.test(s.f.store.pauseReason(s.f.config.flow)));
});

test('F2 (e): an issue with eleven mapped labels pairs without a pause', async t => {
  const s = setup(t); s.boardLabels.length = 0;
  for (let n = 1; n <= 11; n++) s.boardLabels.push({id: n.toString(16).padStart(24, '0'), idBoard: s.f.config.trello.boardId, name: 'label' + n, color: null});
  const i = s.seed(s.issue(7)); i.fields.labels = s.boardLabels.map((l: any) => l.name);
  await cycles(s, 2);
  assert.equal(s.f.store.pauseReason(s.f.config.flow), undefined);
  const card = s.cards.get(s.f.store.pairs(s.f.config.flow)[0].card_id);
  assert.equal(card.idLabels.length, 11);
});

test('F2 (f): one label added and removed eleven times in ten minutes still pauses the flow', async t => {
  const f = fixture(t);
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  const label = 'b'.repeat(24);
  let refused: unknown;
  try {
    for (let n = 0; n < 11; n++) await f.gate.execute({provider: 'trello', action: n % 2 ? 'remove-label' : 'add-label', cardId, childId: label}, {pair: pair.id, expected: []});
  } catch (error) { refused = error; }
  assert.match(String((refused as Error)?.message), new RegExp(`field labels:${label}, ten writes`));
  assert.match(f.store.pauseReason(f.config.flow)!, /ten writes in ten minutes/);
});

test('F2 (g): a pair at the end of the order is served within two cycles while the head stays busy', async t => {
  const s = setup(t), head = Array.from({length: 45}, (_, k) => moved(s, 10 + k));
  const tail = moved(s, 200); tail.c.idList = s.f.config.trello.defaultListId; s.f.store.setBaseline(tail.pair.id, 'status', tail.c.idList);
  tail.i.fields.summary = 'changed by a person'; tail.i.fields.updated = new Date(now + 1000).toISOString();
  let served = 0;
  for (let k = 1; k <= 3 && !served; k++) {
    await s.cycle([titleHandler, statusHandler]);
    if (tail.c.name === 'DEMO-200 ⁃ changed by a person') served = k;
    // The head stays busy: every served card is moved again by a person.
    for (const pair of head) if (pair.i.fields.status.id === '10506') { pair.i.fields.status.id = '10100'; s.f.store.setBaseline(pair.pair.id, 'status', s.f.config.trello.defaultListId); pair.c.idList = s.f.config.status.lists.find((l: any) => l.defaultStatusId === '10506').listId; }
  }
  assert.ok(served >= 1 && served <= 2, `served in cycle ${served}`);
  assert.equal(s.f.store.pauseReason(s.f.config.flow), undefined);
});

test('F1: a same-account clone alone in search may be adopted by the guess; the genuine issue is then held as a possible mispairing, never cleaned', async t => {
  const s = setup(t), c = s.seed(s.card(1, 'source')); intentFor(s, c);
  const real = s.seed(s.issue(7, 'source', appendAdf(doc(p('Human')), s.cl(c))));
  const clone = s.seed(s.issue(8, 'CLONE - source', structuredClone(real.fields.description)));
  s.hiddenIssues.add(real.id); await s.cycle([pairingHandler, titleHandler]);
  // Accepted residual: with the genuine issue hidden from search, the guess picks the clone.
  const pair = s.f.store.pairs(s.f.config.flow)[0];
  assert.equal(pair.issue_id, clone.id);
  assert.equal(s.f.store.pairEstablished(pair.id), 'creator');
  const before = structuredClone(real.fields.description), cardsBefore = s.writes().filter((w: any) => w.method === 'POST' && w.path === '/1/cards').length;
  s.hiddenIssues.delete(real.id);
  for (let k = 0; k < 3; k++) await s.cycle([pairingHandler, titleHandler]);
  assert.deepEqual(real.fields.description, before, 'the genuine issue is not cleaned');
  assert.equal(s.writes().filter((w: any) => w.method === 'POST' && w.path === '/1/cards').length, cardsBefore, 'no further card');
  assert.ok(s.writes().every((w: any) => !w.path.endsWith('/' + real.id)));
  assert.match(hold(s, real.id), new RegExp(`Possible mispairing, check pair ${pair.id}`));
  const view = s.f.store.cursor(s.f.config.flow, 'intakeView') as any;
  assert.ok(view.held.some((row: any) => row.id === real.id && /check pair/.test(row.reason)));
});

test('F1: provider clock six minutes behind the host: the window uses provider time, so genuine and same-account clone are both candidates and held', async t => {
  for (const withClone of [false, true]) {
    await t.test(withClone ? 'genuine and clone' : 'genuine alone', async t => {
      const s = setup(t), c = s.seed(s.card(1, 'source')); s.clock.skewMs = -360_000;
      s.loseCreate(); await s.cycle();
      const intent = s.f.store.intentFor(s.f.config.flow, 'trello', c.id);
      assert.equal(intent.status, 'unknown');
      const genuine = [...s.issues.values()].find((i: any) => parseAdf(i.fields.description).some(link => link.id === c.id)) as any;
      genuine.fields.created = new Date(Date.now() - 360_000).toISOString();
      if (withClone) s.seed(s.issue(9, 'CLONE', structuredClone(genuine.fields.description), Date.now() - 360_000 + 120_000));
      await s.cycle();
      if (withClone) { assert.equal(s.f.store.pairs(s.f.config.flow).length, 0); assert.match(hold(s, c.id), /Multiple counterparts/); }
      else assert.equal(s.f.store.pairs(s.f.config.flow)[0]?.issue_id, genuine.id);
      assert.equal(s.writes().filter((w: any) => w.method === 'POST').length, 1, 'never sent again');
    });
  }
});

test('F1: a destination with two origin markers, and an issue with a clone link, are never accepted', async t => {
  const s = setup(t), a = s.seed(s.card(1, 'a')), b = s.seed(s.card(2, 'b')); intentFor(s, a); intentFor(s, b);
  s.seed(s.issue(7, 'mixed', doc(...appendAdf(null, s.cl(a)).content, ...appendAdf(null, s.cl(b)).content)));
  await s.cycle();
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 0);
  assert.equal(s.writes().length, 0);
  const t2 = setup(t), c = t2.seed(t2.card(1, 'source')); intentFor(t2, c);
  const clone = t2.seed(t2.issue(8, 'CLONE - source', appendAdf(null, t2.cl(c))));
  clone.fields.issuelinks = [{type: {name: 'Cloners', inward: 'is cloned by', outward: 'clones'}, outwardIssue: {id: '1007'}}];
  await t2.cycle();
  assert.equal(t2.f.store.pairs(t2.f.config.flow).length, 0);
  assert.match(hold(t2, c.id), /not created by the engine account/);
});

test('F1: a pair stored by intent link gives no authority to clean a copy of it', async t => {
  const s = setup(t), c = s.seed(s.card(1, 'source')), intent = intentFor(s, c, 'held');
  const chosen = s.seed(s.issue(7, 'source', appendAdf(doc(p('Human')), s.cl(c))));
  await linkIntent(s.f.config, s.f.store, s.runtime, intent.id, chosen.key);
  const pair = s.f.store.pairs(s.f.config.flow)[0];
  assert.equal(s.f.store.pairEstablished(pair.id), 'manual');
  const other = s.seed(s.issue(8, 'CLONE - source', structuredClone(chosen.fields.description)));
  const before = structuredClone(other.fields.description);
  await s.cycle(); await s.cycle();
  assert.deepEqual(other.fields.description, before);
  assert.match(hold(s, other.id), new RegExp(`Possible mispairing, check pair ${pair.id}`));
  assert.equal(s.writes().length, 0);
});

test('N1: intent link checks membership across flows and leaves no recovery cursor when refused', async t => {
  const s = setup(t), c = s.seed(s.card(1)), intent = intentFor(s, c), i = s.seed(s.issue(7, 'target', appendAdf(null, s.cl(c))));
  s.f.store.addPair('other-flow', s.card(99).id, i.id);
  await assert.rejects(linkIntent(s.f.config, s.f.store, s.runtime, intent.id, i.id), /another pair/);
  assert.equal(s.f.store.cursor(s.f.config.flow, `intentDestination:${intent.id}`), undefined);
  await s.cycle(); await s.cycle();
  assert.equal((s.f.store.cursor(s.f.config.flow, 'lastCycle') as any).status, 'complete');
  assert.equal(s.writes().length, 0);
});

test('N2: an unchanged dry run plan takes no intake slot; every waiting record is planned over the cycles', async t => {
  const s = setup(t); s.f.config.dryRun = true;
  for (let n = 1; n <= 6; n++) s.seed(s.card(n, 'ordinary ' + n, '', now + n));
  for (let n = 0; n < 3; n++) await s.cycle();
  assert.equal(s.f.store.intents(s.f.config.flow).length, 6);
  assert.equal(s.f.store.recentWrites(50).filter((w: any) => w.field === 'create').length, 6);
  assert.equal((s.f.store.cursor(s.f.config.flow, 'intakeView') as any).waiting.length, 0);
  assert.equal(s.writes().length, 0);
});

test('N3: a Trello creation read without its creator is read again and recovers', async t => {
  const s = setup(t), i = s.seed(s.issue(7));
  const intent = s.f.store.prepareIntent(s.f.config.flow, 'jira', i.id, 'trello', {title: i.fields.summary, origin: s.jl(i)}); s.f.store.setIntentStatus(intent.id, 'unknown');
  const c = s.seed(s.card(1, 'counterpart', appendMarkdown('', s.jl(i)))); c.creator = undefined;
  await s.cycle(); assert.equal(s.f.store.pairs(s.f.config.flow).length, 0);
  c.creator = 'engine'; await s.cycle();
  assert.equal(s.f.store.pairs(s.f.config.flow)[0]?.card_id, c.id);
});

test('N4: a pending create whose card became a template is dropped; a submitted one is still recovered', async t => {
  const s = setup(t), c = s.seed(s.card(1, 'now a template'));
  s.f.store.pause('*', 'unit pause'); await s.cycle();
  assert.equal(s.f.store.intentFor(s.f.config.flow, 'trello', c.id).status, 'pending');
  c.isTemplate = true; s.f.store.resume('*'); await s.cycle(); await s.cycle();
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 0);
  assert.equal(s.writes().length, 0);
  assert.equal(s.f.store.intentFor(s.f.config.flow, 'trello', c.id).status, 'abandoned');
  const t2 = setup(t), d = t2.seed(t2.card(2, 'template later')); t2.loseCreate(); await t2.cycle();
  d.isTemplate = true; await t2.cycle();
  assert.equal(t2.f.store.pairs(t2.f.config.flow)[0]?.card_id, d.id, 'a submitted create is recovered');
});

test('Intake fairness: creates that keep failing on 429 do not keep healthy records out', async t => {
  const s = setup(t);
  for (let n = 1; n <= 3; n++) { s.seed(s.card(n, 'reject ' + n, '', now + n)); s.rejectCreates.add('reject ' + n); }
  const healthy = s.seed(s.card(9, 'healthy', '', now + 900));
  for (let n = 0; n < 3; n++) await s.cycle();
  assert.ok(s.f.store.pairs(s.f.config.flow).some((pair: any) => pair.card_id === healthy.id));
  assert.equal(s.f.store.pauseReason(s.f.config.flow), undefined);
});
