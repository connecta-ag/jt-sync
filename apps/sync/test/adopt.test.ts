import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildPlan, cardFooters, classify, comparePair, outcome, planConfig, proposeStatus, renderReport, totals, adoptedCardBody, adoptedIssueBody } from '../adopt.ts';
import { readOnlyClients, type AdoptCard, type AdoptIssue, type AdoptionInput } from '../adopt-read.ts';
import { DraftConfigError, loadAdoptConfig, loadConfig } from '../config.ts';
import { WriteGate } from '../gate.ts';
import { Http, type Fetch } from '../http.ts';
import { Store } from '../store.ts';
import { sameBlocks } from '../fields/description.ts';
import { json, demoConfig } from './fixture.ts';
import type { Adf } from '../footer.ts';

const site = 'https://example.atlassian.net', board = 'b'.repeat(24), list = 'c'.repeat(24), sep = ' ⁃ ';
const short = (n: number) => `card${String(n).padStart(4, '0')}`;
const cardFooter = (key: string, title = '') => `\n\n┆Card is synchronized with this [Jira Task](${site}/browse/${key}${title})\n`;
const issueFooter = (target: string) => ({type: 'paragraph', content: [
  {type: 'text', text: '┆'}, {type: 'text', text: 'Issue is synchronized with a ', marks: [{type: 'textColor', attrs: {color: '#707070'}}]},
  {type: 'text', text: 'Trello card', marks: [{type: 'link', attrs: {href: `https://trello.com/c/${target}`}}, {type: 'textColor', attrs: {color: '#707070'}}]},
  {type: 'hardBreak'}, {type: 'text', text: '┆'}, {type: 'text', text: 'Task owner: J. Doe', marks: [{type: 'textColor', attrs: {color: '#707070'}}]}
]});
const doc = (text: string, footer?: string): Adf => ({type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text}]}, ...(footer ? [issueFooter(footer)] : [])]});

function card(n: number, desc: string, extra: Partial<AdoptCard> = {}): AdoptCard {
  return {id: n.toString(16).padStart(24, 'a'), shortLink: short(n), name: `ACME-${n}${sep}Title ${n}`, desc, closed: false, idList: list, idMembers: [], labels: [],
    due: null, dateLastActivity: '2026-11-01T10:00:00.000Z', customFieldItems: [], comments: 0, attachments: 0, ...extra};
}
function issue(n: number, description: Adf | null, extra: Partial<AdoptIssue> = {}): AdoptIssue {
  return {id: String(1000 + n), key: `ACME-${n}`, issueType: 'Task', summary: `Title ${n}`, description, status: {id: '10100', name: 'Backlog', category: 'new'},
    assignee: null, labels: [], duedate: null, priority: null, security: false, updated: '2026-11-01T09:00:00.000Z', created: '2026-01-01T00:00:00.000Z', comments: 0, attachments: 0, fields: {}, ...extra};
}
function input(cards: AdoptCard[], issues: AdoptIssue[], resolved: AdoptionInput['resolved'] = {jira: {}, trello: {}}): AdoptionInput {
  return {readAt: '2026-11-14T10:00:00.000Z', site, titleSeparator: sep, timeZone: 'Europe/Berlin',
    board: {id: board, shortLink: 'EfGh5678', name: 'Unit board', closed: false}, project: {id: '20002', key: 'ACME', name: 'Unit project', issueTypes: []},
    lists: [{id: list, name: 'Backlog', closed: false, pos: 1}, {id: 'd'.repeat(24), name: 'Done', closed: false, pos: 2}],
    members: [], formerMembers: [], boardLabels: [], customFields: [],
    statuses: [{id: '10100', name: 'Backlog', category: 'new'}, {id: '10001', name: 'Done', category: 'done'}],
    jiraUsers: [], jiraFields: [], cards, issues, resolved};
}
const classOf = (records: {ref: string; class: string}[], ref: string) => records.find(record => record.ref === ref)?.class;

test('Adoption: a card and an issue linking each other are a mutual pair; the Unito footers are not part of the compared body', () => {
  const data = input([card(1, 'Body text' + cardFooter('ACME-1'))], [issue(1, doc('Body text', short(1)))]);
  const {cards, issues, pairs} = classify(data);
  assert.equal(classOf(cards, short(1)), 'mutual');
  assert.equal(classOf(issues, 'ACME-1'), 'mutual');
  assert.equal(pairs.length, 1);
  assert.equal(cards[0].titlePrefix, 'agrees');
  assert.ok(sameBlocks(adoptedCardBody(data.cards[0].desc).blocks, adoptedIssueBody(data.issues[0].description).blocks));
  const plan = buildPlan(data);
  assert.deepEqual(plan.fields.map(field => [field.field, field.equal, field.different]), [['title', 1, 0], ['description', 1, 0], ['status', 1, 0], ['people', 1, 0], ['labels', 1, 0], ['due', 1, 0]]);
  assert.equal(plan.footers.cardsToReplace, 1);
  assert.equal(plan.footers.issuesToReplace, 1);
});

test('Adoption: a link on one side only names the side and whether the title prefix agrees', () => {
  const data = input([card(2, 'Body' + cardFooter('ACME-2')), card(3, 'No link', {name: `ACME-7${sep}Other`})], [issue(2, doc('Body')), issue(3, doc('x', short(3)))]);
  const {cards, issues, pairs} = classify(data);
  assert.equal(pairs.length, 0);
  const only = cards.find(record => record.ref === short(2))!;
  assert.equal(only.class, 'oneSided');
  assert.equal(only.titlePrefix, 'agrees');
  assert.match(only.detail, /only the card links: ACME-2 has no footer link/);
  assert.equal(classOf(issues, 'ACME-2'), 'noLink');
  const back = issues.find(record => record.ref === 'ACME-3')!;
  assert.equal(back.class, 'oneSided');
  assert.match(back.detail, /only the issue links: card card0003 has no footer link; the card title names ACME-7/);
  assert.equal(classOf(cards, short(3)), 'noLink');
});

test('Adoption: two cards linking one issue are ambiguous and never paired, unless the issue and one of them name each other', () => {
  // The issue's own link decides: it names card 4, card 4 names it, and card 5's link is a claim from one side only.
  const decided = classify(input([card(4, cardFooter('ACME-4')), card(5, cardFooter('ACME-4'))], [issue(4, doc('x', short(4)))]));
  assert.deepEqual(decided.pairs.map(pair => [pair.card.shortLink, pair.issue.key, pair.kind]), [[short(4), 'ACME-4', 'mutual']]);
  assert.equal(classOf(decided.cards, short(5)), 'oneSided');
  assert.match(decided.cards[1].detail, /^only the card links: ACME-4 and card card0004 link each other/);
  const data = input([card(4, cardFooter('ACME-4')), card(5, cardFooter('ACME-4'))], [issue(4, doc('x'))]);
  const {cards, issues, pairs} = classify(data);
  assert.equal(pairs.length, 0);
  assert.equal(classOf(cards, short(4)), 'ambiguous');
  assert.equal(classOf(cards, short(5)), 'ambiguous');
  assert.equal(classOf(issues, 'ACME-4'), 'ambiguous');
  assert.match(issues[0].detail, /linked by several cards/);
});

test('Adoption: links to records outside the board or project are classified as outside, readable or not', () => {
  const data = input([card(6, cardFooter('ACME-999')), card(7, cardFooter('OTHER-1'))], [issue(8, doc('x', 'gone0001'))],
    {jira: {'ACME-999': null, 'OTHER-1': {id: '5', key: 'OTHER-1', projectId: '42'}}, trello: {gone0001: null}});
  const {cards, issues} = classify(data);
  assert.equal(classOf(cards, short(6)), 'outside');
  assert.match(cards[0].detail, /cannot be read/);
  assert.match(cards[1].detail, /another project/);
  assert.equal(classOf(issues, 'ACME-8'), 'outside');
});

test('Adoption: an issue with a security level is skipped by rule 8, and so is the card linking it', () => {
  const data = input([card(9, cardFooter('ACME-9'))], [issue(9, doc('x', short(9)), {security: true})]);
  const {cards, issues, pairs} = classify(data);
  assert.equal(pairs.length, 0);
  assert.equal(classOf(issues, 'ACME-9'), 'security');
  assert.equal(classOf(cards, short(9)), 'security');
});

test('Adoption: footers the engine parser misses are read, and a footer that is not the last block is reported', () => {
  const titled = 'Body' + cardFooter('ACME-10', ' "‌"');
  assert.deepEqual(cardFooters(titled).map(f => [f.target, f.engineReadable, f.last]), [['ACME-10', false, true]]);
  const first = cardFooter('ACME-11').trim() + '\n\nText after the footer';
  const data = input([card(10, titled), card(11, first)], [issue(10, doc('Body', short(10))), issue(11, doc('Text after the footer', short(11)))]);
  const plan = buildPlan(data);
  assert.equal(plan.counts.mutualPairs, 1);
  assert.equal(plan.counts.repairablePairs, 1);
  assert.deepEqual(plan.repairable.map(r => [r.issue, r.evidence]), [['ACME-11', 'both link each other, but the card footer is not the last block']]);
  assert.equal(plan.footers.cardsEngineUnreadable, 1);
  assert.deepEqual(plan.footers.cardsNotLast.map(record => record.ref), [short(11)]);
  assert.equal(plan.footers.cardsToReplace, 1); // Only a trailing footer is replaced; the other is removed where it stands.
  assert.equal(plan.footers.notLastToMove, 1);
  // The titled footer is still removed from the compared body.
  assert.equal(plan.pairs.find(pair => pair.issue === 'ACME-10')!.fields.find(field => field.field === 'description')!.state, 'equal');
});

test('Adoption: field totals under both candidate rules, with archived pairs counted apart', () => {
  // Pair 12: Trello changed last, titles differ. Pair 13: Jira changed last, descriptions differ. Pair 14: archived card, issue not Done.
  const data = input([
    card(12, 'Same' + cardFooter('ACME-12'), {name: `ACME-12${sep}New title`, dateLastActivity: '2026-11-02T00:00:00.000Z'}),
    card(13, 'Old text' + cardFooter('ACME-13'), {dateLastActivity: '2026-11-01T00:00:00.000Z'}),
    card(14, cardFooter('ACME-14'), {closed: true})
  ], [
    issue(12, doc('Same', short(12)), {updated: '2026-11-01T00:00:00.000Z'}),
    issue(13, doc('New text', short(13)), {updated: '2026-11-03T00:00:00.000Z'}),
    issue(14, doc('', short(14)))
  ]);
  const plan = buildPlan(data);
  assert.equal(plan.counts.openPairs, 2);
  assert.equal(plan.counts.archivedPairs, 1);
  assert.deepEqual(plan.archive.issueNotDone.map(row => row.issue), ['ACME-14']);
  const title = plan.fields.find(field => field.field === 'title')!, description = plan.fields.find(field => field.field === 'description')!;
  assert.deepEqual([title.equal, title.different], [1, 1]);
  assert.deepEqual(title.trelloLeads, {toJira: 1, toTrello: 0, held: 0, kept: 0});
  assert.deepEqual(title.lastChanged, {toJira: 1, toTrello: 0, held: 0, kept: 0});
  assert.deepEqual(description.trelloLeads, {toJira: 1, toTrello: 0, held: 0, kept: 0});
  assert.deepEqual(description.lastChanged, {toJira: 0, toTrello: 1, held: 0, kept: 0});
  // A description write over content the converter cannot carry is held under either rule.
  const held = {field: 'description', state: 'different' as const, newer: 'jira' as const, note: 'a write to Trello would be held (Trello content the converter cannot carry)'};
  assert.equal(outcome(held, 'lastChanged'), 'held');
  assert.equal(outcome(held, 'trelloLeads'), 'toJira');
  const report = renderReport({...plan, requests: [{provider: 'trello', requestsSent: 3, rateLimited: 0, serverErrors: 0, readRetries: 0}]});
  assert.match(report, /- Title: 1 equal, 1 different\. Trello leads: 1 to Jira\. Changed last wins: 1 to Jira\./);
  assert.match(report, /\[ACME-14\]\(https:\/\/example\.atlassian\.net\/browse\/ACME-14\) \(Backlog\)/);
  assert.doesNotMatch(report + JSON.stringify(plan), /\u2014/);
});

test('Adoption: the status proposal follows the pairs and statusValues compares through it', () => {
  const data = input([card(15, cardFooter('ACME-15'), {idList: 'd'.repeat(24)})], [issue(15, doc('', short(15)), {status: {id: '10001', name: 'Done', category: 'done'}})]);
  const {pairs} = classify(data);
  const status = proposeStatus(data, pairs);
  assert.equal(status.doneStatusId, '10001');
  assert.deepEqual(status.lists.map(l => [l.name, l.statusIds]), [['Done', ['10001']], ['Backlog', ['10100']]]);
  const result = comparePair(data, planConfig(data, status, [], []), pairs[0]);
  assert.equal(result.fields.find(field => field.field === 'status')!.state, 'equal');
  assert.equal(totals([result]).find(row => row.field === 'status')!.equal, 1);
});

test('Adoption: the plan counts a card image line and a Jira image block at the same place as equal', () => {
  const image = `![image.webp](https://trello.com/1/cards/${'a'.repeat(24)}/attachments/${'b'.repeat(24)}/download/image.webp)`;
  const media = {type: 'mediaSingle', attrs: {layout: 'center'}, content: [{type: 'media', attrs: {id: 'm', type: 'file', collection: 'c'}}]};
  const withMedia = (n: number, text: string): Adf => ({type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text}]}, media, issueFooter(short(n))]});
  const data = input([card(17, `Body text\n\n${image}` + cardFooter('ACME-17')), card(18, `Body text\n\n${image}` + cardFooter('ACME-18'))], [issue(17, withMedia(17, 'Body text')), issue(18, withMedia(18, 'Other text'))]);
  const {pairs} = classify(data);
  const results = pairs.map(pair => comparePair(data, planConfig(data, proposeStatus(data, pairs), [], []), pair));
  const state = (key: string) => results.find(r => r.issue === key)!.fields.find(field => field.field === 'description')!.state;
  assert.equal(state('ACME-17'), 'equal');
  assert.equal(state('ACME-18'), 'different');
  assert.equal(results.find(r => r.issue === 'ACME-18')!.fields.find(field => field.field === 'description')!.note, undefined);
  assert.equal(totals(results).find(row => row.field === 'description')!.equal, 1);
});

test('Adoption output never carries an e-mail address', () => {
  const data = input([card(16, `Write to ${['someone', 'example.com'].join('@')} now` + cardFooter('ACME-16'))], [issue(16, doc('Write now', short(16)))]);
  const plan = buildPlan(data);
  assert.doesNotMatch(renderReport(plan) + JSON.stringify(plan.pairs), /someone.example\.com|@example/);
});

test('A draft configuration is refused by every command except adopt-plan and has no write allowlist', t => {
  const draft = new URL('./acme-draft.json', import.meta.url);
  assert.throws(() => loadConfig(draft.pathname), DraftConfigError);
  const config = loadAdoptConfig(draft.pathname);
  assert.equal(config.draft, true);
  assert.deepEqual(config.allowlist, {boardIds: [], projectIds: []});
  for (const file of ['demo-flow.json']) {
    const lab = JSON.parse(readFileSync(new URL(`./${file}`, import.meta.url), 'utf8'));
    assert.ok(!lab.allowlist.projectIds.includes(config.jira.projectId) && !lab.allowlist.boardIds.includes(config.trello.boardId));
  }
  const directory = mkdtempSync(join(tmpdir(), 'jt-sync-draft-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const widened = join(directory, 'draft.json');
  writeFileSync(widened, JSON.stringify({...JSON.parse(readFileSync(draft, 'utf8')), allowlist: {boardIds: [], projectIds: ['20002']}}));
  assert.throws(() => loadAdoptConfig(widened), /empty write allowlists/);
});

test('A read only transport refuses a write before any network call, even through a write gate', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jt-sync-readonly-'));
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(directory, {recursive: true, force: true}); });
  store.acquireLock();
  let calls = 0;
  const fetchFn: Fetch = async () => { calls++; return json({}); };
  const http = new Http('trello', {key: 'unit-key', token: 'unit-token'}, {fetch: fetchFn, sleep: async () => {}, readOnly: true});
  const config = demoConfig();
  const gate = new WriteGate(config, store, {trello: http});
  await assert.rejects(gate.execute({provider: 'trello', action: 'name', cardId: 'a'.repeat(24), value: 'unit'}, {pair: 1, oldValue: 'x', expected: 'x'}), /read-only transport/);
  assert.equal(calls, 0);
  await http.read('/1/members/me');
  assert.equal(calls, 1);
});

test('adopt-plan clients have no write gate and read only transports; the planner never builds a gate or state', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jt-sync-adopt-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const jiraFile = join(directory, 'jira.env'), trelloFile = join(directory, 'trello.env');
  writeFileSync(jiraFile, 'JIRA_EMAIL=unit\nJIRA_API_TOKEN=unit\n'); chmodSync(jiraFile, 0o600);
  writeFileSync(trelloFile, 'TRELLO_API_KEY=unit\nTRELLO_API_TOKEN=unit\n'); chmodSync(trelloFile, 0o600);
  let calls = 0;
  const clients = readOnlyClients({flow: 'unit', draft: true, titleSeparator: sep, jira: {site, projectKey: 'ACME', projectId: '20002', credentialsFile: jiraFile},
    trello: {boardShortLink: 'EfGh5678', boardId: board, credentialsFile: trelloFile}, allowlist: {boardIds: [], projectIds: []}}, board, {fetch: async () => { calls++; return json([]); }, sleep: async () => {}});
  await assert.rejects(clients.trello.setName('a'.repeat(24), 'unit'), /no write gate/);
  await assert.rejects(clients.jira.setSummary('1', 'unit'), /no write gate/);
  assert.equal(calls, 0);
  await clients.trello.members();
  assert.equal(calls, 1);
  for (const file of ['../adopt.ts', '../adopt-read.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /new WriteGate|createRuntime|new Store|new Engine/);
  }
});

test('Adoption: an indented code line (four spaces or a tab) is never footer evidence; one to three spaces still are', () => {
  for (const indent of ['    ', '\t']) {
    const data = input([card(30, 'Example:\n\n' + indent + `┆Card is synchronized with this [Jira Task](${site}/browse/ACME-30)`, {name: 'No key in this title'})], [issue(30, doc('x', short(30)))]);
    assert.deepEqual(cardFooters(data.cards[0].desc), [], JSON.stringify(indent));
    const {pairs, cards} = classify(data);
    assert.equal(pairs.length, 0);
    assert.notEqual(cards[0].class, 'mutual');
  }
  for (const indent of [' ', '   ']) assert.equal(cardFooters('Body\n\n' + indent + `┆Card is synchronized with this [Jira Task](${site}/browse/ACME-31)`).length, 1);
  // Inside a list item the line is continuation content of the item, reported by the parser: no evidence either.
  assert.deepEqual(cardFooters('- item\n\n      ' + `┆Card is synchronized with this [Jira Task](${site}/browse/ACME-32)`), []);
});

test('Adoption: rule (a) repairs a card without footer whose title carries the key of the only issue linking it, and only then', () => {
  const plain = input([card(40, 'Body', {name: `ACME-40${sep}Title`})], [issue(40, doc('Body', short(40)))]);
  const plan = buildPlan(plain);
  assert.deepEqual([plan.counts.repairablePairs, plan.records.cards[0].class, plan.records.issues[0].class, plan.records.cards[0].pairWith], [1, 'repairable', 'repairable', 'ACME-40']);
  assert.match(plan.repairable[0].evidence, /only the issue links: the card has no footer, its title carries ACME-40/);
  assert.equal(plan.footers.cardsToAppend, 1);
  assert.equal(plan.fields.find(f => f.field === 'description')!.equal, 1);
  // Another card claiming the issue, or a second card with the same title key, stops the rule.
  const claimed = input([card(41, 'Body', {name: `ACME-41${sep}Title`}), card(42, 'Other' + cardFooter('ACME-41'))], [issue(41, doc('Body', short(41)))]);
  assert.equal(classify(claimed).pairs.filter(p => p.kind === 'repairable').length, 0);
  const twin = input([card(43, 'Body', {name: `ACME-43${sep}Title`}), card(44, 'Body', {name: `ACME-43${sep}Copy`})], [issue(43, doc('Body', short(43)))]);
  assert.equal(classify(twin).pairs.length, 0);
  // The title must carry the key of the issue that links the card.
  assert.equal(classify(input([card(45, 'Body', {name: `ACME-46${sep}Title`})], [issue(45, doc('Body', short(45))), issue(46, doc('Body'))])).pairs.length, 0);
});

test('Adoption: label advice comes from the actual sets (Red on the card, Blue on the issue)', () => {
  const data = input([card(50, cardFooter('ACME-50'), {labels: [{id: 'r'.repeat(24), name: 'Red', color: 'red'}], dateLastActivity: '2026-11-01T08:00:00.000Z'})],
    [issue(50, doc('', short(50)), {labels: ['Blue'], updated: '2026-11-02T00:00:00.000Z'})]);
  data.boardLabels = [{id: 'r'.repeat(24), name: 'Red', color: 'red'}, {id: 'u'.repeat(24), name: 'Blue', color: 'blue'}];
  const plan = buildPlan(data);
  assert.deepEqual(plan.labelChanges, {trelloLeads: {issueAdd: 1, issueRemove: 1, cardAdd: 0, cardRemove: 0}, lastChanged: {issueAdd: 0, issueRemove: 0, cardAdd: 1, cardRemove: 1}});
  const report = renderReport(plan);
  assert.match(report, /Labels in detail \(mapped labels only\): Trello leads: 1 added to and 1 removed from issues\. Changed last wins: 0 added to and 0 removed from issues; 1 added to and 1 removed from cards\./);
  assert.doesNotMatch(report, /has a label today/);
  // The corrected statement: the footers do not wait for a title baseline.
  assert.match(report, /the footers do not: the attachment handler installs or refreshes both footers on every active pair/);
});
