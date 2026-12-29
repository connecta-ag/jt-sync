import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptionOptions, applyAdoption, archivedSuspension, footerPairsPerCycle, formatApply, manualEvidence, releasePlan, separateCard, separateIssue, startingValues, type AdoptRule } from '../adopt-apply.ts';
import { cardFooters, type AdoptionPlan } from '../adopt.ts';
import { ownsCard } from '../adopt-footer.ts';
import type { AdoptionInput } from '../adopt-read.ts';
import { reactivatePair } from '../reactivate.ts';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import type { SyncConfig } from '../config.ts';
import { threeWay } from '../field-sync.ts';
import { cardBody, descriptionHold, issueBody, sameBlocks } from '../fields/description.ts';
import { decidePeople, type PeopleState } from '../fields/people.ts';
import { mergeLabels } from '../fields/labels.ts';
import { appendAdf, appendMarkdown, parseAdf, parseMarkdown, type Adf } from '../footer.ts';
import { adoptionSuspension, GateRefusal, type WriteGate } from '../gate.ts';
import { ProviderError, type Fetch } from '../http.ts';
import { fixture, json, demoConfig } from './fixture.ts';
import { Engine } from '../engine.ts';
import { JiraClient } from '../clients/jira.ts';
import { TrelloClient } from '../clients/trello.ts';

const site = 'https://example.atlassian.net', sep = ' ⁃ ';
const unitoCard = (key: string, title = '', lead = '') => `${lead}┆Card is synchronized with this [Jira Task](${site}/browse/${key}${title})`;
const grey = [{type: 'textColor', attrs: {color: '#707070'}}];
const unitoIssue = (short: string, rows: string[] = []) => ({type: 'paragraph', content: [
  {type: 'text', text: '┆'}, {type: 'text', text: 'Issue is synchronized with a ', marks: grey},
  {type: 'text', text: 'Trello card', marks: [{type: 'link', attrs: {href: `https://trello.com/c/${short}`}}, ...grey]},
  ...rows.flatMap(row => [{type: 'hardBreak'}, {type: 'text', text: '┆'}, {type: 'text', text: row, marks: grey}])
]});
const para = (text: string) => ({type: 'paragraph', content: [{type: 'text', text}]});
const doc = (...content: Adf['content']): Adf => ({type: 'doc', version: 1, content});

test('Card footers: the real Unito shapes are separated and the body stays the same', () => {
  const shapes = [
    'Body line.\n\n' + unitoCard('ACME-1') + '\n',
    'Body line.\n\n---\n\n' + unitoCard('ACME-1', ' "‌"'),
    'Body line.\n\n' + unitoCard('ACME-1', ' "‌"', ' ') + '\n'
  ];
  for (const desc of shapes) {
    const result = separateCard(desc);
    assert.ok(result.ok, JSON.stringify(desc));
    assert.equal(result.footer, 'unito-last');
    assert.ok(sameBlocks(cardBody(result.body).blocks, cardBody('Body line.').blocks));
  }
  const inline = separateCard(unitoCard('ACME-2', ' "‌"') + '\n\nText after the footer.');
  assert.ok(inline.ok && inline.footer === 'unito-inline' && sameBlocks(cardBody(inline.body).blocks, cardBody('Text after the footer.').blocks));
  // Glued to the text above, the footer line is part of a human paragraph: nothing is separated.
  assert.equal(separateCard('Human text\n' + unitoCard('ACME-3')).ok, false);
  const none = separateCard('No footer');
  assert.ok(none.ok && none.footer === 'none');
  assert.equal(separateCard(unitoCard('ACME-4') + '\n\n' + unitoCard('ACME-5')).ok, false);
  // An indented code example that looks like a footer is human content: never removed.
  for (const indent of ['    ', '\t']) {
    const code = 'Example:\n\n' + indent + unitoCard('ACME-6');
    const kept = separateCard(code);
    assert.ok(kept.ok && kept.footer === 'none' && kept.body === code, JSON.stringify(indent));
    const both = separateCard(code + '\n\nMore text\n\n' + unitoCard('ACME-7'));
    assert.ok(both.ok && both.footer === 'unito-last' && both.body.includes(indent + unitoCard('ACME-6')));
  }
});

test('Issue footers: the attachment row Unito writes (the card\'s Trello files, and links named by their own address) belongs to the footer; any other link does not', () => {
  const file = (name: string, href = `https://trello.com/1/cards/${'a1'.repeat(12)}/attachments/${'b2'.repeat(12)}/download/${name}`) =>
    ({type: 'text', text: name, marks: [{type: 'link', attrs: {href}}, ...grey]});
  const sep = {type: 'text', text: ' | ', marks: grey};
  const withFiles = (...row: object[]) => {
    const footer = unitoIssue('card0001', ['Task owner: J. Doe']);
    footer.content.push({type: 'hardBreak'}, {type: 'text', text: '┆'}, {type: 'text', text: 'Attachments: ', marks: grey}, ...row as never[]);
    return separateIssue(doc(para('Body'), footer));
  };
  for (const row of [[file('original-email.eml')], [file('a.csv'), sep, file('b.csv'), sep, file('scheduler.png')]]) {
    const result = withFiles(...row);
    assert.ok(result.ok && result.footer === 'unito-last');
    assert.deepEqual(result.body.content, [para('Body')]);
  }
  const web = 'https://app.example.org/prototypes/redesign/careers.html#';
  for (const row of [[file('graphic.png'), sep, file('graphic.png'), sep, file(web.replaceAll('/', '&#x2F;'), web)], [file(web, web)], [file('https://example.org/a?b=1&amp;c=2', 'https://example.org/a?b=1&c=2')]]) {
    const result = withFiles(...row);
    assert.ok(result.ok && result.footer === 'unito-last');
    assert.deepEqual(result.body.content, [para('Body')]);
  }
  assert.equal(withFiles(file('https://example.org/other', web)).ok, false);
  assert.equal(withFiles(file('https:&amp;#x2F;&amp;#x2F;example.org', 'https://example.org')).ok, false, 'Entities are decoded once');
  assert.equal(withFiles(file('javascript:alert(1)', 'javascript:alert(1)')).ok, false);
  assert.equal(withFiles(file('mailto:a@example.org', 'mailto:a@example.org')).ok, false);
  assert.equal(withFiles(file('report.pdf', 'https://example.org/report.pdf')).ok, false);
  assert.equal(withFiles(file('a.csv', `http://trello.com/1/cards/${'a1'.repeat(12)}/attachments/${'b2'.repeat(12)}/download/a.csv`)).ok, false);
  assert.equal(withFiles(file('card', 'https://trello.com/c/abcd1234')).ok, false);
  assert.equal(withFiles(file('a.csv'), {type: 'text', text: ' and see ', marks: grey}, file('b.csv')).ok, false);
  assert.equal(withFiles(file('a.csv'), sep, {type: 'text', text: 'b.csv', marks: grey}).ok, false);
  assert.equal(withFiles().ok, false);
  const linkedOwner = unitoIssue('card0001');
  linkedOwner.content.push({type: 'hardBreak'}, {type: 'text', text: '┆'}, {type: 'text', text: 'Task owner: ', marks: grey}, file('J. Doe') as never);
  assert.equal(separateIssue(doc(para('Body'), linkedOwner)).ok, false);
});

test('Issue footers: rows such as Task owner belong to the footer, other text in the paragraph stops the separation', () => {
  const withRows = separateIssue(doc(para('Body'), {type: 'rule'}, unitoIssue('card0001', ['Task owner: J. Doe'])));
  assert.ok(withRows.ok && withRows.footer === 'unito-last');
  assert.deepEqual(withRows.body.content, [para('Body')]);
  const plain = separateIssue(doc(para('Body'), unitoIssue('card0001')));
  assert.ok(plain.ok && sameBlocks(issueBody(plain.body).blocks, issueBody(doc(para('Body'))).blocks));
  const human = unitoIssue('card0001');
  human.content.push({type: 'hardBreak'}, {type: 'text', text: 'A human sentence'} as never);
  assert.equal(separateIssue(doc(para('Body'), human)).ok, false);
  const inline = separateIssue(doc(unitoIssue('card0001'), para('After')));
  assert.ok(inline.ok && inline.footer === 'unito-inline' && sameBlocks(issueBody(inline.body).blocks, issueBody(doc(para('After'))).blocks));
});

const config = (extra: Partial<SyncConfig> = {}): SyncConfig => {
  const c = structuredClone(fixtureConfig);
  return {...c, footerFields: [], customFields: [], users: [], ...extra};
};
let fixtureConfig: SyncConfig;
test.before(async () => { fixtureConfig = (await import('./fixture.ts')).demoConfig(); });

const listId = () => fixtureConfig.status.lists[0].listId;
function card(n: number, desc: string, extra: Partial<TrelloCard> = {}): TrelloCard {
  const short = `card${String(n).padStart(4, '0')}`;
  return {id: n.toString(16).padStart(24, 'a'), idBoard: fixtureConfig.trello.boardId, idList: listId(), name: `DEMO-${n}${sep}Title`, desc, shortLink: short, closed: false,
    dateLastActivity: '2026-11-01T10:00:00.000Z', url: `https://trello.com/c/${short}/1-title`, idMembers: [], labels: [], due: null, customFieldItems: [], attachments: [], ...extra};
}
function issue(n: number, description: Adf | null, extra: Partial<JiraIssue['fields']> = {}): JiraIssue {
  const status = fixtureConfig.status.lists[0].defaultStatusId;
  return {id: String(1000 + n), key: `DEMO-${n}`, fields: {project: {id: fixtureConfig.jira.projectId}, security: null, summary: 'Title', updated: '2026-11-01T09:00:00.000Z', created: '2026-01-01T00:00:00.000Z',
    description, labels: [], status: {id: status, name: 'S', statusCategory: {key: 'new'}}, assignee: null, duedate: null, attachment: [], ...extra}};
}
const defs = {board: [], jira: [], labels: [{id: 'l'.repeat(24), name: 'Frontend Development', color: 'sky'}, {id: 'm'.repeat(24), name: 'Konzept', color: 'red'}]};

test('Starting values: the engine three way rule then writes the winner of each rule, equal fields are stored as they are', () => {
  const c = card(1, 'Card text\n\n' + unitoCard('DEMO-1'), {name: `DEMO-1${sep}New title`, labels: [{id: 'l'.repeat(24), name: 'Frontend Development', color: 'sky'}], dateLastActivity: '2026-11-01T08:00:00.000Z'});
  const i = issue(1, doc(para('Issue text'), unitoIssue('card0001')), {summary: 'Old title', labels: ['Konzept'], updated: '2026-11-02T00:00:00.000Z'});
  const bodies = {trello: cardBody(separateCard(c.desc).ok ? (separateCard(c.desc) as {body: string}).body : ''), jira: issueBody((separateIssue(i.fields.description) as {body: Adf}).body)};
  for (const [rule, winner] of [['trelloLeads', 'trello'], ['lastChanged', 'jira']] as [AdoptRule, 'trello' | 'jira'][]) {
    const start = startingValues(config(), defs, c, i, bodies, rule);
    const target = winner === 'trello' ? 'jira' : 'trello';
    for (const field of ['title', 'description'] as const) {
      const t = field === 'title' ? 'New title' : bodies.trello.blocks, j = field === 'title' ? 'Old title' : bodies.jira.blocks;
      const base = start.values[field];
      const decision = threeWay(base.trello, {value: t, updatedAt: c.dateLastActivity}, {value: j, updatedAt: i.fields.updated}, field === 'title' ? undefined : sameBlocks as never, base.jira);
      assert.equal(decision.kind, 'write', `${rule} ${field}`);
      assert.equal(decision.kind === 'write' && decision.target, target, `${rule} ${field}`);
    }
    const labels = start.values.labels as {trello: string[]; jira: string[]};
    const merged = mergeLabels(['Frontend_Development'], ['Konzept'], labels.trello, labels.jira, {trello: c.dateLastActivity, jira: i.fields.updated});
    assert.deepEqual(winner === 'trello' ? merged.jira : merged.trello, winner === 'trello' ? ['Frontend_Development'] : ['Konzept']);
    assert.ok(start.equal.includes('status') && start.equal.includes('due') && start.equal.includes('people'));
    assert.equal(start.differences.find(d => d.field === 'labels')!.writes, winner === 'trello' ? 1 : 2, 'One Jira label update, or one add and one remove on the card');
  }
});

test('Starting values: a card image line and a Jira image block at the same place are equal, with one value per side', () => {
  const image = `![image.webp](https://trello.com/1/cards/${'a'.repeat(24)}/attachments/${'b'.repeat(24)}/download/image.webp)`;
  const media = {type: 'mediaSingle', attrs: {layout: 'center'}, content: [{type: 'media', attrs: {id: 'm', type: 'file', collection: 'c'}}]};
  const c = card(5, ''), i = issue(5, null);
  const bodies = (text: string) => ({trello: cardBody(`Same text\n\n${image}`), jira: issueBody(doc(para(text), media))});
  for (const rule of ['trelloLeads', 'lastChanged'] as AdoptRule[]) {
    const same = bodies('Same text'), start = startingValues(config(), defs, c, i, same, rule, 'jira');
    assert.ok(start.equal.includes('description'), rule);
    assert.equal(start.differences.some(d => d.field === 'description'), false, rule);
    assert.equal(start.expectedWrites, 0, rule);
    assert.deepEqual(start.values.description, {trello: same.trello.blocks, jira: same.jira.blocks}, rule);
    const other = bodies('Other text'), differs = startingValues(config(), defs, c, i, other, rule, 'jira');
    assert.equal(differs.equal.includes('description'), false, rule);
    const loser = rule === 'trelloLeads' ? other.jira.blocks : other.trello.blocks;
    assert.deepEqual(differs.values.description, {trello: loser, jira: loser}, rule);
    assert.deepEqual(differs.differences.find(d => d.field === 'description'), {field: 'description', target: rule === 'trelloLeads' ? 'jira' : 'trello', writes: 1}, rule);
    const decision = threeWay(loser, {value: other.trello.blocks, updatedAt: '2026-11-13T12:00:00Z'}, {value: other.jira.blocks, updatedAt: '2026-11-13T12:30:00Z'}, sameBlocks, loser);
    assert.equal(decision.kind === 'write' && decision.target, rule === 'trelloLeads' ? 'jira' : 'trello', rule);
    assert.equal(descriptionHold(decision, other.trello, other.jira), undefined, rule);
    const extra = {trello: cardBody(`Same text\n\n${image}\n\n${image}`), jira: other.jira}, held = startingValues(config(), defs, c, i, extra, 'trelloLeads', 'jira');
    assert.deepEqual(held.differences.find(d => d.field === 'description'), {field: 'description', target: null, writes: 0, note: 'held: the engine refuses this write'}, rule);
  }
});

test('Starting values for people make decidePeople act for the winner, and never remove a member', () => {
  const users = [{trelloMemberId: 'a'.repeat(24), jiraAccountId: 'acc-a', displayName: 'A', confirmed: true}, {trelloMemberId: 'b'.repeat(24), jiraAccountId: 'acc-b', displayName: 'B', confirmed: true}];
  const cfg = config({users});
  const base = (start: ReturnType<typeof startingValues>) => start.values.people.trello as PeopleState;
  const bodies = {trello: cardBody(''), jira: issueBody(null)};
  // The issue is assigned to B, the card has A only.
  const c = card(2, '', {idMembers: ['a'.repeat(24)]}), i = issue(2, null, {assignee: {accountId: 'acc-b', displayName: 'B'}});
  assert.deepEqual(decidePeople(users, c.idMembers!, 'acc-b', base(startingValues(cfg, defs, c, i, bodies, 'trelloLeads'))), {kind: 'assign', accountId: 'acc-a'});
  assert.deepEqual(decidePeople(users, c.idMembers!, 'acc-b', base(startingValues(cfg, defs, c, i, bodies, 'lastChanged', 'jira'))), {kind: 'add-member', memberId: 'b'.repeat(24)});
  // No assignee, A on the card: Trello leads assigns A; a newer Jira keeps the member.
  const u = issue(3, null);
  assert.deepEqual(decidePeople(users, c.idMembers!, null, base(startingValues(cfg, defs, c, u, bodies, 'trelloLeads'))), {kind: 'assign', accountId: 'acc-a'});
  assert.deepEqual(decidePeople(users, c.idMembers!, null, base(startingValues(cfg, defs, c, u, bodies, 'lastChanged', 'jira'))), {kind: 'none'});
});

test('Starting values: a Jira priority that cannot be cleared is kept for an empty card under Trello leads', () => {
  const mapping = fixtureConfig.customFields![0];
  const board = [{id: mapping.trelloFieldId, idModel: fixtureConfig.trello.boardId, name: 'Prio', type: 'list' as const, options: Object.keys(mapping.optionMap!).map((id, n) => ({id, value: {text: ['High', 'Medium', 'Low'][n]}}))}];
  const jira = [{id: 'priority', name: 'Priority', schema: mapping.jiraSchema, allowedValues: Object.values(mapping.optionMap!).map(id => ({id, name: id})), defaultValue: {id: '3'}}];
  const start = startingValues(config({customFields: [mapping]}), {...defs, board, jira}, card(4, ''), issue(4, null, {priority: {id: '2', name: '2'}}), {trello: cardBody(''), jira: issueBody(null)}, 'trelloLeads');
  const key = `custom:${mapping.trelloFieldId}:priority`;
  assert.deepEqual(start.values[key], {trello: null, jira: '0000000000000000000000f2'});
  assert.equal(start.differences.find(d => d.field === key)!.writes, 0);
});

test('Manual pairs need evidence: key prefix and issue link, or the card link', () => {
  const c = card(5, 'No footer'), withLink = issue(5, doc(unitoIssue('card0005')));
  assert.deepEqual(manualEvidence(c, withLink, sep), {ok: true, evidence: 'the card title carries the issue key and the issue footer links the card'});
  assert.equal(manualEvidence({...c, name: 'Other title'}, withLink, sep).ok, false);
  assert.equal(manualEvidence(c, issue(5, doc(para('No footer'))), sep).ok, false);
  assert.equal(manualEvidence({...c, name: 'Other', desc: unitoCard('DEMO-5') + '\n\nAfter'}, issue(5, null), sep).ok, true);
});

test('Release budget: pairs without engine writes always go, others while they fit 40, a field above 8 writes is refused', () => {
  // A board under Trello leads: 22 label updates and 6 descriptions in 56 pairs.
  const board = Array.from({length: 56}, (_, n) => ({expectedWrites: n < 22 ? 1 : n < 28 ? 1 : 0, maxFieldWrites: n < 28 ? 1 : 0}));
  assert.ok(releasePlan(board).every(decision => decision === 'release'));
  const heavy = Array.from({length: 20}, () => ({expectedWrites: 3, maxFieldWrites: 3}));
  const decisions = releasePlan(heavy);
  assert.equal(decisions.filter(d => d === 'release').length, 13);
  assert.equal(decisions.filter(d => d === 'defer').length, 7);
  assert.deepEqual(releasePlan([{expectedWrites: 9, maxFieldWrites: 9}]), ['refuse']);
});

/** Pair, gate and footer values as adopt-apply builds them, for tests through the real gate. */
const footerFor = (cardId: string, issueId: string, key: string) => ({
  desc: (old: string) => appendMarkdown(old, {provider: 'jira', id: issueId, url: `${site}/browse/${key}`}),
  adf: (old: Adf | null) => appendAdf(old, {provider: 'trello', id: cardId, url: 'https://trello.com/c/x'})
});

test('Footer pacing through the real gate: 30 pairs, 60 adoption writes, no loop breaker; the gate checks suspension and footer only', async t => {
  const queries: string[] = [];
  const fetchFn: Fetch = async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET';
    if (method !== 'GET') { queries.push(url.search); return new Response(null, {status: 204}); }
    const cardMatch = url.pathname.match(/^\/1\/cards\/([a-f0-9]{24})$/), issueMatch = url.pathname.match(/^\/rest\/api\/3\/issue\/(\d+)$/);
    if (cardMatch) return json({id: cardMatch[1], idBoard: f.config.trello.boardId, closed: false, desc: 'old', name: 'x'});
    if (issueMatch) return json({id: issueMatch[1], fields: {project: {id: f.config.jira.projectId}, security: null, description: null, summary: 'x'}});
    return json({});
  };
  const f = fixture(t, fetchFn);
  const pairs = Array.from({length: 30}, (_, n) => f.store.importPair(f.config.flow, n.toString(16).padStart(24, 'c'), String(5000 + n), `DEMO-${n}`, 'https://trello.com/c/x', adoptionSuspension));
  const { TrelloClient } = await import('../clients/trello.ts'), { JiraClient } = await import('../clients/jira.ts');
  const trello = new TrelloClient(f.config, f.trello, f.gate), jira = new JiraClient(f.config, f.jira, f.gate);
  const both = async (pair: {id: number; card_id: string; issue_id: string}, quiet = true) => {
    const value = footerFor(pair.card_id, pair.issue_id, 'DEMO-1');
    await trello.setDescription(pair.card_id, value.desc('old'), {pair: pair.id, expected: 'old', adoption: true});
    await jira.setDescription(pair.issue_id, value.adf(null), {pair: pair.id, expected: null, adoption: true, quiet});
  };
  for (const [n, pair] of pairs.entries()) {
    if (n % 20 === 0) await f.gate.beginCycle();
    await both(pair);
  }
  assert.equal(f.store.pauseReason(f.config.flow), undefined);
  assert.equal(f.writes().length, 60);
  assert.equal(f.store.writeSummary().filter(row => row.field === 'footer').reduce((n, row) => n + row.count, 0), 60);
  assert.equal(queries.filter(q => q === '?notifyUsers=false').length, 30);
  const one = pairs[0];
  // Remark 6: the gate itself refuses a body change, an active pair, and quiet without adoption has no effect.
  await assert.rejects(trello.setDescription(one.card_id, 'replacement body', {pair: one.id, expected: 'old', adoption: true}), /must end in the engine footer|would change/);
  await assert.rejects(trello.setDescription(one.card_id, footerFor(one.card_id, one.issue_id, 'DEMO-1').desc('changed'), {pair: one.id, expected: 'old', adoption: true}), /would change the card body/);
  await assert.rejects(trello.setName(one.card_id, 'x', {pair: one.id, expected: 'x'}), /suspended/);
  const active = f.store.addPair(f.config.flow, 'f'.repeat(24), '9998');
  await assert.rejects(jira.setDescription('9998', footerFor('f'.repeat(24), '9998', 'DEMO-1').adf(null), {pair: active.id, expected: null, adoption: true}), /adoption suspension/);
  const archived = f.store.importPair(f.config.flow, 'd'.repeat(24), '9999', 'DEMO-9999', 'https://trello.com/c/y', archivedSuspension);
  await assert.rejects(trello.setDescription(archived.card_id, footerFor(archived.card_id, '9999', 'DEMO-1').desc('old'), {pair: archived.id, expected: 'old', adoption: true}), /suspended/);
  await f.gate.beginCycle();
  const before = queries.length;
  await jira.setDescription(active.issue_id, doc(para('engine write')), {pair: active.id, expected: null, quiet: true} as never);
  assert.equal(queries.slice(before).filter(q => q.includes('notifyUsers')).length, 0, 'quiet is honoured only with adoption');
  // Replaced on 14 November: without new gate cycles the 41st write of one cycle is deferred (soft limit), not a pause.
  await f.gate.beginCycle();
  const more = Array.from({length: 21}, (_, n) => f.store.importPair(f.config.flow, (n + 100).toString(16).padStart(24, 'e'), String(7000 + n), `DEMO-${7000 + n}`, 'https://trello.com/c/z', adoptionSuspension));
  const sentBefore = f.writes().length;
  for (const pair of more.slice(0, 20)) await both(pair);
  const last = more[20], value = footerFor(last.card_id, last.issue_id, 'DEMO-1');
  assert.deepEqual(await trello.setDescription(last.card_id, value.desc('old'), {pair: last.id, expected: 'old', adoption: true}), {sent: false, reason: 'deferred'});
  assert.equal(f.writes().length - sentBefore, 40);
  assert.equal(f.store.pauseReason(f.config.flow), undefined);
});

test('Footer pacing through the real gate: 120 pairs in adopt-apply\'s own cycles never count as capped, so the loop breaker stays quiet', async t => {
  const fetchFn: Fetch = async (input, init) => {
    const url = new URL(String(input));
    if ((init?.method ?? 'GET') !== 'GET') return new Response(null, {status: 204});
    const cardMatch = url.pathname.match(/^\/1\/cards\/([a-f0-9]{24})$/), issueMatch = url.pathname.match(/^\/rest\/api\/3\/issue\/(\d+)$/);
    if (cardMatch) return json({id: cardMatch[1], idBoard: f.config.trello.boardId, closed: false, desc: 'old', name: 'x'});
    if (issueMatch) return json({id: issueMatch[1], fields: {project: {id: f.config.jira.projectId}, security: null, description: null, summary: 'x'}});
    return json({});
  };
  const f = fixture(t, fetchFn);
  const { TrelloClient } = await import('../clients/trello.ts'), { JiraClient } = await import('../clients/jira.ts');
  const trello = new TrelloClient(f.config, f.trello, f.gate), jira = new JiraClient(f.config, f.jira, f.gate);
  const { footerAttemptsPerCycle } = await import('../adopt-apply.ts'), { writesPerCycle } = await import('../gate.ts');
  assert.ok(footerAttemptsPerCycle < writesPerCycle, 'A full adoption cycle must stay below the soft limit');
  const pairs = Array.from({length: 120}, (_, n) => f.store.importPair(f.config.flow, n.toString(16).padStart(24, 'a'), String(8000 + n), `DEMO-${8000 + n}`, 'https://trello.com/c/x', adoptionSuspension));
  let attempts = footerAttemptsPerCycle, cycles = 0;
  for (const pair of pairs) {
    if (attempts + 2 > footerAttemptsPerCycle) { await f.gate.beginCycle(); attempts = 0; cycles++; }
    const value = footerFor(pair.card_id, pair.issue_id, 'DEMO-1');
    assert.equal((await trello.setDescription(pair.card_id, value.desc('old'), {pair: pair.id, expected: 'old', adoption: true})).sent, true);
    assert.equal((await jira.setDescription(pair.issue_id, value.adf(null), {pair: pair.id, expected: null, adoption: true, quiet: true})).sent, true);
    attempts += 2;
  }
  assert.ok(cycles > 5, 'More adoption cycles than the breaker tolerates capped ones');
  assert.equal(f.writes().length, 240);
  assert.equal(f.store.pauseReason(f.config.flow), undefined);
  assert.equal(f.store.cursor<number>(f.config.flow, 'cappedCycles') ?? 0, 0);
});

/** In-memory clients and the fresh full read: the runner's logic and the state file, without a provider. */
function world(cards: TrelloCard[], issues: JiraIssue[], options: {issueWrites?: number; refuseQuiet?: boolean; onCardRead?: (card: TrelloCard) => void} = {}) {
  const writes: string[] = [], contexts: {quiet?: boolean}[] = [];
  const clone = <T>(v: T) => structuredClone(v);
  const trello = {
    cards: async () => cards.map(clone), card: async (id: string) => { const c = cards.find(c => c.id === id)!; options.onCardRead?.(c); return clone(c); }, labels: async () => [], customFields: async () => [],
    setDescription: async (id: string, value: string) => { const c = cards.find(c => c.id === id)!; c.desc = value; c.dateLastActivity = new Date().toISOString(); writes.push(`trello ${c.shortLink}`); return {sent: true as const, value: clone(c)}; },
    clockOffsetMs: 0
  };
  const jira = {
    issue: async (id: string) => clone(issues.find(i => i.id === id || i.key === id)!), availableFields: async () => [],
    setDescription: async (id: string, value: Adf, context: {quiet?: boolean}) => {
      contexts.push({quiet: context.quiet});
      if (options.refuseQuiet && context.quiet) throw new ProviderError('jira', 403, 'provider rejected write');
      if (options.issueWrites && options.issueWrites-- > 0) throw new ProviderError('jira', null, 'request failed; outcome may be unknown');
      const i = issues.find(i => i.id === id)!; i.fields.description = value; i.fields.updated = new Date().toISOString(); writes.push(`jira ${i.key}`); return {sent: true as const, value: undefined};
    },
    clockOffsetMs: 0
  };
  const read = async (): Promise<AdoptionInput> => ({readAt: new Date().toISOString(), site, titleSeparator: sep, timeZone: 'Europe/Berlin',
    board: {id: fixtureConfig.trello.boardId, shortLink: 'AbCd1234', name: 'Unit board', closed: false}, project: {id: fixtureConfig.jira.projectId, key: 'DEMO', name: 'Unit', issueTypes: []},
    lists: [], members: [], formerMembers: [], boardLabels: [], customFields: [], statuses: [], jiraUsers: [], jiraFields: [], resolved: {jira: {}, trello: {}},
    cards: cards.map(c => ({id: c.id, shortLink: c.shortLink, name: c.name, desc: c.desc, closed: c.closed, idList: c.idList, idMembers: c.idMembers ?? [], labels: (c.labels ?? []).map(({id, name, color}) => ({id, name, color})), due: c.due ?? null, dateLastActivity: c.dateLastActivity, customFieldItems: [], comments: 0, attachments: 0})),
    issues: issues.map(i => ({id: i.id, key: i.key, issueType: 'Task', summary: i.fields.summary, description: clone(i.fields.description), status: {id: i.fields.status.id, name: i.fields.status.name, category: i.fields.status.statusCategory.key},
      assignee: null, labels: i.fields.labels ?? [], duedate: null, priority: null, security: i.fields.security !== null, updated: i.fields.updated, created: i.fields.created, comments: 0, attachments: 0, fields: {}}))});
  return {writes, contexts, trello: trello as never, jira: jira as never, read};
}
const planOf = (pairs: [TrelloCard, JiraIssue][], kind = 'mutual'): AdoptionPlan => ({board: {id: fixtureConfig.trello.boardId}, project: {id: fixtureConfig.jira.projectId, url: `${site}/browse/DEMO`},
  records: {cards: pairs.map(([c, i]) => ({id: c.id, class: kind, links: kind === 'mutual' ? [i.key] : [], pairWith: i.key})), issues: pairs.map(([, i]) => ({ref: i.key, id: i.id}))}} as unknown as AdoptionPlan);
const gateStub = () => { const g = {cycles: 0, beginCycle: async () => { g.cycles++; }}; return g; };
const run = (f: ReturnType<typeof fixture>, cfg: SyncConfig, plan: AdoptionPlan, w: ReturnType<typeof world>, extra: Partial<Parameters<typeof applyAdoption>[2]> = {}) =>
  applyAdoption(cfg, plan, {rule: 'trelloLeads', archived: 'suspended', dryRun: false, store: f.store, gate: gateStub() as unknown as WriteGate, trello: w.trello, jira: w.jira, read: w.read, ...extra});

test('adopt-apply: imports, replaces both footers, a second run is a no op, an interrupted run is completed, archived pairs are stored suspended', async t => {
  const f = fixture(t);
  const cfg = config();
  const one = card(11, 'Body one\n\n' + unitoCard('DEMO-11') + '\n'), two = card(12, 'Body two\n\n---\n\n' + unitoCard('DEMO-12', ' "\u200c"'));
  const old = card(13, unitoCard('DEMO-13'), {closed: true});
  const issues = [issue(11, doc(para('Body one'), unitoIssue('card0011', ['Task owner: J. Doe']))), issue(12, doc(para('Body two'), {type: 'rule'}, unitoIssue('card0012'))), issue(13, doc(unitoIssue('card0013')))];
  const plan = planOf([[one, issues[0]], [two, issues[1]], [old, issues[2]]]);
  const w = world([one, two, old], issues, {issueWrites: 1});
  const first = await run(f, cfg, plan, w);
  assert.deepEqual(first.adopted.map(r => r.issue), ['DEMO-12']);
  assert.deepEqual(first.held.map(r => r.issue), ['DEMO-11']);
  assert.deepEqual(first.suspended.map(r => r.issue), ['DEMO-13']);
  const pairs = f.store.pairs(cfg.flow);
  assert.equal(f.store.suspension(pairs.find(p => p.issue_id === '1011')!.id), adoptionSuspension);
  assert.equal(f.store.suspension(pairs.find(p => p.issue_id === '1013')!.id), archivedSuspension);
  assert.equal(f.store.suspension(pairs.find(p => p.issue_id === '1012')!.id), undefined);
  assert.ok(f.store.baseline(pairs.find(p => p.issue_id === '1012')!.id, 'title'));
  const second = await run(f, cfg, plan, w);
  assert.deepEqual(second.adopted.map(r => r.issue), ['DEMO-11'], 'The interrupted pair is completed');
  assert.deepEqual(w.writes, ['trello card0011', 'trello card0012', 'jira DEMO-12', 'jira DEMO-11'], 'The completed card footer is not written again; the archived card gets no write');
  const third = await run(f, cfg, plan, w);
  assert.deepEqual([third.adopted.length, third.alreadyAdopted.length, w.writes.length], [0, 3, 4], 'A repeat run changes nothing');
  for (const [c, i] of [[one, issues[0]], [two, issues[1]]] as const) {
    assert.ok(parseMarkdown(c.desc).some(link => link.owned && link.id === i.id));
    assert.ok(parseAdf(i.fields.description).some(link => link.owned && link.id === c.id));
    assert.ok(sameBlocks(cardBody(c.desc).blocks, issueBody(i.fields.description).blocks));
    assert.equal(appendMarkdown(c.desc, {provider: 'jira', id: i.id, url: `${site}/browse/${i.key}`}), c.desc);
    assert.deepEqual(appendAdf(i.fields.description, {provider: 'trello', id: c.id, url: `https://trello.com/c/${c.shortLink}`}), i.fields.description);
    assert.doesNotMatch(c.desc, /\n\n\n/);
  }
  const pairTime = f.store.cursor<number>(cfg.flow, `commentPairTime:${pairs.find(p => p.issue_id === '1011')!.id}:jira`);
  assert.ok(pairTime && Math.abs(pairTime - Date.now()) < 60_000, 'Comments are copied only from the adoption time on');
  // Remark 7: reactivate refuses a pair whose adoption is not complete; a reopened archived card is completed by a rerun.
  const archivedPair = pairs.find(p => p.issue_id === '1013')!;
  await assert.rejects(reactivatePair(cfg, f.store, {} as never, archivedPair.id), /run adopt-apply to complete it/);
  old.closed = false;
  const reopened = await run(f, cfg, plan, w);
  assert.deepEqual(reopened.adopted.map(r => r.issue), ['DEMO-13']);
  assert.equal(f.store.suspension(archivedPair.id), undefined);
  assert.ok(ownsCard(old.desc, {id: '1013', url: `${site}/browse/DEMO-13`}));
});

test('adopt-apply: rule (a) and rule (b) pairs are adopted by default; a manual pair needs evidence; a pair changed since the plan is skipped', async t => {
  const f = fixture(t);
  const changed = card(21, 'Body\n\n' + unitoCard('DEMO-99'));
  const bare = card(22, 'Card without footer');
  const inline = card(24, unitoCard('DEMO-24', ' "\u200c"') + '\n\nText after the footer');
  const manual = card(23, 'Manual body\n\n' + unitoCard('DEMO-23'), {name: 'A title without key'});
  const issues = [issue(21, doc(unitoIssue('card0021'))), issue(22, doc(para('Card without footer'), unitoIssue('card0022'))), issue(23, doc(para('Manual body'))), issue(24, doc(para('Text after the footer'), unitoIssue('card0024')))];
  const plan = planOf([[changed, issues[0]], [inline, issues[3]]]);
  const records = plan.records.cards as {id: string; class: string; links: string[]; pairWith?: string}[];
  records.push({id: bare.id, class: 'repairable', links: [], pairWith: 'DEMO-22'});
  records[1].class = 'repairable';
  (plan.records.issues as {ref: string; id: string}[]).push({ref: 'DEMO-22', id: '1022'}, {ref: 'DEMO-23', id: '1023'});
  const cfg = config({adoption: {manualPairs: [{cardId: manual.id, issueKey: 'DEMO-23'}]}});
  const w = world([changed, bare, manual, inline], issues);
  const result = await run(f, cfg, plan, w, {rule: 'lastChanged', archived: 'skip'});
  assert.deepEqual(result.skipped.map(r => r.issue), ['DEMO-21']);
  assert.match(result.skipped[0].reason, /^changed since the plan/);
  assert.deepEqual(result.adopted.map(r => r.issue).sort(), ['DEMO-22', 'DEMO-23', 'DEMO-24']);
  assert.deepEqual(result.repaired.map(r => [r.issue, r.evidence.split(':')[0]]).sort(), [['DEMO-22', 'only the issue links'], ['DEMO-23', 'manual pair (adoption.manualPairs)'], ['DEMO-24', 'both link each other, but the card footer is not the last block']]);
  assert.ok(bare.desc.startsWith('Card without footer\n\n---\n\n┆Card is synchronized'));
  assert.ok(inline.desc.startsWith('Text after the footer\n\n---\n\n┆Card is synchronized') && cardFooters(inline.desc).length === 1);
  assert.ok(parseAdf(issues[2].fields.description).some(link => link.owned && link.id === manual.id), 'The issue without footer gets the engine footer');
  // Without evidence a manual pair is held, never written.
  const f2 = fixture(t), stranger = card(25, 'No link', {name: 'Unrelated'}), lone = issue(25, doc(para('x')));
  const plan2 = planOf([]);
  (plan2.records.issues as {ref: string; id: string}[]).push({ref: 'DEMO-25', id: '1025'});
  const w2 = world([stranger], [lone]);
  const refused = await run(f2, config({adoption: {manualPairs: [{cardId: stranger.id, issueKey: 'DEMO-25'}]}}), plan2, w2);
  assert.match(refused.held[0].reason, /manual pair without evidence/);
  assert.deepEqual(w2.writes, []);
});

test('Review 1: a Jira footer paragraph with extra content (smart link, mark, attribute, human row) is held, nothing removed; the same on Trello', async t => {
  const variants: [string, (n: ReturnType<typeof unitoIssue>) => void][] = [
    ['smart link', n => n.content.push({type: 'inlineCard', attrs: {url: 'https://example.invalid/human-reference'}} as never)],
    ['extra mark', n => (n.content[2] as {marks: unknown[]}).marks.push({type: 'strong'})],
    ['extra attribute', n => Object.assign(n.content[0], {attrs: {localId: 'x'}})],
    ['human row', n => n.content.push({type: 'hardBreak'} as never, {type: 'text', text: 'Human note'} as never)],
    ['link on a row', n => n.content.push({type: 'hardBreak'} as never, {type: 'text', text: '┆Owner: A', marks: [{type: 'link', attrs: {href: 'https://example.invalid'}}]} as never)]
  ];
  for (const [name, change] of variants) {
    const footer = unitoIssue('card0031'); change(footer);
    assert.equal(separateIssue(doc(para('Body'), footer)).ok, false, name);
  }
  assert.equal(separateIssue(doc(para('Body'), unitoIssue('card0031', ['Task owner: J. Doe']))).ok, true, 'Known rows stay removable');
  const f = fixture(t), c = card(31, 'Body\n\n' + unitoCard('DEMO-31')), footer = unitoIssue('card0031');
  footer.content.push({type: 'inlineCard', attrs: {url: 'https://example.invalid/human-reference'}} as never);
  const i = issue(31, doc(para('Body'), footer)), before = JSON.stringify(i.fields.description);
  const w = world([c], [i]);
  const result = await run(f, config(), planOf([[c, i]]), w);
  assert.deepEqual([result.adopted.length, result.held.length, w.writes.length], [0, 1, 0]);
  assert.equal(JSON.stringify(i.fields.description), before);
  // Trello: a visible link title or a footer glued to text is not proven to be the footer.
  const titled = 'Body\n\n' + unitoCard('DEMO-31', ' "Human title"'), kept = separateCard(titled);
  assert.ok(cardFooters(titled).length === 0 && kept.ok && kept.body === titled, 'A visible link title is human content: not a footer, nothing removed');
  assert.equal(separateCard('Body\n' + unitoCard('DEMO-31')).ok, false);
});

test('Review 2: the fresh full read decides; an issue that names a second card, or a second issue naming the card, after the plan makes the pair ambiguous and skipped', async t => {
  const f = fixture(t), c = card(41, 'Body\n\n' + unitoCard('DEMO-41')), i = issue(41, doc(para('Body'), unitoIssue('card0041'), unitoIssue('card0042')));
  const other = card(42, 'Other\n\n' + unitoCard('DEMO-41'));
  const w = world([c, other], [i]);
  const a = await run(f, config(), planOf([[c, i]]), w);
  assert.equal(a.adopted.length, 0); assert.match(a.skipped[0].reason, /^now ambiguous/); assert.deepEqual(w.writes, []);
  const f3 = fixture(t), c3 = card(45, 'Body\n\n' + unitoCard('DEMO-45')), i3 = issue(45, doc(para('Body'), unitoIssue('card0045')));
  const claimant = card(46, 'Other\n\n' + unitoCard('DEMO-45')), untouched = claimant.desc;
  const w3 = world([c3, claimant], [i3]);
  const d = await run(f3, config(), planOf([[c3, i3]]), w3);
  assert.deepEqual([d.adopted.map(r => r.issue), w3.writes, claimant.desc, f3.store.pairs(f3.config.flow).length], [['DEMO-45'], ['trello card0045', 'jira DEMO-45'], untouched, 1]);
  const f2 = fixture(t), bare = card(43, 'Body'), j = issue(43, doc(para('Body'), unitoIssue('card0043'))), copy = issue(44, doc(para('Other'), unitoIssue('card0043')));
  const w2 = world([bare], [j, copy]);
  const b = await run(f2, config(), planOf([[bare, j]], 'repairable'), w2);
  assert.equal(b.adopted.length, 0); assert.match(b.skipped[0].reason, /^now ambiguous/); assert.deepEqual(w2.writes, []);
});

test('Review 3: the direct read decides each write; a contradiction holds the pair; release needs both footers owned and naming each other', async t => {
  // A: the direct read shows the card now linking another issue: held, nothing written.
  const f = fixture(t), c = card(51, 'Body\n\n' + unitoCard('DEMO-51')), i = issue(51, doc(para('Body'), unitoIssue('card0051')));
  let flip = true;
  const w = world([c], [i], {onCardRead: card => { if (flip) { card.desc = 'Body\n\n' + unitoCard('DEMO-999'); flip = false; } }});
  const a = await run(f, config(), planOf([[c, i]]), w);
  assert.equal(a.adopted.length, 0); assert.match(a.held[0].reason, /contradiction in the direct read: the card footer now links DEMO-999/); assert.deepEqual(w.writes, []);
  // B: a resumed pair whose card footer was set back to the Unito footer is written again from the direct read.
  const f2 = fixture(t), i2 = issue(52, doc(para('Body'), unitoIssue('card0052')));
  const c2 = card(52, appendMarkdown('Body', {provider: 'jira', id: i2.id, url: `${site}/browse/${i2.key}`}));
  f2.store.importPair(f2.config.flow, c2.id, i2.id, i2.key, 'https://trello.com/c/card0052', adoptionSuspension);
  let reset = true;
  const w2 = world([c2], [i2], {onCardRead: card => { if (reset) { card.desc = 'Body\n\n' + unitoCard('DEMO-52'); reset = false; } }});
  const b = await run(f2, config(), planOf([[c2, i2]]), w2);
  assert.deepEqual(b.adopted.map(r => r.issue), ['DEMO-52']);
  assert.deepEqual(w2.writes, ['trello card0052', 'jira DEMO-52']);
  assert.ok(ownsCard(c2.desc, {id: i2.id, url: `${site}/browse/DEMO-52`}));
  // C: owned footers whose ownership fragments name other records: held, never released.
  const f3 = fixture(t), i3 = issue(53, null), c3 = card(53, appendMarkdown('Body', {provider: 'jira', id: '99999', url: `${site}/browse/DEMO-53`}));
  i3.fields.description = appendAdf(doc(para('Body')), {provider: 'trello', id: 'b'.repeat(24), url: 'https://trello.com/c/card0053'});
  const w3 = world([c3], [i3]);
  const cc = await run(f3, config(), planOf([[c3, i3]]), w3);
  assert.equal(cc.adopted.length, 0); assert.equal(f3.store.pairs(f3.config.flow).length, 0); assert.deepEqual(w3.writes, []);
});

test('Review 4a: a candidate with an unresolved create intent is skipped and listed', async t => {
  const f = fixture(t), c = card(61, 'Body\n\n' + unitoCard('DEMO-61')), i = issue(61, doc(para('Body'), unitoIssue('card0061')));
  f.store.prepareIntent(f.config.flow, 'trello', c.id, 'jira', {title: c.name, origin: {provider: 'trello', id: c.id, url: c.url}});
  const w = world([c], [i]);
  const result = await run(f, config(), planOf([[c, i]]), w);
  assert.match(result.skipped[0].reason, /unresolved create intent \(pending\) for this card/);
  assert.equal(f.store.pairs(f.config.flow).length, 0); assert.deepEqual(w.writes, []);
});

test('Review 5: quiet support is decided once per run; one refused quiet edit, then normal edits; attempts are paced', async t => {
  const f = fixture(t), cards: TrelloCard[] = [], issues: JiraIssue[] = [];
  for (let n = 200; n < 220; n++) { cards.push(card(n, 'Body\n\n' + unitoCard(`DEMO-${n}`))); issues.push(issue(n, doc(para('Body'), unitoIssue(`card0${n}`)))); }
  const w = world(cards, issues, {refuseQuiet: true}), gate = gateStub();
  const result = await applyAdoption(config(), planOf(cards.map((c, n) => [c, issues[n]])), {rule: 'trelloLeads', archived: 'suspended', dryRun: false, store: f.store, gate: gate as unknown as WriteGate, trello: w.trello, jira: w.jira, read: w.read});
  assert.equal(result.adopted.length, 20);
  assert.deepEqual([result.quietRefused, result.quiet, result.attempts], [1, 'off', 41]);
  assert.deepEqual(w.contexts.map(c => c.quiet), [true, false, ...Array(19).fill(false)]);
  assert.equal(gate.cycles, 2, 'A new gate cycle before the attempts of one cycle would pass 40');
});

test('Review 4b: intent recovery never creates a counterpart for an origin already part of a stored (suspended) pair', async t => {
  let cardRecord!: TrelloCard, issueRecord!: JiraIssue;
  const fetchFn: Fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname, method = init?.method ?? 'GET';
    if (method !== 'GET') return json({}, 500);
    if (/^\/1\/boards\/[^/]+\/cards$/.test(path)) return json([cardRecord]);
    if (/^\/1\/cards\/[a-f0-9]{24}$/.test(path)) return json(cardRecord);
    if (path === '/rest/api/3/search/jql') return json({issues: [issueRecord], isLast: true});
    if (path === `/rest/api/3/issue/${issueRecord.id}`) return json(issueRecord);
    if (path.startsWith('/rest/api/3/issue/')) return json({}, 404);
    return json([]);
  };
  const f = fixture(t, fetchFn);
  cardRecord = card(71, 'Body', {id: Math.floor(Date.now() / 1000).toString(16) + 'a'.repeat(16), idBoard: f.config.trello.boardId});
  issueRecord = issue(71, doc(para('Body'), unitoIssue(cardRecord.shortLink)));
  f.store.enable(f.config.flow, new Date(Date.now() - 60_000).toISOString());
  f.store.setCursor(f.config.flow, `creation:${cardRecord.id}`, {date: new Date().toISOString(), boardId: f.config.trello.boardId});
  const intent = f.store.prepareIntent(f.config.flow, 'trello', cardRecord.id, 'jira', {title: cardRecord.name, origin: {provider: 'trello', id: cardRecord.id, url: cardRecord.url}});
  f.store.importPair(f.config.flow, cardRecord.id, issueRecord.id, issueRecord.key, 'https://trello.com/c/x', adoptionSuspension);
  const { Engine } = await import('../engine.ts'), { TrelloClient } = await import('../clients/trello.ts'), { JiraClient } = await import('../clients/jira.ts');
  const runtime = {gate: f.gate, missing: {}, flushCounters: () => {}, jira: new JiraClient(f.config, f.jira, f.gate), trello: new TrelloClient(f.config, f.trello, f.gate)};
  await new Engine(f.config, f.store, runtime as never).cycle();
  assert.deepEqual(f.writes(), [], 'No create was sent');
  assert.equal(f.store.intents(f.config.flow).find(row => row.id === intent.id)!.status, 'complete');
});

test('Remark 8: no further release with engine writes before the engine has completed a cycle after the previous release', async t => {
  const f = fixture(t), cfg = config();
  const mk = (n: number) => [card(n, 'Card text\n\n' + unitoCard(`DEMO-${n}`)), issue(n, doc(para('Issue text'), unitoIssue(`card${String(n).padStart(4, '0')}`)))] as [TrelloCard, JiraIssue];
  const a = mk(81), b = mk(82);
  const w = world([a[0]], [a[1]]);
  assert.equal((await run(f, cfg, planOf([a]), w)).adopted.length, 1);
  const w2 = world([a[0], b[0]], [a[1], b[1]]);
  const waiting = await run(f, cfg, planOf([a, b]), w2);
  assert.match(waiting.deferred[0].reason, /waiting until the engine has completed a cycle/);
  f.store.setCursor(cfg.flow, 'completedCycles', (f.store.cursor<number>(cfg.flow, 'completedCycles') ?? 0) + 1);
  assert.deepEqual((await run(f, cfg, planOf([a, b]), w2)).adopted.map(r => r.issue), ['DEMO-82']);
});

test('Deferred by the release budget: stored as waiting in the adoption suspension, nothing written, a later run adopts them', async t => {
  const f = fixture(t), cfg = config();
  const mk = (n: number) => [card(n, 'Card text\n\n' + unitoCard(`DEMO-${n}`)), issue(n, doc(para('Issue text'), unitoIssue(`card${String(n).padStart(4, '0')}`)))] as [TrelloCard, JiraIssue];
  const pairs = Array.from({length: 42}, (_, n) => mk(101 + n)), late = pairs.slice(40).map(([c]) => c.shortLink);
  const w = world(pairs.map(([c]) => c), pairs.map(([, i]) => i));
  const dry = await run(f, cfg, planOf(pairs), w, {dryRun: true});
  assert.equal(dry.deferred.length, 2);
  assert.deepEqual([f.store.pairs(cfg.flow).length, w.writes.length], [0, 0], 'a dry run stores nothing');
  const first = await run(f, cfg, planOf(pairs), w);
  assert.deepEqual([first.adopted.length, first.deferred.length], [40, 2]);
  assert.match(first.deferred[0].reason, /release budget of 40 engine writes used/);
  for (const [c] of pairs.slice(40)) {
    const pair = f.store.pairs(cfg.flow).find(p => p.card_id === c.id)!;
    assert.equal(f.store.suspension(pair.id), adoptionSuspension, 'waiting: the engine skips it and the web UI counts it');
    assert.equal(f.store.baseline(pair.id, 'title'), undefined, 'no starting values yet');
    assert.equal(f.store.holdReason('trello', c.id, 'adoption'), undefined, 'not held');
  }
  assert.equal(w.writes.filter(write => late.some(short => write.endsWith(short) || write.endsWith(`DEMO-${Number(short.slice(4))}`))).length, 0, 'nothing written for them');
  assert.ok(formatApply(first, {rule: 'trelloLeads', archived: 'suspended', dryRun: false}).includes(`  deferred DEMO-141 / ${late[0]}: release budget of 40 engine writes used; run again after the engine's next cycle`));
  const again = await run(f, cfg, planOf(pairs), w);
  assert.deepEqual([again.adopted.length, again.deferred.map(d => d.reason)], [0, ['waiting until the engine has completed a cycle after the previous release', 'waiting until the engine has completed a cycle after the previous release']]);
  assert.equal(f.store.pairs(cfg.flow).length, 42, 'no second import');
  f.store.setCursor(cfg.flow, 'completedCycles', (f.store.cursor<number>(cfg.flow, 'completedCycles') ?? 0) + 1);
  const last = await run(f, cfg, planOf(pairs), w);
  assert.deepEqual(last.adopted.map(r => r.card), late);
  for (const [c] of pairs.slice(40)) assert.equal(f.store.suspension(f.store.pairs(cfg.flow).find(p => p.card_id === c.id)!.id), undefined);
});

test('Owner field: the dry run and the apply count the same owner write and seed the owner key', async t => {
  const f = fixture(t), [A, B] = ['a', 'b'].map(l => l.repeat(24)), field = 'f'.repeat(24);
  const users = [A, B].map((id, n) => ({trelloMemberId: id, jiraAccountId: `acc-${n}`, displayName: String(n), confirmed: true}));
  const cfg = config({users, owner: {trelloFieldId: field, options: [{optionId: '1'.repeat(24), trelloMemberId: A}, {optionId: '2'.repeat(24), trelloMemberId: B}]}});
  const c = card(161, 'Text\n\n' + unitoCard('DEMO-161'), {idMembers: [A, B], customFieldItems: [{idCustomField: field, idValue: '2'.repeat(24)}]});
  const i = issue(161, doc(para('Text'), unitoIssue('card0161')), {assignee: {accountId: 'acc-0', displayName: '0'}});
  const w = world([c], [i]);
  const dry = await run(f, cfg, planOf([[c, i]]), w, {dryRun: true}), applied = await run(f, cfg, planOf([[c, i]]), w);
  for (const result of [dry, applied]) {
    assert.deepEqual(result.fields.people, {equal: 0, toJira: 1, toTrello: 0, notWritten: 0});
    assert.equal(result.expectedEngineWrites, 1);
  }
  assert.deepEqual(f.store.baseline(f.store.pairs(cfg.flow)[0].id, 'people')?.value, {members: [A, B], assignee: 'acc-0', owner: null});
});

test('Deferred by --limit: not stored, so the next limited run keeps its meaning', async t => {
  const f = fixture(t), cfg = config();
  const mk = (n: number) => [card(n, 'Card text\n\n' + unitoCard(`DEMO-${n}`)), issue(n, doc(para('Issue text'), unitoIssue(`card${String(n).padStart(4, '0')}`)))] as [TrelloCard, JiraIssue];
  const pairs = [mk(151), mk(152), mk(153)];
  const result = await run(f, cfg, planOf(pairs), world(pairs.map(([c]) => c), pairs.map(([, i]) => i)), {limit: 1});
  assert.deepEqual([result.adopted.length, result.deferred.map(d => d.reason)], [1, ['--limit reached', '--limit reached']]);
  assert.equal(f.store.pairs(cfg.flow).length, 1);
});

test('Defaults: Trello leads and archived pairs suspended; the flow configuration and then the command line override them', () => {
  assert.deepEqual(adoptionOptions({}, {}), {rule: 'trelloLeads', archived: 'suspended'});
  assert.deepEqual(adoptionOptions({adoption: {rule: 'last-change-wins', archived: 'skip'}}, {}), {rule: 'lastChanged', archived: 'skip'});
  assert.deepEqual(adoptionOptions({adoption: {rule: 'last-change-wins'}}, {rule: 'trello-leads'}), {rule: 'trelloLeads', archived: 'suspended'});
  assert.throws(() => adoptionOptions({}, {rule: 'newest'}), /trello-leads or last-change-wins/);
});

test('A pair whose footers are not yet the engine footers is invisible to every engine handler; released, the attachment handler would write', async t => {
  let cardRecord!: TrelloCard, issueRecord!: JiraIssue;
  const fetchFn: Fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname, method = init?.method ?? 'GET';
    if (method === 'PUT' || method === 'POST') return path.startsWith('/1/') ? json(cardRecord) : new Response(null, {status: 204});
    if (/^\/1\/boards\/[^/]+\/cards$/.test(path)) return json([cardRecord]);
    if (/^\/1\/cards\/[a-f0-9]{24}$/.test(path)) return json(cardRecord);
    if (path === '/1/members/me') return json({id: 'f'.repeat(24), fullName: 'Unit'});
    if (path === '/rest/api/3/search/jql') return json({issues: [issueRecord], isLast: true});
    if (path === '/rest/api/3/myself') return json({accountId: 'unit', displayName: 'Unit'});
    if (/\/comment$/.test(path)) return json({comments: [], total: 0});
    if (/\/editmeta$/.test(path)) return json({fields: {}});
    if (path.includes('/createmeta/')) return json({fields: [], total: 0});
    if (path === `/rest/api/3/issue/${issueRecord.id}`) return json(issueRecord);
    if (path.startsWith('/rest/api/3/issue/')) return json({}, 404);
    return json([]);
  };
  const f = fixture(t, fetchFn);
  cardRecord = card(1, 'Body\n\n' + unitoCard('DEMO-1') + '\n', {id: 'a'.repeat(24), idBoard: f.config.trello.boardId, url: 'https://trello.com/c/card0001/1-title'});
  issueRecord = issue(1, doc(para('Body'), unitoIssue('card0001', ['Task owner: J. Doe'])), {priority: {id: '3', name: 'Medium'}});
  const { Engine } = await import('../engine.ts'), { TrelloClient } = await import('../clients/trello.ts'), { JiraClient } = await import('../clients/jira.ts');
  const runtime = {gate: f.gate, missing: {}, flushCounters: () => {}, jira: new JiraClient(f.config, f.jira, f.gate), trello: new TrelloClient(f.config, f.trello, f.gate)};
  const engine = new Engine(f.config, f.store, runtime as never);
  const pair = f.store.importPair(f.config.flow, cardRecord.id, issueRecord.id, 'DEMO-1', 'https://trello.com/c/card0001', adoptionSuspension);
  // Held after a refused footer write: the same state, also visible in the hold list.
  f.store.hold('trello', cardRecord.id, 'adoption', 'footer write stopped');
  await engine.cycle();
  await engine.cycle();
  assert.deepEqual(f.writes(), [], 'No handler (pairing, archive, title, description, status, people, labels, due, attachments, comments, custom fields) writes');
  assert.deepEqual(f.store.writesAfter(0), []);
  // The control: released with Unito footers, the attachment handler adds its footer.
  f.store.reactivate(pair.id, {});
  await engine.cycle();
  assert.ok(f.writes().some(w => w.method === 'PUT'), 'Released, the pair would get a footer below the Unito footer');
  assert.ok(f.store.writesAfter(0).some(w => w.field === 'footer'), 'It is the footer write of the attachment handler');
});

/** Real clients, gate, store and engine against mutable fake records (fake fetch only). */
function rig(t: test.TestContext) {
  const cards: TrelloCard[] = [], issues: JiraIssue[] = [];
  const fetchFn: Fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname, method = init?.method ?? 'GET';
    const cm = path.match(/^\/1\/cards\/([a-f0-9]{24})$/), im = path.match(/^\/rest\/api\/3\/issue\/([A-Za-z0-9-]+)$/);
    const c = cm && cards.find(x => x.id === cm[1]), i = im && issues.find(x => x.id === im[1] || x.key === im[1]);
    if (method !== 'GET') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (c) { Object.assign(c, body); c.dateLastActivity = new Date().toISOString(); return json(c); }
      if (i) { Object.assign(i.fields, body.fields ?? {}); i.fields.updated = new Date().toISOString(); return new Response(null, {status: 204}); }
      return new Response(null, {status: 204});
    }
    if (c) return json(c);
    if (i) return json(i);
    if (/^\/1\/boards\/[^/]+\/cards$/.test(path)) return json(cards);
    if (path === '/rest/api/3/search/jql') return json({issues, isLast: true});
    if (path === '/1/members/me') return json({id: 'f'.repeat(24), fullName: 'Unit'});
    if (path === '/rest/api/3/myself') return json({accountId: 'unit', displayName: 'Unit'});
    if (path.endsWith('/comment')) return json({comments: [], total: 0});
    if (path.includes('/createmeta/')) return json({fields: [], total: 0});
    if (path.endsWith('/editmeta')) return json({fields: {}});
    if (path.startsWith('/rest/api/3/issue/')) return json({}, 404);
    return json([]);
  };
  const f = fixture(t, fetchFn);
  Object.assign(f.config, {users: [], customFields: [], footerFields: []});
  const trello = new TrelloClient(f.config, f.trello, f.gate), jira = new JiraClient(f.config, f.jira, f.gate);
  const runtime = {gate: f.gate, missing: {}, flushCounters: () => {}, jira, trello};
  const read = world(cards, issues).read;
  const apply = (plan: AdoptionPlan) => applyAdoption(f.config, plan, {rule: 'trelloLeads', archived: 'suspended', dryRun: false, store: f.store, gate: f.gate, trello, jira, read});
  const add = (n: number, extra: Partial<TrelloCard> = {}, issueExtra: Partial<JiraIssue['fields']> = {}) => {
    const c = card(n, 'Body\n\n' + unitoCard(`DEMO-${n}`), {idBoard: f.config.trello.boardId, ...extra});
    const i = issue(n, doc(para('Body'), unitoIssue(c.shortLink)), issueExtra);
    cards.push(c); issues.push(i);
    return [c, i] as [TrelloCard, JiraIssue];
  };
  return {...f, cards, issues, runtime, apply, add, engineCycle: () => new Engine(f.config, f.store, runtime as never).cycle()};
}

test('Recheck 1: a reopened archived pair keeps a suspension throughout; an interruption after the swap, an engine cycle writes nothing, a rerun completes', async t => {
  for (const crash of ['before', 'after'] as const) {
    const r = rig(t), [c, i] = r.add(300, {closed: true}), plan = planOf([[c, i]]);
    assert.equal((await r.apply(plan)).suspended.length, 1);
    const pair = r.store.pairs(r.config.flow)[0];
    c.closed = false;
    const swap = r.store.replaceSuspension.bind(r.store);
    r.store.replaceSuspension = (...args) => {
      if (crash === 'before') throw new Error('process lost');
      const done = swap(...args); throw new Error(`process lost ${done}`);
    };
    await assert.rejects(r.apply(plan), /process lost/);
    assert.equal(r.store.suspension(pair.id), crash === 'before' ? archivedSuspension : adoptionSuspension, 'Never without a suspension');
    r.store.replaceSuspension = swap;
    await r.engineCycle();
    assert.deepEqual(r.writes(), [], 'The engine writes nothing to the interrupted pair');
    const rerun = await r.apply(plan);
    assert.deepEqual([rerun.adopted.length, rerun.alreadyAdopted.length, r.writes().length], [1, 0, 2]);
    assert.equal(r.store.suspension(pair.id), undefined);
    assert.equal(cardFooters(c.desc).length, 1);
  }
});

test('Recheck 2: release and its pacing marker commit together; an interruption leaves neither', async t => {
  const r = rig(t), [c, i] = r.add(310, {desc: 'Card text\n\n' + unitoCard('DEMO-310')}), plan = planOf([[c, i]]);
  const set = r.store.setCursor.bind(r.store);
  r.store.setCursor = (flow, name, value) => { if (name === 'adoptReleasedAtCycle') throw new Error('process lost before the marker'); return set(flow, name, value); };
  await assert.rejects(r.apply(plan), /process lost/);
  const pair = r.store.pairs(r.config.flow)[0];
  assert.deepEqual([r.store.suspension(pair.id), r.store.cursor(r.config.flow, 'adoptReleasedAtCycle'), r.store.baseline(pair.id, 'title')], [adoptionSuspension, undefined, undefined]);
  r.store.setCursor = set;
  assert.equal((await r.apply(plan)).adopted.length, 1);
  assert.deepEqual([r.store.suspension(pair.id), r.store.cursor(r.config.flow, 'adoptReleasedAtCycle')], [undefined, 0]);
  assert.ok(r.store.baseline(pair.id, 'title'));
});

test('Recheck 3: a pair with a Jira attachment (attachment row in the card footer) is adopted in one run; a Trello attachment still works', async t => {
  const r = rig(t);
  const [c1, i1] = r.add(320, {}, {attachment: [{id: '9001', filename: 'human.txt'}]});
  const [c2, i2] = r.add(321, {attachments: [{id: 'a1', name: 'card.txt', url: 'https://example.invalid/card.txt', isUpload: true}]});
  const result = await r.apply(planOf([[c1, i1], [c2, i2]]));
  assert.deepEqual([result.adopted.length, result.held, r.writes().length], [2, [], 4]);
  assert.match(c1.desc, /┆ \[human\.txt\]\(<https:\/\/example\.atlassian\.net\/rest\/api\/3\/attachment\/content\/9001>\)/);
  assert.ok(ownsCard(c1.desc, {id: i1.id, url: `${site}/browse/DEMO-320`}) && cardFooters(c1.desc)[0].last);
  assert.ok(JSON.stringify(i2.fields.description).includes('card.txt'));
  assert.equal((await r.apply(planOf([[c1, i1], [c2, i2]]))).alreadyAdopted.length, 2);
});

test('Recheck 4: a refused attachment URL holds only its candidate; earlier results are kept and a rerun behaves the same', async t => {
  const r = rig(t), [c1, i1] = r.add(330), [c2, i2] = r.add(331, {attachments: [{id: 'a2', name: 'file.txt', url: 'https://example.invalid/file?token=temporary', isUpload: true}]});
  const plan = planOf([[c1, i1], [c2, i2]]);
  for (const round of [1, 2]) {
    const result = await r.apply(plan);
    assert.deepEqual([result.adopted.length + result.alreadyAdopted.length, result.held.length], [1, 1], `round ${round}`);
    assert.match(result.held[0].reason, /unsafe or temporary URL/);
    assert.equal(r.store.pairs(r.config.flow).length, 1, 'The refused candidate is left untouched');
    assert.match(r.store.holdReason('trello', c2.id, 'adoption') ?? '', /unsafe or temporary URL/);
  }
  assert.equal(r.writes().length, 2, 'The unsafe URL is never sent');
});
