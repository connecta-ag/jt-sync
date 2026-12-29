import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAdoption, pairEvidence, startingValues, type AdoptRule } from '../adopt-apply.ts';
import { buildPlan, classify, foreignPrefix, renderReport, type AdoptionPlan } from '../adopt.ts';
import { ownsCard, ownsIssue, rawCardBody } from '../adopt-footer.ts';
import type { AdoptionInput } from '../adopt-read.ts';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import type { SyncConfig } from '../config.ts';
import { threeWay } from '../field-sync.ts';
import { cardBody, issueBody } from '../fields/description.ts';
import { appendAdf, appendMarkdown, type Adf } from '../footer.ts';
import type { WriteGate } from '../gate.ts';
import { cardTitle } from '../title.ts';
import { demoConfig, fixture } from './fixture.ts';

// Template-card board shapes using the synthetic project key. Customers copy a template
// card that is itself a synced pair: the copy starts with the template's title and Unito footer. Unito gives the copy
// its own issue and key, but an old editor state often puts the template's footer back.
const site = 'https://example.atlassian.net', sep = ' ⁃ ';
const unitoCard = (key: string) => `┆Card is synchronized with this [Jira Task](${site}/browse/${key})`;
const grey = [{type: 'textColor', attrs: {color: '#707070'}}];
const unitoIssue = (short: string) => ({type: 'paragraph', content: [
  {type: 'text', text: '┆'}, {type: 'text', text: 'Issue is synchronized with a ', marks: grey},
  {type: 'text', text: 'Trello card', marks: [{type: 'link', attrs: {href: `https://trello.com/c/${short}`}}, ...grey]}
]});
const para = (text: string) => ({type: 'paragraph', content: [{type: 'text', text}]});
const doc = (...content: Adf['content']): Adf => ({type: 'doc', version: 1, content});

const fixtureConfig: SyncConfig = demoConfig();
const config = (): SyncConfig => ({...structuredClone(fixtureConfig), footerFields: [], customFields: [], users: []});
const short = (n: number) => `card${String(n).padStart(4, '0')}`, key = (n: number) => `DEMO-${n}`;

/** Card n with the title key `titled` and a Unito footer naming issue `linked` (0: no footer). */
function card(n: number, titled: number, linked: number, extra: Partial<TrelloCard> = {}): TrelloCard {
  return {id: n.toString(16).padStart(24, 'a'), idBoard: fixtureConfig.trello.boardId, idList: fixtureConfig.status.lists[0].listId, name: `${key(titled)}${sep}Title ${n}`,
    desc: `Body ${n}` + (linked ? `\n\n${unitoCard(key(linked))}\n` : ''), shortLink: short(n), closed: false,
    dateLastActivity: '2026-12-01T10:00:00.000Z', url: `https://trello.com/c/${short(n)}/1-title`, idMembers: [], labels: [], due: null, customFieldItems: [], attachments: [], ...extra};
}
/** Issue n whose Unito footer names card `linked` (0: no footer). */
function issue(n: number, linked: number, extra: Partial<JiraIssue['fields']> = {}): JiraIssue {
  return {id: String(10000 + n), key: key(n), fields: {project: {id: fixtureConfig.jira.projectId}, security: null, summary: `Title ${linked || n}`, updated: '2026-12-01T09:00:00.000Z', created: '2026-01-01T00:00:00.000Z',
    description: doc(para(`Body ${linked || n}`), ...(linked ? [unitoIssue(short(linked))] : [])), labels: [], status: {id: fixtureConfig.status.lists[0].defaultStatusId, name: 'S', statusCategory: {key: 'new'}}, assignee: null, duedate: null, attachment: [], ...extra}};
}

/** In-memory clients and the full read, as in adopt-apply.test.ts: the runner's logic and the state file, without a provider. */
function world(cards: TrelloCard[], issues: JiraIssue[], options: {onCardRead?: (card: TrelloCard) => void; resolved?: AdoptionInput['resolved']} = {}) {
  const writes: string[] = [], clone = <T>(v: T) => structuredClone(v);
  const trello = {
    card: async (id: string) => { const c = cards.find(c => c.id === id)!; options.onCardRead?.(c); return clone(c); }, labels: async () => [], customFields: async () => [],
    setDescription: async (id: string, value: string) => { const c = cards.find(c => c.id === id)!; c.desc = value; writes.push(`trello ${c.shortLink}`); return {sent: true as const, value: clone(c)}; },
    clockOffsetMs: 0
  };
  const jira = {
    issue: async (id: string) => clone(issues.find(i => i.id === id || i.key === id)!), availableFields: async () => [],
    setDescription: async (id: string, value: Adf) => { const i = issues.find(i => i.id === id)!; i.fields.description = value; writes.push(`jira ${i.key}`); return {sent: true as const, value: undefined}; },
    clockOffsetMs: 0
  };
  const read = async (): Promise<AdoptionInput> => ({readAt: '2026-12-22T10:00:00.000Z', site, titleSeparator: sep, timeZone: 'Europe/Berlin',
    board: {id: fixtureConfig.trello.boardId, shortLink: fixtureConfig.trello.boardShortLink, name: 'Unit board', closed: false}, project: {id: fixtureConfig.jira.projectId, key: 'DEMO', name: 'Unit', issueTypes: []},
    lists: [], members: [], formerMembers: [], boardLabels: [], customFields: [], statuses: [], jiraUsers: [], jiraFields: [], resolved: options.resolved ?? {jira: {}, trello: {}},
    cards: cards.map(c => ({id: c.id, shortLink: c.shortLink, name: c.name, desc: c.desc, closed: c.closed, idList: c.idList, idMembers: [], labels: [], due: null, dateLastActivity: c.dateLastActivity, customFieldItems: [], comments: 0, attachments: 0})),
    issues: issues.map(i => ({id: i.id, key: i.key, issueType: 'Task', summary: i.fields.summary, description: clone(i.fields.description), status: {id: i.fields.status.id, name: i.fields.status.name, category: i.fields.status.statusCategory.key},
      assignee: null, labels: [], duedate: null, priority: null, security: i.fields.security !== null, updated: i.fields.updated, created: i.fields.created, comments: 0, attachments: 0, fields: {}}))});
  return {writes, trello: trello as never, jira: jira as never, read};
}
type World = ReturnType<typeof world>;
const sorted = async (w: World) => { const {cards, issues, pairs} = classify(await w.read()); return {cards, issues, pairs, classes: Object.fromEntries([...cards, ...issues].map(r => [r.ref, r.class])), pairOf: Object.fromEntries(pairs.map(p => [p.card.shortLink, p.issue.key]))}; };
const gateStub = () => ({beginCycle: async () => {}}) as unknown as WriteGate;
const run = (f: ReturnType<typeof fixture>, plan: AdoptionPlan, w: World, extra: Partial<Parameters<typeof applyAdoption>[2]> = {}) =>
  applyAdoption(config(), plan, {rule: 'trelloLeads', archived: 'suspended', dryRun: false, store: f.store, gate: gateStub(), trello: w.trello, jira: w.jira, read: w.read, ...extra});
const dry = (plan: AdoptionPlan, w: World, rule: AdoptRule = 'trelloLeads') =>
  applyAdoption(config(), plan, {rule, archived: 'suspended', dryRun: true, trello: w.trello, jira: w.jira, read: w.read});

// Template card 1433 with issue DEMO-1433 (a mutual pair), and two copies whose footers still name DEMO-1433.
const template = () => ({cards: [card(1433, 1433, 1433), card(1559, 1559, 1433), card(1560, 1560, 1433)], issues: [issue(1433, 1433), issue(1559, 1559), issue(1560, 1560)]});
const staleEvidence = (n: number, named = 1433) => `the card footer still names ${key(named)}, a leftover from the card it was copied from; its title carries ${key(n)} and ${key(n)} links back to it`;

test('Rule (c): copies of a paired template whose footers still name the template\'s issue pair with the issue their title names; the template pair stays mutual', async () => {
  const {cards, issues} = template(), w = world(cards, issues);
  const {classes, pairOf, pairs, cards: records} = await sorted(w);
  assert.deepEqual(classes, {card1433: 'mutual', card1559: 'repairable', card1560: 'repairable', 'DEMO-1433': 'mutual', 'DEMO-1559': 'repairable', 'DEMO-1560': 'repairable'});
  assert.deepEqual(pairOf, {card1433: 'DEMO-1433', card1559: 'DEMO-1559', card1560: 'DEMO-1560'});
  const copy = records.find(r => r.ref === 'card1559')!;
  assert.deepEqual([copy.detail, copy.pairWith, copy.titlePrefix, copy.links], [staleEvidence(1559), 'DEMO-1559', 'agrees', ['DEMO-1433']]);
  assert.equal(pairs.find(p => p.card.shortLink === 'card1559')!.staleFooter, 'DEMO-1433');
  assert.equal(pairs.find(p => p.card.shortLink === 'card1433')!.staleFooter, undefined);
  const plan = buildPlan(await w.read());
  assert.deepEqual([plan.counts.mutualPairs, plan.counts.repairablePairs, plan.footers.cardsToReplace, plan.footers.issuesToReplace], [1, 2, 3, 3]);
  assert.deepEqual(plan.repairable.map(r => [r.card, r.issue, r.evidence]), [['card1559', 'DEMO-1559', staleEvidence(1559)], ['card1560', 'DEMO-1560', staleEvidence(1560)]]);
  assert.ok(renderReport(plan).includes(`with [card card1559](https://trello.com/c/card1559): ${staleEvidence(1559)}.`), 'The report states the whole evidence sentence');
  // The compared body is the text above the stale footer.
  assert.deepEqual(plan.pairs.find(p => p.card === 'card1559')!.fields.filter(field => field.state !== 'equal').map(field => field.field), ['status']);
});

test('Rule (c): each missing part of the proof leaves the card unadopted, and its detail says which part is missing', async () => {
  const records = async (cards: TrelloCard[], issues: JiraIssue[], resolved?: AdoptionInput['resolved']) => {
    const s = await sorted(world(cards, issues, {resolved}));
    return {of: (ref: string) => { const r = [...s.cards, ...s.issues].find(r => r.ref === ref)!; return [r.class, r.detail]; }, pairs: s.pairOf};
  };
  const base = template(), templatePair = {card1433: 'DEMO-1433'};
  const oneSided = 'only the card links: DEMO-1433 and card card1433 link each other', missing = (n: number, why: string) => `; not paired with ${key(n)}, which the title names: ${why}`;
  // The title carries no key, the key of the issue the footer names, or a key that is not an issue of the project.
  // DEMO-1559 names the card in each case, and the detail says so: it is not "a copy that never got its own issue".
  for (const [name, detail] of [['A new title', oneSided + '; DEMO-1559 links this card'], [`DEMO-1433${sep}Title`, 'footer and title still name DEMO-1433, which links back to card1433; DEMO-1559 links this card'],
    [`DEMO-7777${sep}Title`, oneSided + '; DEMO-1559 links this card' + missing(7777, 'DEMO-7777 is not an issue of this project')]]) {
    const r = await records([base.cards[0], card(1559, 1559, 1433, {name})], [base.issues[0], base.issues[1]]);
    assert.deepEqual([r.of('card1559'), r.of('DEMO-1559')[0], r.pairs], [['oneSided', detail], 'oneSided', templatePair], name);
  }
  // The issue the title names has no footer, or its footer names another card.
  let r = await records([base.cards[0], base.cards[1]], [base.issues[0], issue(1559, 0)]);
  assert.deepEqual([r.of('card1559'), r.of('DEMO-1559')[0], r.pairs], [['oneSided', oneSided + missing(1559, 'DEMO-1559 has no footer link')], 'noLink', templatePair]);
  r = await records(base.cards, [base.issues[0], issue(1559, 1560), base.issues[2]]);
  assert.deepEqual([r.of('card1559'), r.pairs], [['oneSided', oneSided + missing(1559, 'DEMO-1559 does not link back to this card (it links card card1560)')], templatePair]);
  assert.deepEqual(r.of('card1560'), ['ambiguous', 'linked by several issues: DEMO-1559, DEMO-1560' + missing(1560, 'this card is also linked by DEMO-1559')]);
  // Another card's footer names the issue of the title (and that card is not itself proven to belong elsewhere).
  r = await records([...base.cards.slice(0, 2), card(1600, 1600, 1559)], base.issues.slice(0, 2));
  assert.deepEqual([r.of('card1559'), r.of('card1600')[0], r.pairs], [['oneSided', oneSided + missing(1559, 'DEMO-1559 is also named by the footer of card1600')], 'oneSided', templatePair]);
  // Another card's title carries the same key.
  r = await records([...base.cards.slice(0, 2), card(1601, 1559, 0)], base.issues.slice(0, 2));
  assert.deepEqual([r.of('card1559'), r.of('card1601')[0], r.pairs], [['oneSided', oneSided + missing(1559, 'DEMO-1559 is also named by the title of card1601')], 'noLink', templatePair]);
  // The issue the footer names links the card too (two issues claim it), or a third issue does.
  r = await records([base.cards[1]], [issue(1433, 1559), base.issues[1]]);
  assert.deepEqual([r.of('card1559'), r.of('DEMO-1433')[0], r.of('DEMO-1559')[0], r.pairs], [['ambiguous', 'linked by several issues: DEMO-1433, DEMO-1559' + missing(1559, 'this card is also linked by DEMO-1433')], 'ambiguous', 'ambiguous', {}]);
  r = await records(base.cards.slice(0, 2), [...base.issues.slice(0, 2), issue(1700, 1559)]);
  assert.deepEqual([r.of('card1559'), r.of('DEMO-1700')[0], r.pairs], [['ambiguous', 'linked by several issues: DEMO-1559, DEMO-1700' + missing(1559, 'this card is also linked by DEMO-1700')], 'ambiguous', templatePair]);
  // The issue the footer names is outside the project or cannot be read: what it links is unknown.
  for (const [resolved, detail] of [[{jira: {'DEMO-1433': {id: '5', key: 'OTHER-1', projectId: '42'}}, trello: {}}, 'links DEMO-1433, an issue of another project'], [{jira: {'DEMO-1433': null}, trello: {}}, 'links DEMO-1433, which cannot be read (deleted, moved or no access)']] as const) {
    r = await records([base.cards[1]], [base.issues[1]], resolved);
    assert.deepEqual([r.of('card1559'), r.of('DEMO-1559')[0], r.pairs], [['outside', detail + missing(1559, 'DEMO-1433 is outside the project or cannot be read, so what it links is unknown')], 'oneSided', {}]);
  }
  // The issue of the title has a security level (rule 8).
  r = await records(base.cards.slice(0, 2), [base.issues[0], issue(1559, 1559, {security: {id: '1'}})]);
  assert.deepEqual([r.of('card1559'), r.of('DEMO-1559')[0], r.pairs], [['oneSided', oneSided + missing(1559, 'DEMO-1559 has a security level')], 'security', templatePair]);
  // An engine-owned footer naming the other issue is never a leftover.
  const owned = card(1559, 1559, 0);
  owned.desc = appendMarkdown('Body 1559', {provider: 'jira', id: base.issues[0].id, url: `${site}/browse/DEMO-1433`});
  r = await records([base.cards[0], owned], base.issues.slice(0, 2));
  assert.deepEqual([r.of('card1559'), r.of('DEMO-1559')[0], r.pairs], [['oneSided', oneSided + missing(1559, 'the footer naming DEMO-1433 is the engine\'s own, not a leftover')], 'oneSided', templatePair]);
  // Two cards whose footers name each other's issue: neither proof stands alone, both stay listed.
  r = await records([card(1801, 1801, 1802), card(1802, 1802, 1801)], [issue(1801, 1801), issue(1802, 1802)]);
  assert.deepEqual([r.of('card1801'), r.of('card1802')[0], r.of('DEMO-1801')[0], r.of('DEMO-1802')[0], r.pairs],
    [['oneSided', 'only the card links: DEMO-1802 links another card' + missing(1801, 'DEMO-1801 is also named by the footer of card1802')], 'oneSided', 'oneSided', 'oneSided', {}]);
  // A paired card gets no such remark, and neither does a card whose footer and title agree.
  const paired = await sorted(world(base.cards, base.issues));
  assert.ok(paired.cards.every(c => !c.detail.includes('not paired with')));
});

// The shapes read on the board on 22 December 2026 (made-up ids): cards that still carry the template's footer and key.
const exactCopy = (n: number, of: number, extra: Partial<TrelloCard> = {}) => card(n, of, of, extra);
const neverGotIssue = (of: number) => `a copy that never got its own issue: footer and title still name ${key(of)}, which links back to ${short(of)}`;

test('The issue\'s own link decides: a template and its issue name each other, whatever copies still name the issue', async () => {
  // Shape 1: the template, its issue, and an archived copy that never got an issue of its own.
  let s = await sorted(world([card(735, 735, 735), exactCopy(736, 735, {closed: true})], [issue(735, 735)]));
  assert.deepEqual([s.classes, s.pairOf, s.pairs[0].kind], [{card0735: 'mutual', card0736: 'oneSided', 'DEMO-735': 'mutual'}, {card0735: 'DEMO-735'}, 'mutual']);
  assert.deepEqual([s.cards[1].detail, s.cards[1].titlePrefix, s.cards[1].archived, s.cards[1].pairWith], [neverGotIssue(735), 'agrees', true, undefined]);
  // Shape 2: the same, and an open card without footer whose title carries the template's key.
  s = await sorted(world([card(1385, 1385, 1385), exactCopy(1386, 1385, {closed: true}), card(1387, 1385, 0)], [issue(1385, 1385)]));
  assert.deepEqual([s.classes, s.pairOf], [{card1385: 'mutual', card1386: 'oneSided', card1387: 'noLink', 'DEMO-1385': 'mutual'}, {card1385: 'DEMO-1385'}]);
  assert.equal(s.cards[2].detail, 'no footer link; the title names DEMO-1385');
  // Shape 3: a former template, two archived exact copies, and an open card whose title names an issue that does not link back.
  const former = [card(895, 895, 895), exactCopy(896, 895, {closed: true}), exactCopy(897, 895, {closed: true}), card(1409, 1409, 895)];
  s = await sorted(world(former, [issue(895, 895), issue(1409, 0)]));
  assert.deepEqual([s.classes, s.pairOf], [{card0895: 'mutual', card0896: 'oneSided', card0897: 'oneSided', card1409: 'oneSided', 'DEMO-895': 'mutual', 'DEMO-1409': 'noLink'}, {card0895: 'DEMO-895'}]);
  assert.equal(s.cards[3].detail, 'only the card links: DEMO-895 and card card0895 link each other; not paired with DEMO-1409, which the title names: DEMO-1409 has no footer link');
  // Once DEMO-1409 links back, the same card is a rule (c) pair next to the exact copies.
  s = await sorted(world(former, [issue(895, 895), issue(1409, 1409)]));
  assert.deepEqual([s.pairOf, s.classes.card0896, s.classes.card0897], [{card0895: 'DEMO-895', card1409: 'DEMO-1409'}, 'oneSided', 'oneSided']);
  // A footer that is not last, a foreign key in the title and a security level keep their meaning on the pair that names each other.
  const below = card(735, 735, 735);
  below.desc += '\nA line below';
  s = await sorted(world([below, exactCopy(736, 735)], [issue(735, 735)]));
  assert.deepEqual([s.classes.card0735, s.cards[0].detail], ['repairable', 'both link each other, but the card footer is not the last block']);
  s = await sorted(world([card(735, 735, 735), exactCopy(736, 735)], [issue(735, 735, {security: {id: '1'}})]));
  assert.deepEqual([s.classes, s.pairOf], [{card0735: 'security', card0736: 'oneSided', 'DEMO-735': 'security'}, {}]);
  // The report lists the copies under "link on one side only", with the whole sentence.
  const report = renderReport(buildPlan(await world(former, [issue(895, 895), issue(1409, 0)]).read()));
  assert.match(report, /### Link on one side only: 3 cards, 0 issues/);
  assert.ok(report.includes(`(archived): ${neverGotIssue(895)}; title prefix agrees.`));
  assert.ok(report.includes('not paired with DEMO-1409, which the title names: DEMO-1409 has no footer link; title prefix other key.'));
});

test('The issue\'s own link decides only when it is one link each way: every other contested shape stays ambiguous', async () => {
  // The issue names two cards, both name it.
  const two = issue(735, 735);
  two.fields.description = doc(para('Body'), unitoIssue(short(735)), unitoIssue(short(736)));
  let s = await sorted(world([card(735, 735, 735), exactCopy(736, 735)], [two]));
  assert.deepEqual([s.classes, s.pairOf], [{card0735: 'ambiguous', card0736: 'ambiguous', 'DEMO-735': 'ambiguous'}, {}]);
  assert.deepEqual(s.cards.map(c => c.detail), ['DEMO-735 is also linked by card0736', 'DEMO-735 is also linked by card0735']);
  // The issue names no card: two cards linking it stay ambiguous.
  s = await sorted(world([card(735, 735, 735), exactCopy(736, 735)], [issue(735, 0)]));
  assert.deepEqual([s.classes, s.pairOf], [{card0735: 'ambiguous', card0736: 'ambiguous', 'DEMO-735': 'ambiguous'}, {}]);
  // The card the issue names links several issues, or is named by a second issue.
  const several = card(735, 735, 735);
  several.desc += `\n${unitoCard('DEMO-800')}\n`;
  s = await sorted(world([several, exactCopy(736, 735)], [issue(735, 735), issue(800, 0)]));
  assert.deepEqual([s.classes.card0735, s.classes.card0736, s.pairOf], ['ambiguous', 'ambiguous', {}]);
  s = await sorted(world([card(735, 735, 735), exactCopy(736, 735)], [issue(735, 735), issue(800, 735)]));
  assert.deepEqual([s.classes.card0735, s.classes.card0736, s.classes['DEMO-735'], s.pairOf], ['ambiguous', 'ambiguous', 'ambiguous', {}]);
});

test('The issue\'s own link decides in adopt-apply: the template pair is adopted, nothing is written to or stored for the copies', async t => {
  const cards = [card(895, 895, 895), exactCopy(896, 895, {closed: true}), exactCopy(897, 895), card(1387, 895, 0), card(1409, 1409, 895)];
  const issues = [issue(895, 895), issue(1409, 0)], w = world(cards, issues), plan = buildPlan(await w.read());
  assert.deepEqual([plan.counts.mutualPairs, plan.counts.repairablePairs, plan.counts.cardClasses.oneSided, plan.counts.cardClasses.noLink, plan.counts.cardClasses.ambiguous], [1, 0, 3, 1, 0]);
  const before = structuredClone({cards, issues});
  const shown = await dry(plan, w);
  assert.deepEqual([shown.adopted.map(r => r.issue), shown.footers.trello, shown.footers.jira, shown.suspended, shown.held, shown.skipped, shown.repaired, w.writes], [['DEMO-895'], 1, 1, [], [], [], [], []]);
  const f = fixture(t), done = await run(f, plan, w);
  assert.deepEqual([done.adopted.map(r => r.issue), done.suspended, done.held, done.skipped, done.deferred], [['DEMO-895'], [], [], [], []]);
  assert.deepEqual(w.writes, ['trello card0895', 'jira DEMO-895']);
  assert.deepEqual([cards.slice(1), issues[1]], [before.cards.slice(1), before.issues[1]], 'The copies and the other issue are untouched');
  assert.deepEqual(f.store.pairs(f.config.flow).map(p => [p.card_id, p.issue_id]), [[cards[0].id, issues[0].id]], 'Nothing is stored for the copies');
  for (const c of cards.slice(1)) assert.equal(f.store.holdReason('trello', c.id, 'adoption'), undefined);
  // The adopted template no longer carries a legacy footer; the copies still name its issue and stay one-sided.
  const after = await sorted(w);
  assert.deepEqual([after.classes.card0895, after.classes.card0896, after.classes.card0897, after.pairOf], ['mutual', 'oneSided', 'oneSided', {card0895: 'DEMO-895'}]);
  assert.deepEqual((await run(f, buildPlan(await w.read()), w)).alreadyAdopted.map(r => r.issue), ['DEMO-895']);
  assert.equal(w.writes.length, 2);
});

test('Rule (c): a copy of a copy, an archived copy, a footer that is not last, and a template without a footer', async () => {
  // 1560 was copied from 1559 while that card's footer was right; 1559 later fell back to the template's footer.
  const chain = await sorted(world([card(1433, 1433, 1433), card(1559, 1559, 1433), card(1560, 1560, 1559)], [issue(1433, 1433), issue(1559, 1559), issue(1560, 1560)]));
  assert.deepEqual(chain.pairOf, {card1433: 'DEMO-1433', card1559: 'DEMO-1559', card1560: 'DEMO-1560'});
  assert.equal(chain.cards.find(r => r.ref === 'card1560')!.detail, staleEvidence(1560, 1559));
  assert.deepEqual([chain.classes.card1433, chain.classes.card1559, chain.classes.card1560], ['mutual', 'repairable', 'repairable']);
  // An archived copy is a pair too, and its link does not count against the template pair.
  const archived = await sorted(world([card(1433, 1433, 1433), card(1559, 1559, 1433, {closed: true})], [issue(1433, 1433), issue(1559, 1559)]));
  assert.deepEqual([archived.classes.card1433, archived.classes.card1559, archived.cards[1].archived], ['mutual', 'repairable', true]);
  // Text below the stale footer: the evidence says so, as rule (b) does.
  const below = card(1559, 1559, 1433);
  below.desc += '\nA line below the footer';
  const moved = await sorted(world([card(1433, 1433, 1433), below], [issue(1433, 1433), issue(1559, 1559)]));
  assert.equal(moved.cards[1].detail, staleEvidence(1559) + '; the card footer is not the last block');
  // The template lost its own footer: rule (a) pairs it once the copy's link no longer counts.
  const bare = await sorted(world([card(1433, 1433, 0), card(1559, 1559, 1433)], [issue(1433, 1433), issue(1559, 1559)]));
  assert.deepEqual(bare.pairOf, {card1433: 'DEMO-1433', card1559: 'DEMO-1559'});
  assert.match(bare.cards[0].detail, /^only the issue links: the card has no footer, its title carries DEMO-1433/);
});

test('Rule (c) needs the issue of the footer to belong to another card of the board: a card pointed to an issue that names nobody stays unadopted', async t => {
  // The card was pointed to DEMO-1 by hand (its footer names it) and its title never followed; DEMO-2's old footer still names the card.
  const cards = () => [card(2, 2, 1)], notPaired = '; not paired with DEMO-2, which the title names: ';
  const twoCards = issue(1, 0);
  twoCards.fields.description = doc(para('Body'), unitoIssue(short(700)), unitoIssue(short(701)));
  const shapes: [string, TrelloCard[], JiraIssue, AdoptionInput['resolved'] | undefined, string, string][] = [
    ['no footer', cards(), issue(1, 0), undefined, 'oneSided', 'only the card links: DEMO-1 has no footer link' + notPaired + 'DEMO-1, which the footer names, links no card, so this card may belong to it'],
    ['a deleted card', cards(), issue(1, 999), {jira: {}, trello: {card0999: null}}, 'oneSided', 'only the card links: DEMO-1 links a card outside the board' + notPaired + 'DEMO-1, which the footer names, links a card outside the board, so this card may belong to it'],
    ['a card of another board', cards(), issue(1, 999), {jira: {}, trello: {card0999: {id: 'f'.repeat(24), shortLink: 'card0999', idBoard: 'e'.repeat(24)}}}, 'oneSided', 'only the card links: DEMO-1 links a card outside the board' + notPaired + 'DEMO-1, which the footer names, links a card outside the board, so this card may belong to it'],
    ['several cards', [...cards(), card(700, 700, 0), card(701, 701, 0)], twoCards, undefined, 'oneSided', 'only the card links: DEMO-1 links another card' + notPaired + 'DEMO-1, which the footer names, links several cards']
  ];
  for (const [name, board, named, resolved, cls, detail] of shapes) {
    const w = world(board, [named, issue(2, 2)], {resolved}), s = await sorted(w), before = structuredClone(board);
    assert.deepEqual([s.pairOf, s.cards[0].class, s.cards[0].detail, s.classes['DEMO-2']], [{}, cls, detail, 'oneSided'], name);
    const plan = buildPlan(await w.read()), f = fixture(t);
    for (const result of [await dry(plan, w), await run(f, plan, w)]) assert.deepEqual([result.adopted, result.suspended, result.held, result.skipped], [[], [], [], []], name);
    assert.deepEqual([w.writes, board, f.store.pairs(f.config.flow)], [[], before, []], name);
  }
  // A plan that still claims the pair (made by an earlier planner) is refused on the fresh read.
  const w = world(cards(), [issue(1, 0), issue(2, 2)]), forged = buildPlan(await w.read());
  Object.assign(forged.records.cards[0], {class: 'repairable', pairWith: 'DEMO-2'});
  const f = fixture(t), refused = await run(f, forged, w);
  assert.match(refused.skipped[0].reason, /^changed since the plan: oneSided, only the card links: DEMO-1 has no footer link/);
  assert.deepEqual([refused.adopted, w.writes, f.store.pairs(f.config.flow)], [[], [], []]);
  // With DEMO-1 belonging to another card of the board, the same card is a rule (c) pair.
  const proven = await sorted(world([card(1, 1, 1), ...cards()], [issue(1, 1), issue(2, 2)]));
  assert.deepEqual(proven.pairOf, {card0001: 'DEMO-1', card0002: 'DEMO-2'});
});

test('Rule (c) next to rule (d): a title that carries the key does not count when its card is proven to belong to another issue', async () => {
  // Card 1409 belongs to DEMO-1409 (title, and the issue names it) but still carries the footer of the pair (895, DEMO-895).
  // Card 1412 and DEMO-1412 name each other; its title still starts with DEMO-1409 (rule (d)).
  const titled = (extra: Partial<TrelloCard> = {}) => card(1412, 1409, 1412, extra);
  const board = (other: TrelloCard, issues: JiraIssue[]) => sorted(world([card(895, 895, 895), card(1409, 1409, 895), other], [issue(895, 895), issue(1409, 1409), ...issues]));
  let s = await board(titled(), [issue(1412, 1412)]);
  assert.deepEqual(s.pairOf, {card0895: 'DEMO-895', card1409: 'DEMO-1409', card1412: 'DEMO-1412'});
  assert.deepEqual(s.pairs.map(p => [p.card.shortLink, p.kind, !!p.staleFooter, /^both link each other, but the card title starts with DEMO-1409/.test(p.evidence ?? '')]),
    [['card0895', 'mutual', false, false], ['card1409', 'repairable', true, false], ['card1412', 'repairable', false, true]]);
  // The same result whatever the order of the cards.
  const reversed = await sorted(world([titled(), card(1409, 1409, 895), card(895, 895, 895)], [issue(1412, 1412), issue(1409, 1409), issue(895, 895)]));
  assert.deepEqual(reversed.pairOf, s.pairOf);
  // Not proven to belong elsewhere (its issue does not name it back, or it has no footer): the title still counts.
  s = await board(titled(), [issue(1412, 0)]);
  assert.deepEqual([s.pairOf, s.cards[1].detail], [{card0895: 'DEMO-895'}, 'only the card links: DEMO-895 and card card0895 link each other; not paired with DEMO-1409, which the title names: DEMO-1409 is also named by the title of card1412']);
  s = await board(card(1412, 1409, 0), []);
  assert.deepEqual([s.pairOf, s.classes.card1409, s.classes.card1412], [{card0895: 'DEMO-895'}, 'oneSided', 'noLink']);
});

test('The issue\'s own link does not decide for an archived card while an open card links the issue too', async t => {
  // The original is archived, an open card carries the same footer and key: the work may have moved to the open card.
  const cards = [card(735, 735, 735, {closed: true}), exactCopy(736, 735)], issues = [issue(735, 735)], w = world(cards, issues);
  let s = await sorted(w);
  assert.deepEqual([s.classes, s.pairOf], [{card0735: 'ambiguous', card0736: 'ambiguous', 'DEMO-735': 'ambiguous'}, {}]);
  assert.deepEqual(s.cards.map(c => c.detail), ['DEMO-735 is also linked by card0736; DEMO-735 links back to this card, which is archived, while an open card links it too',
    'DEMO-735 is also linked by card0735; DEMO-735 links back to card card0735, which is archived, while an open card links it too']);
  const plan = buildPlan(await w.read()), f = fixture(t), before = structuredClone({cards, issues});
  for (const result of [await dry(plan, w), await run(f, plan, w)]) assert.deepEqual([result.adopted, result.suspended, result.held, result.skipped], [[], [], [], []]);
  assert.deepEqual([w.writes, {cards, issues}, f.store.pairs(f.config.flow)], [[], before, []]);
  // Both archived, or the named card open: the issue's own link decides.
  s = await sorted(world([card(735, 735, 735, {closed: true}), exactCopy(736, 735, {closed: true})], [issue(735, 735)]));
  assert.deepEqual([s.classes.card0735, s.classes.card0736, s.pairOf], ['mutual', 'oneSided', {card0735: 'DEMO-735'}]);
  s = await sorted(world([card(735, 735, 735), exactCopy(736, 735)], [issue(735, 735)]));
  assert.deepEqual([s.classes.card0735, s.classes.card0736], ['mutual', 'oneSided']);
  // The open card is proven to belong to another issue (rule (c)): its link is a leftover, the archived pair stands.
  s = await sorted(world([card(735, 735, 735, {closed: true}), card(800, 800, 735), exactCopy(736, 735, {closed: true})], [issue(735, 735), issue(800, 800)]));
  assert.deepEqual([s.pairOf, s.classes.card0736, s.cards[0].archived], [{card0735: 'DEMO-735', card0800: 'DEMO-800'}, 'oneSided', true]);
  // An archived card in such a contested shape is not proof against a title claim either (rule (c) next to rule (d)).
  s = await sorted(world([card(895, 895, 895), card(1409, 1409, 895), card(1412, 1409, 1412, {closed: true}), card(1413, 1413, 1412)], [issue(895, 895), issue(1409, 1409), issue(1412, 1412)]));
  assert.deepEqual([s.pairOf, s.classes.card1409, s.classes.card1412], [{card0895: 'DEMO-895'}, 'oneSided', 'ambiguous']);
});

test('A card that carries the footer and key of a pair but is named by an issue of its own is not called a copy without an issue', async () => {
  const s = await sorted(world([card(735, 735, 735), exactCopy(736, 735, {closed: true}), exactCopy(737, 735)], [issue(735, 735), issue(900, 736)]));
  assert.deepEqual([s.classes, s.pairOf], [{card0735: 'mutual', card0736: 'oneSided', card0737: 'oneSided', 'DEMO-735': 'mutual', 'DEMO-900': 'oneSided'}, {card0735: 'DEMO-735'}]);
  assert.deepEqual(s.cards.slice(1).map(c => c.detail), ['footer and title still name DEMO-735, which links back to card0735; DEMO-900 links this card', neverGotIssue(735)]);
  assert.equal(s.issues[1].detail, 'only the issue links: card card0736 links DEMO-735; the card title names DEMO-735');
});

test('Rule (c) in adopt-apply: the dry run shows the footer writes, the apply makes exactly those, and the text above the footer stays', async t => {
  const {cards, issues} = template(), w = world(cards, issues), plan = buildPlan(await w.read());
  const before = structuredClone({cards, issues});
  const shown = await dry(plan, w);
  assert.deepEqual([shown.adopted.map(r => r.issue), shown.footers.trello, shown.footers.jira, shown.held, shown.skipped], [['DEMO-1433', 'DEMO-1559', 'DEMO-1560'], 3, 3, [], []]);
  assert.deepEqual(shown.repaired.map(r => [r.card, r.issue, r.evidence]), [['card1559', 'DEMO-1559', staleEvidence(1559)], ['card1560', 'DEMO-1560', staleEvidence(1560)]]);
  assert.deepEqual([w.writes, cards, issues], [[], before.cards, before.issues], 'A dry run writes nothing');
  const f = fixture(t), done = await run(f, plan, w);
  for (const field of ['adopted', 'repaired', 'held', 'skipped', 'fields', 'expectedEngineWrites'] as const) assert.deepEqual(done[field], shown[field], field);
  assert.deepEqual([done.footers.trello, done.footers.jira], [3, 3]);
  assert.deepEqual(w.writes, ['trello card1433', 'jira DEMO-1433', 'trello card1559', 'jira DEMO-1559', 'trello card1560', 'jira DEMO-1560']);
  for (const n of [1433, 1559, 1560]) {
    const c = cards.find(c => c.shortLink === short(n))!, i = issues.find(i => i.key === key(n))!;
    assert.ok(ownsCard(c.desc, {id: i.id, url: `${site}/browse/${i.key}`}), `card ${n} carries the engine footer for its own issue`);
    assert.ok(ownsIssue(i.fields.description, {id: c.id, url: `https://trello.com/c/${c.shortLink}`}));
    assert.deepEqual(rawCardBody(c.desc), {body: `Body ${n}`, footer: 'engine'});
    assert.ok(c.desc.startsWith(`Body ${n}\n\n---\n\n┆Card is synchronized with this [Jira Task](${site}/browse/${key(n)}#`));
    assert.doesNotMatch(c.desc, n === 1433 ? /never/ : /DEMO-1433/);
  }
  assert.equal(f.store.pairs(f.config.flow).length, 3);
  assert.deepEqual((await run(f, plan, w)).alreadyAdopted.length, 3, 'A second run changes nothing');
  assert.equal(w.writes.length, 6);
});

test('Rule (c) in adopt-apply: nothing is written to the issue the stale footer names, nor to its card; an archived copy is stored suspended', async t => {
  // The template's own pair is not adoptable here (a second issue claims the template card): only the copy is written.
  const cards = [card(1433, 1433, 1433), card(1559, 1559, 1433), card(1560, 1560, 1433, {closed: true})];
  const issues = [issue(1433, 1433), issue(1434, 1433), issue(1559, 1559), issue(1560, 1560)], w = world(cards, issues), plan = buildPlan(await w.read());
  assert.deepEqual([plan.counts.mutualPairs, plan.counts.repairablePairs, plan.counts.archivedPairs], [0, 2, 1]);
  const before = structuredClone({cards, issues});
  const f = fixture(t), done = await run(f, plan, w);
  assert.deepEqual([done.adopted.map(r => r.issue), done.suspended.map(r => r.issue), done.repaired.map(r => r.issue).sort()], [['DEMO-1559'], ['DEMO-1560'], ['DEMO-1559', 'DEMO-1560']]);
  assert.deepEqual(w.writes, ['trello card1559', 'jira DEMO-1559']);
  assert.deepEqual([cards[0], cards[2], issues[0], issues[1], issues[3]], [before.cards[0], before.cards[2], before.issues[0], before.issues[1], before.issues[3]]);
});

test('Rule (c) in adopt-apply: the direct read must show the same legacy link; an engine-owned footer naming another issue is never overwritten', async t => {
  const other = {provider: 'jira' as const, id: '11433', url: `${site}/browse/DEMO-1433`};
  const cases: [string, (c: TrelloCard) => void, RegExp][] = [
    ['engine-owned footer naming the other issue', c => { c.desc = appendMarkdown('Body 1559', other); }, /the card footer names another issue in its ownership fragment/],
    ['legacy footer now naming a third issue', c => { c.desc = `Body 1559\n\n${unitoCard('DEMO-1700')}\n`; }, /the card footer now links DEMO-1700/],
    ['title no longer carrying the key', c => { c.name = 'Renamed'; }, /the card footer now links DEMO-1433/]
  ];
  for (const [name, change, reason] of cases) {
    const {cards, issues} = template(), plan = buildPlan(await world(cards, issues).read());
    let first = true;
    const w = world(cards.slice(0, 2), [issues[0], issues[1]], {onCardRead: c => { if (first && c.shortLink === 'card1559') { change(c); first = false; } }});
    const f = fixture(t), result = await run(f, plan, w);
    assert.deepEqual([result.adopted.map(r => r.issue), w.writes], [['DEMO-1433'], ['trello card1433', 'jira DEMO-1433']], name);
    assert.match(result.held.find(r => r.issue === 'DEMO-1559')!.reason, reason, name);
    assert.deepEqual(f.store.pairs(f.config.flow).map(pair => pair.issue_id), [issues[0].id], name);
  }
  // On the full read already: the planner does not pair it, and a plan that claims the pair is skipped.
  const {cards, issues} = template();
  cards[1].desc = appendMarkdown('Body 1559', other);
  const w = world(cards, issues), honest = buildPlan(await w.read());
  assert.deepEqual(honest.repairable.map(r => r.card), ['card1560']);
  const forged = structuredClone(honest);
  Object.assign(forged.records.cards.find(r => r.ref === 'card1559')!, {class: 'repairable', pairWith: 'DEMO-1559'});
  const f = fixture(t), result = await run(f, forged, w), owned = cards[1].desc;
  assert.match(result.skipped.find(r => r.issue === 'DEMO-1559')!.reason, /^changed since the plan: oneSided, only the card links: DEMO-1433 and card card1433 link each other; not paired with DEMO-1559, which the title names: the footer naming DEMO-1433 is the engine's own, not a leftover$/);
  assert.ok(!w.writes.includes('trello card1559') && cards[1].desc === owned);
  // The evidence function itself: the stale link is accepted only as named by the fresh classification.
  const c = card(1559, 1559, 1433), i = issue(1559, 1559);
  assert.deepEqual(pairEvidence(c, i, sep, false, {}, 'DEMO-1433'), {kind: 'repairable', evidence: staleEvidence(1559)});
  assert.deepEqual(pairEvidence(c, i, sep), {reason: 'the card footer now links DEMO-1433'});
  assert.deepEqual(pairEvidence(c, i, sep, false, {}, 'DEMO-1700'), {reason: 'the card footer now links DEMO-1433'});
  assert.deepEqual(pairEvidence(c, issue(1559, 0), sep, false, {}, 'DEMO-1433'), {reason: 'the issue footer no longer links the card'});
  assert.deepEqual(pairEvidence(c, issue(1559, 1600), sep, false, {}, 'DEMO-1433'), {reason: 'the issue footer now links card card1600'});
  assert.deepEqual(pairEvidence({...c, desc: appendMarkdown('Body', other)}, i, sep, false, {}, 'DEMO-1433'), {reason: 'the card footer names another issue in its ownership fragment'});
  const ownedIssue = issue(1559, 0);
  ownedIssue.fields.description = appendAdf(doc(para('Body')), {provider: 'trello', id: 'b'.repeat(24), url: 'https://trello.com/c/card1559'});
  assert.deepEqual(pairEvidence(c, ownedIssue, sep, false, {}, 'DEMO-1433'), {reason: 'the issue footer names another card in its ownership fragment'});
});

// The second shape: card and issue link each other, but the card title still starts with the template's key.
const foreignCard = (human = 'Domain entry: example.org') => card(1556, 1556, 1556, {name: `DEMO-1385${sep}${human}`});
const foreignEvidence = 'both link each other, but the card title starts with DEMO-1385, the key of another issue: the part after it is taken as the title and the prefix becomes DEMO-1556';

test('Rule (d): a foreign key in front of the title of a mutual pair is not human text; the plan says so and counts the title write', async () => {
  assert.deepEqual(foreignPrefix(`DEMO-1385${sep}Title`, 'DEMO-1556', sep), {key: 'DEMO-1385', human: 'Title'});
  for (const name of [`DEMO-1556${sep}Title`, 'Title', `OTHER-5${sep}Title`, `DEMO-1385${sep}`, 'DEMO-1385 Title']) assert.equal(foreignPrefix(name, 'DEMO-1556', sep), undefined, name);
  const equal = world([foreignCard()], [issue(1556, 1556, {summary: 'Domain entry: example.org'})]);
  const plan = buildPlan(await equal.read());
  assert.deepEqual(plan.repairable.map(r => [r.card, r.issue, r.evidence]), [['card1556', 'DEMO-1556', foreignEvidence]]);
  assert.deepEqual([plan.counts.mutualPairs, plan.counts.repairablePairs, plan.prefixRestore, plan.records.cards[0].titlePrefix], [0, 1, 1, 'other key']);
  assert.deepEqual(plan.pairs[0].fields[0], {field: 'title', state: 'equal', trello: 'Domain entry: example.org', jira: 'Domain entry: example.org'});
  assert.ok(renderReport(plan).includes(foreignEvidence + '.'));
  // A differing title: the card's title cannot reach Jira without the foreign key, so that write is shown as held.
  const differs = buildPlan(await world([foreignCard()], [issue(1556, 1556, {summary: 'Old summary', updated: '2026-12-02T00:00:00.000Z'})]).read());
  const title = differs.fields.find(row => row.field === 'title')!;
  assert.deepEqual([title.different, title.trelloLeads, title.lastChanged], [1, {toJira: 0, toTrello: 0, held: 1, kept: 0}, {toJira: 0, toTrello: 1, held: 0, kept: 0}]);
  assert.match(differs.pairs[0].fields[0].note!, /^the title starts with DEMO-1385, another issue's key: a write to Jira would be held until it is removed$/);
  assert.equal(differs.prefixRestore, 0, 'Only a prefix that will be written is counted');
  // The title fits in 255 characters, the title with the foreign key in front does not: the engine would hold it for good.
  const long = 'L'.repeat(250), tooLong = buildPlan(await world([foreignCard(long)], [issue(1556, 1556, {summary: long})]).read());
  assert.deepEqual([tooLong.pairs[0].fields[0].state, tooLong.pairs[0].fields[0].note, tooLong.prefixRestore], ['unreadable', 'with DEMO-1385, another issue\'s key, in front, the card title is longer than 255 characters: held at adoption', 0]);
  // The summary carries the foreign key as well (the whole card title): neither side holds the title without it, both writes are held.
  const whole = buildPlan(await world([foreignCard()], [issue(1556, 1556, {summary: `DEMO-1385${sep}Domain entry: example.org`, updated: '2026-12-02T00:00:00.000Z'})]).read());
  assert.deepEqual([whole.fields[0].trelloLeads, whole.fields[0].lastChanged], [{toJira: 0, toTrello: 0, held: 1, kept: 0}, {toJira: 0, toTrello: 0, held: 1, kept: 0}]);
  assert.ok(whole.pairs[0].fields[0].note!.length <= 120, 'The note fits the report line');
  // The key of another project is left as it is: the whole title is compared, as before.
  const elsewhere = buildPlan(await world([card(1556, 1556, 1556, {name: `OTHER-5${sep}Title`})], [issue(1556, 1556, {summary: 'Title'})]).read());
  assert.deepEqual([elsewhere.counts.mutualPairs, elsewhere.counts.repairablePairs, elsewhere.pairs[0].fields[0].state, elsewhere.pairs[0].fields[0].trello], [1, 0, 'different', `OTHER-5${sep}Title`]);
});

test('Rule (d) in adopt-apply: equal titles give one card title write with the pair\'s key; a differing card title is held, a differing Jira summary reaches the card', async t => {
  const human = 'Domain entry: example.org', whole = `DEMO-1385${sep}${human}`;
  /** The engine's first title cycle on the seeded values: it reads the whole card title, as its title rule does. */
  const firstCycle = (values: {trello: unknown; jira: unknown}, summary: string, cardNewer: boolean) =>
    threeWay(values.trello as string, {value: whole, updatedAt: cardNewer ? '2026-12-03T00:00:00.000Z' : '2026-12-01T00:00:00.000Z'}, {value: summary, updatedAt: '2026-12-02T00:00:00.000Z'}, undefined, values.jira as string);
  // Equal after the foreign key, under both rules: the engine writes only the card title.
  for (const rule of ['trelloLeads', 'lastChanged'] as const) {
    const c = foreignCard(), i = issue(1556, 1556, {summary: human}), w = world([c], [i]), plan = buildPlan(await w.read());
    const shown = await dry(plan, w, rule), f = fixture(t), done = await run(f, plan, w, {rule});
    for (const result of [shown, done]) {
      assert.deepEqual([result.adopted.map(r => r.issue), result.expectedEngineWrites, result.fields.title, result.repaired.map(r => r.evidence)], [['DEMO-1556'], 1, {equal: 1, toJira: 0, toTrello: 0, notWritten: 0}, [foreignEvidence]], rule);
    }
    const start = startingValues(config(), {board: [], jira: [], labels: []}, c, i, {trello: cardBody('Body 1556'), jira: issueBody(doc(para('Body 1556')))}, rule);
    assert.deepEqual(start.differences.filter(d => d.field === 'title'), [{field: 'title', target: 'trello', writes: 1, note: 'key prefix restored (the title carried DEMO-1385)'}]);
    const stored = f.store.baseline(f.store.pairs(f.config.flow)[0].id, 'title')!;
    assert.deepEqual([stored.value, stored.jiraValue], [whole, whole]);
    const decision = firstCycle({trello: stored.value, jira: stored.jiraValue}, human, true);
    assert.deepEqual(decision, {kind: 'write', target: 'trello', value: human});
    assert.equal(cardTitle(decision.kind === 'write' ? decision.value : '', i.key, sep), `DEMO-1556${sep}${human}`, 'No doubled prefix, and nothing is written to the Jira summary');
  }
  // Differing, the card wins (Trello leads, or changed last): held, nothing stored or written; the dry run says the same.
  // The same when the summary is the whole card title, foreign key included, whichever side wins: the engine would double the key on the card.
  for (const [rule, updated, summary] of [['trelloLeads', '2026-12-02T00:00:00.000Z', 'Old summary'], ['lastChanged', '2026-11-30T00:00:00.000Z', 'Old summary'], ['trelloLeads', '2026-12-02T00:00:00.000Z', whole], ['lastChanged', '2026-12-02T00:00:00.000Z', whole]] as const) {
    const c = foreignCard(), i = issue(1556, 1556, {summary, updated}), w = world([c], [i]), plan = buildPlan(await w.read());
    const shown = await dry(plan, w, rule), f = fixture(t), done = await run(f, plan, w, {rule});
    for (const result of [shown, done]) {
      assert.deepEqual([result.adopted.length, result.held.length, w.writes], [0, 1, []], rule);
      assert.match(result.held[0].reason, /^the card title starts with DEMO-1385, the key of another issue, and the title after it differs from the issue summary: .* Remove DEMO-1385 from the card title and run adopt-apply again$/, `${rule} ${summary}`);
    }
    assert.equal(f.store.pairs(f.config.flow).length, 0);
    // Corrected by a person, the pair is an ordinary mutual pair on the next run.
    c.name = `DEMO-1556${sep}${human}`; c.dateLastActivity = '2026-12-03T00:00:00.000Z';
    const again = await run(f, buildPlan(await w.read()), w, {rule});
    assert.deepEqual([again.adopted.map(r => r.issue), again.repaired, again.fields.title], [['DEMO-1556'], [], {equal: 0, toJira: 1, toTrello: 0, notWritten: 0}]);
  }
  // Equal after the foreign key, but too long with it: held at adoption instead of a write the engine would never make.
  {
    const long = 'L'.repeat(250), c = foreignCard(long), i = issue(1556, 1556, {summary: long}), w = world([c], [i]), plan = buildPlan(await w.read());
    const f = fixture(t);
    for (const result of [await dry(plan, w), await run(f, plan, w)]) {
      assert.deepEqual([result.adopted.length, result.expectedEngineWrites, w.writes], [0, 0, []]);
      assert.match(result.held[0].reason, /^the card title starts with DEMO-1385, the key of another issue, and with it the title is longer than 255 characters: the engine would hold it\. Remove DEMO-1385 from the card title and run adopt-apply again$/);
    }
    assert.equal(f.store.pairs(f.config.flow).length, 0);
  }
  // Differing, Jira changed last: the summary is written to the card under the pair's key.
  const c = foreignCard(), i = issue(1556, 1556, {summary: 'Newer summary', updated: '2026-12-02T00:00:00.000Z'}), w = world([c], [i]);
  const f = fixture(t), done = await run(f, buildPlan(await w.read()), w, {rule: 'lastChanged'});
  assert.deepEqual([done.adopted.map(r => r.issue), done.fields.title, done.expectedEngineWrites], [['DEMO-1556'], {equal: 0, toJira: 0, toTrello: 1, notWritten: 0}, 1]);
  const stored = f.store.baseline(f.store.pairs(f.config.flow)[0].id, 'title')!;
  assert.deepEqual(firstCycle({trello: stored.value, jira: stored.jiraValue}, 'Newer summary', false), {kind: 'write', target: 'trello', value: 'Newer summary'});
});

test('The earlier rules are unchanged next to the new ones: mutual, (a), (b), two cards claiming an issue that names neither, a link on one side only', async () => {
  const inline = card(5, 5, 0);
  inline.desc = `${unitoCard('DEMO-5')}\n\nText below`;
  const cards = [card(1, 1, 1), card(2, 2, 0), inline, card(6, 6, 6), card(7, 7, 6), card(8, 8, 8)];
  const issues = [issue(1, 1), issue(2, 2), issue(5, 5), issue(6, 0), issue(8, 0)];
  const {classes, pairs, cards: records} = await sorted(world(cards, issues));
  assert.deepEqual(classes, {card0001: 'mutual', card0002: 'repairable', card0005: 'repairable', card0006: 'ambiguous', card0007: 'ambiguous', card0008: 'oneSided',
    'DEMO-1': 'mutual', 'DEMO-2': 'repairable', 'DEMO-5': 'repairable', 'DEMO-6': 'ambiguous', 'DEMO-8': 'noLink'});
  assert.deepEqual(pairs.map(p => [p.card.shortLink, p.kind, p.evidence, p.staleFooter]), [['card0001', 'mutual', undefined, undefined],
    ['card0002', 'repairable', 'only the issue links: the card has no footer, its title carries DEMO-2, and no other record claims either', undefined],
    ['card0005', 'repairable', 'both link each other, but the card footer is not the last block', undefined]]);
  assert.equal(records.find(r => r.ref === 'card0006')!.detail, 'DEMO-6 is also linked by card0007');
  assert.deepEqual(pairEvidence(cards[0], issues[0], sep), {kind: 'mutual', evidence: 'both link each other'});
  assert.deepEqual(pairEvidence(cards[1], issues[1], sep), {kind: 'repairable', evidence: 'only the issue links: the card has no footer, its title carries DEMO-2, and no other record claims either'});
  assert.deepEqual(pairEvidence(inline, issues[2], sep), {kind: 'repairable', evidence: 'both link each other, but the card footer is not the last block'});
});
