import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { JiraClient } from '../clients/jira.ts';
import { TrelloClient } from '../clients/trello.ts';
import { Engine, type CycleContext, type FieldHandler } from '../engine.ts';
import { appendAdf, appendMarkdown, parseAdf, parseMarkdown, type Adf } from '../footer.ts';
import { copyTitle, inheritedFooter, linkedReason, mismatchReason, multipleReason, readbackReason, releaseCopy, shapeReason, unknownReason, unresolvedReason, type CopyState } from '../copies.ts';
import { titleHandler } from '../fields/title.ts';
import { loadPair } from '../pair-records.ts';
import { pairingHandler } from '../pairing.ts';
import { StateLockError, Store, type Pair } from '../store.ts';
import { abandonIntent, linkIntent, listIntents } from '../intents.ts';
import { intakeWorstCase, intakeWrites, loadConfig, validateConfig } from '../config.ts';
import { fixture, json, demoConfig } from './fixture.ts';

// Counterexamples of the independent review (FT7 copies), ported: the real Http, clients and write gate over a fake
// provider in memory. Each test states the safe behaviour that replaces the demonstrated unsafe one.
const now = Date.now(), enabled = now - 7_200_000;
const idAt = (ms: number, n: number) => Math.floor(ms / 1000).toString(16) + n.toString(16).padStart(16, '0');
const p = (text: string) => ({type: 'paragraph', content: [{type: 'text', text}]});
const doc = (...content: unknown[]): Adf => ({type: 'doc', version: 1, content: content as Adf['content']});
type Card = {id: string; idBoard: string; idList: string; name: string; desc: string; closed: boolean; shortLink: string; url: string; dateLastActivity: string; createdAt: string; isTemplate?: boolean; labels?: unknown[]; source?: string; creator?: string};
type Issue = {id: string; key: string; fields: {project: {id: string}; security: null; summary: string; description: Adf | null; updated: string; created: string; labels: string[]; status: {id: string; name: string; statusCategory: {key: string}}; creator?: {accountId: string; displayName: string}}};
// The account of the configured credentials, and a person's account. The lab runs both on one account.
const engineJira = 'engine-account', engineTrello = 'eeeeeeeeeeeeeeeeeeeeeeee', personJira = 'person-account', personTrello = 'pppppppppppppppppppppppp';

function setup(t: TestContext) {
  const cards = new Map<string, Card>(), issues = new Map<string, Issue>();
  const hiddenIssues = new Set<string>(), hiddenCards = new Set<string>(), hiddenDiscoveryIssues = new Set<string>();
  const errors = new Map<string, number>();
  let next = 100, transform: ((value: unknown) => unknown) | undefined, loseCreate = false, loseCleanup = false;
  let beforeGet: ((url: URL) => void) | undefined;
  const f = fixture(t, async (input, init) => {
    const u = new URL(String(input)), route = u.pathname, method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method === 'GET') {
      beforeGet?.(u);
      const error = errors.get(route);
      if (error) return json({}, error, error === 429 ? {'retry-after': '0'} : undefined);
      if (route === '/rest/api/3/myself') return json({accountId: engineJira, displayName: 'Sync account'});
      if (route === '/1/members/me') return json({id: engineTrello, fullName: 'Sync account'});
      if (route.endsWith('/search/jql')) {
        const ids = (u.searchParams.get('jql') ?? '').match(/id in \(([^)]+)\)/)?.[1]?.split(',');
        return json({issues: [...issues.values()].filter(i => !hiddenIssues.has(i.id) && (ids || !hiddenDiscoveryIssues.has(i.id)) && (!ids || ids.includes(i.id))), isLast: true});
      }
      if (/\/boards\/[^/]+\/cards$/.test(route)) return json([...cards.values()].filter(c => !hiddenCards.has(c.id)));
      if (/\/lists\/[^/]+$/.test(route)) return json({idBoard: f.config.trello.boardId, closed: false});
      const actions = route.match(/\/cards\/([^/]+)\/actions$/);
      if (actions) {
        const c = cards.get(actions[1]);
        return json(c ? [{type: c.source ? 'copyCard' : 'createCard', idMemberCreator: c.creator ?? personTrello, date: c.createdAt, data: {board: {id: c.idBoard}, ...(c.source ? {cardSource: {id: c.source}} : {})}}] : [], c ? 200 : 404);
      }
      const cm = route.match(/\/cards\/([^/]+)$/);
      if (cm) return json(cards.get(cm[1]) ?? {}, cards.has(cm[1]) ? 200 : 404);
      const im = route.match(/\/issue\/([^/]+)$/);
      if (im) { const i = issues.get(im[1]) ?? [...issues.values()].find(i => i.key === im[1]); return json(i ?? {}, i ? 200 : 404); }
    }
    if (method === 'PUT' && /\/cards\/[^/]+$/.test(route)) {
      const c = cards.get(route.split('/').at(-1)!)!; Object.assign(c, body);
      if (body.desc !== undefined && transform) c.desc = transform(c.desc) as string;
      if (body.desc !== undefined && loseCleanup) { loseCleanup = false; throw new Error('lost cleanup response'); }
      return json(c);
    }
    if (method === 'PUT' && /\/issue\/[^/]+$/.test(route)) {
      const i = issues.get(route.split('/').at(-1)!)!; Object.assign(i.fields, body.fields);
      if (body.fields.description && transform) i.fields.description = transform(i.fields.description) as Adf;
      return new Response(null, {status: 204});
    }
    if (method === 'POST' && route === '/rest/api/3/issue') {
      const i = issue(next++, body.fields.summary, body.fields.description, now, engineJira); issues.set(i.id, i);
      if (loseCreate) { loseCreate = false; throw new Error('lost create response'); }
      return json({id: i.id, key: i.key}, 201);
    }
    if (method === 'POST' && route === '/1/cards') { const c = {...card(next++, body.name, body.desc ?? ''), creator: engineTrello}; c.idList = body.idList; cards.set(c.id, c); return json(c, 201); }
    throw new Error('Unexpected fake route ' + method + ' ' + route);
  });
  f.store.enable(f.config.flow, new Date(enabled).toISOString());
  f.store.advanceJiraIssueNumber(f.config.flow, 999_999);
  f.store.setCursor(f.config.flow, 'jiraKeySweepAt', new Date().toISOString());
  const runtime = {gate: f.gate, jira: new JiraClient(f.config, f.jira, f.gate), trello: new TrelloClient(f.config, f.trello, f.gate), missing: {}, flushCounters: () => {}};
  function card(n: number, name = 'own title', desc = '', time = now): Card {
    return {id: idAt(time, n), idBoard: f.config.trello.boardId, idList: f.config.trello.defaultListId, name, desc, closed: false, shortLink: 'card' + n, url: 'https://trello.com/c/card' + n, dateLastActivity: new Date(time).toISOString(), createdAt: new Date(time).toISOString()};
  }
  function issue(n: number, summary = 'own summary', description: Adf | null = null, time = now, creator = personJira): Issue {
    return {id: String(1000 + n), key: 'DEMO-' + n, fields: {project: {id: f.config.jira.projectId}, security: null, summary, description, updated: new Date(time).toISOString(), created: new Date(time).toISOString(), labels: [], status: {id: '10100', name: 'Backlog', statusCategory: {key: 'new'}}, creator: {accountId: creator, displayName: creator}}};
  }
  const seed = <T extends Card | Issue>(record: T): T => { if ('fields' in record) issues.set(record.id, record as Issue); else cards.set(record.id, record as Card); return record; };
  const cl = (c: Card) => ({provider: 'trello' as const, id: c.id, url: c.url});
  const jl = (i: Issue) => ({provider: 'jira' as const, id: i.id, url: runtime.jira.url(i.key)});
  function original() {
    const c = seed(card(1, 'DEMO-7 ⁃ original', '', now - 3_600_000)), i = seed(issue(7, 'original', null, now - 3_600_000));
    c.desc = appendMarkdown('Human body', jl(i)); i.fields.description = appendAdf(doc(p('Human body')), cl(c));
    const pair = f.store.addPair(f.config.flow, c.id, i.id); f.store.setPairDetails(pair.id, i.key, c.url);
    return {c, i, pair};
  }
  /** A Trello copy of a card: same name and description, and Trello's copyCard action naming the source. */
  const copyOf = (source: Card, n: number) => seed({...card(n, source.name, source.desc), source: source.id});
  const context = (): CycleContext => ({config: f.config, store: f.store, runtime: runtime as never, pairs: f.store.pairs(f.config.flow), cards: [...cards.values()].map(x => structuredClone(x)) as never, issues: [...issues.values()].map(x => structuredClone(x)) as never, cardMap: new Map(), issueMap: new Map()});
  async function cycle(handlers: FieldHandler[] = [pairingHandler]) { const e = new Engine(f.config, f.store, runtime as never, {sync: false}); for (const h of handlers) e.register(h); await e.cycle(); }
  const writes = () => f.writes();
  const holdOf = (id: string) => (f.store.heldFields() as {record_id?: string; field: string; reason: string}[]).find(row => row.record_id === id);
  return {f, cards, issues, hiddenIssues, hiddenCards, hiddenDiscoveryIssues, errors, runtime, card, issue, seed, cl, jl, original, copyOf, context, cycle, writes, holdOf,
    transform: (fn: (value: unknown) => unknown) => { transform = fn; }, loseCreate: () => { loseCreate = true; }, loseCleanup: () => { loseCleanup = true; }, beforeGet: (fn: (url: URL) => void) => { beforeGet = fn; }};
}

test('Proof: exactly one engine footer of the exact engine shape naming a stored pair under its stored link', () => {
  const pair: Pair = {id: 4, flow: 'demo-flow', card_id: idAt(enabled, 1), issue_id: '1007', created_at: enabled};
  const url = (key: string) => `https://example.atlassian.net/browse/${key}`;
  const state = (extra: Partial<CopyState> = {}): CopyState => ({pairs: [pair], details: () => ({issue_key: 'DEMO-7', card_url: 'https://trello.com/c/short1'}), issueUrl: url, intents: [], ...extra});
  const onCard = appendMarkdown('Human', {provider: 'jira', id: '1007', url: url('DEMO-7')});
  const onIssue = appendAdf(doc(p('Human')), {provider: 'trello', id: pair.card_id, url: 'https://trello.com/c/short1/1-slug'});
  assert.deepEqual(inheritedFooter('trello', 'x', onCard, state()), {kind: 'copy', pair, issueKey: 'DEMO-7', description: 'Human'});
  assert.deepEqual(inheritedFooter('jira', '1050', onIssue, state()), {kind: 'copy', pair, issueKey: 'DEMO-7', description: doc(p('Human'))});
  const reason = (provider: 'jira' | 'trello', description: string | Adf, s = state()) => (inheritedFooter(provider, 'x', description, s) as {reason?: string}).reason;
  // Seen live: a human body ending in a newline gets three newlines above the engine divider.
  const newline = appendMarkdown('## Human\n\nText.\n', {provider: 'jira', id: '1007', url: url('DEMO-7')});
  assert.match(newline, /Text\.\n\n\n---/);
  assert.deepEqual(inheritedFooter('trello', 'x', newline, state()), {kind: 'copy', pair, issueKey: 'DEMO-7', description: '## Human\n\nText.'});
  assert.equal(reason('trello', 'Human\n---\n\n' + onCard.slice(onCard.indexOf('┆'))), shapeReason);
  assert.equal(reason('trello', onCard, state({pairs: []})), unknownReason);
  assert.equal(reason('trello', onCard, state({details: () => undefined})), unknownReason);
  assert.equal(reason('trello', appendMarkdown('x', {provider: 'jira', id: '1007', url: url('DEMO-8')})), mismatchReason);
  assert.equal(reason('jira', appendAdf(null, {provider: 'trello', id: pair.card_id, url: 'https://trello.com/c/other9'})), mismatchReason);
  assert.equal((inheritedFooter('trello', pair.card_id, onCard, state()) as {reason: string}).reason, mismatchReason);
  assert.equal(reason('trello', '┆Card is synchronized with this [Jira Task](https://example.atlassian.net/browse/DEMO-7)\n'), linkedReason);
  // F4: a second engine footer or marker anywhere is held before any write.
  assert.equal(reason('trello', onCard + '\n' + onCard), multipleReason);
  assert.equal(reason('trello', 'Example: https://trello.com/c/x#jt-sync-v1:trello:abc\n\n' + onCard), multipleReason);
  assert.equal(reason('jira', doc(p('Human'), ...appendAdf(null, {provider: 'trello', id: pair.card_id, url: 'https://trello.com/c/short1'}).content, ...onIssue.content.slice(1))), multipleReason);
  // F5: anything a person added to the footer block is not the engine's shape.
  const tooltip = structuredClone(onIssue);
  (tooltip.content.at(-1)!.content!.at(-1)!.marks!.find(mark => mark.type === 'link')!.attrs as Record<string, unknown>).title = 'Human explanation';
  assert.equal(reason('jira', tooltip), shapeReason);
  const noRule = {...onIssue, content: onIssue.content.filter(node => node.type !== 'rule')};
  assert.equal(reason('jira', noRule), shapeReason);
  const extraText = structuredClone(onIssue);
  extraText.content.at(-1)!.content!.push({type: 'text', text: ' and a note'});
  assert.notEqual(inheritedFooter('jira', 'x', extraText, state()).kind, 'copy');
  // Jira's own localId attributes are not content.
  const local = structuredClone(onIssue);
  (local.content.at(-1) as {attrs?: unknown}).attrs = {localId: 'abc'};
  assert.equal(inheritedFooter('jira', 'x', local, state()).kind, 'copy');
  // F1: an unresolved create intent of the original pair's records.
  const intent = {id: 'i', flow: 'demo-flow', origin_provider: 'trello' as const, origin_id: pair.card_id, destination: 'jira' as const, status: 'unknown', created_at: enabled, pair_id: null};
  assert.equal(reason('trello', onCard, state({intents: [intent]})), unresolvedReason);
});

test('F3: the title prefix goes only when Trello records the card as a copy of the pair\'s own card', () => {
  const pair: Pair = {id: 4, flow: 'demo-flow', card_id: 'original', issue_id: '1007', created_at: enabled};
  const made = (type: string, sourceId: string | null) => ({date: '', boardId: '', type, sourceId});
  assert.equal(copyTitle('DEMO-7 ⁃ Human', 'DEMO-7', pair, made('copyCard', 'original'), ' ⁃ '), 'Human');
  assert.equal(copyTitle('DEMO-7 ⁃ Human', 'DEMO-7', pair, made('copyCard', 'template'), ' ⁃ '), undefined);
  assert.equal(copyTitle('DEMO-7 ⁃ Human', 'DEMO-7', pair, made('createCard', null), ' ⁃ '), undefined);
  assert.equal(copyTitle('DEMO-7 ⁃ Human', 'DEMO-7', pair, undefined, ' ⁃ '), undefined);
  assert.equal(copyTitle('DEMO-9 ⁃ Human', 'DEMO-7', pair, made('copyCard', 'original'), ' ⁃ '), undefined);
});

test('A real copy (copyCard of the original) loses prefix and footer and gets its own issue; the original is not written', async t => {
  const s = setup(t), o = s.original(), copy = s.copyOf(o.c, 2);
  await s.cycle();
  assert.equal(copy.name, 'original');
  assert.equal(copy.desc, 'Human body');
  const pair = s.f.store.pairs(s.f.config.flow).find(pair => pair.card_id === copy.id)!;
  assert.notEqual(pair.issue_id, o.i.id);
  assert.ok(s.writes().every(w => !w.path.endsWith('/' + o.c.id) && !w.path.endsWith('/' + o.i.id)));
  assert.equal(s.issues.get(pair.issue_id)!.fields.summary, 'original');
});

// Trello's editor gives the footer link a zero-width title when a person saves the description.
// A template saved that way must still hand clean copies on.
test('A real copy of a card whose footer got the title of Trello\'s editor is cleaned and gets its own issue', async t => {
  const s = setup(t), o = s.original();
  o.c.desc = o.c.desc.replace(/\)(\s*)$/, ' "\u200c")$1');
  assert.match(o.c.desc, /"\u200c"\)\s*$/, 'the title is in the fixture');
  const copy = s.copyOf(o.c, 2);
  await s.cycle();
  assert.equal(copy.name, 'original');
  assert.equal(copy.desc, 'Human body');
  const pair = s.f.store.pairs(s.f.config.flow).find(pair => pair.card_id === copy.id)!;
  assert.notEqual(pair.issue_id, o.i.id);
  assert.ok(s.writes().every(w => !w.path.endsWith('/' + o.c.id) && !w.path.endsWith('/' + o.i.id)), 'the original is not written');
  assert.equal(s.holdOf?.(copy.id), undefined);
});

test('F4: two owned card footers are held untouched, no title or description write', async t => {
  const s = setup(t), o = s.original();
  const line = appendMarkdown('', s.jl(o.i));
  const c = s.seed({...s.card(2, o.c.name, 'Human body\n\n' + line + '\n' + line), source: o.c.id});
  const before = structuredClone(c);
  await s.cycle(); await s.cycle();
  assert.deepEqual(s.writes(), []);
  assert.deepEqual(c, before);
  assert.equal(s.holdOf(c.id)!.reason, multipleReason);
});

test('F4: two owned Jira footers are held untouched', async t => {
  const s = setup(t), o = s.original();
  const foot = appendAdf(null, s.cl(o.c)).content;
  const i = s.seed(s.issue(8, 'CLONE', doc(p('Human'), ...foot, ...structuredClone(foot))));
  await s.cycle(); await s.cycle();
  assert.deepEqual(s.writes(), []);
  assert.equal(s.holdOf(i.id)!.reason, multipleReason);
});

test('Control: a human trailing divider above the engine divider survives on both sides', async t => {
  const s = setup(t), o = s.original();
  const c = s.seed(s.card(2, 'own title', appendMarkdown('Human\n\n---', s.jl(o.i))));
  const i = s.seed(s.issue(8, 'CLONE', appendAdf(doc(p('Human'), {type: 'rule'}), s.cl(o.c))));
  assert.ok(await releaseCopy(s.context(), 'trello', structuredClone(c) as never));
  assert.ok(await releaseCopy(s.context(), 'jira', structuredClone(i) as never));
  assert.equal(c.desc, 'Human\n\n---'); assert.deepEqual(i.fields.description, doc(p('Human'), {type: 'rule'}));
});

test('F3: a pasted footer under a person\'s own prefix keeps the title; only the footer goes', async t => {
  const s = setup(t), o = s.original();
  const c = s.seed(s.card(2, 'DEMO-7 ⁃ investigate this related issue', appendMarkdown('My own task', s.jl(o.i))));
  await s.cycle();
  assert.equal(c.name, 'DEMO-7 ⁃ investigate this related issue');
  assert.equal(c.desc, 'My own task');
  assert.ok(!s.writes().some(w => (w.body as {name?: string} | undefined)?.name !== undefined));
  const pair = s.f.store.pairs(s.f.config.flow).find(pair => pair.card_id === c.id)!;
  assert.equal(s.issues.get(pair.issue_id)!.fields.summary, 'DEMO-7 ⁃ investigate this related issue');
});

test('Control: unknown body ADF subtrees and document attributes survive the cleanup exactly', async t => {
  const s = setup(t), o = s.original();
  const body = {...doc({type: 'extension', attrs: {extensionKey: 'human-widget', data: {kept: true}}}), attrs: {custom: 'kept'}} as Adf;
  const i = s.seed(s.issue(8, 'CLONE', appendAdf(body, s.cl(o.c))));
  await releaseCopy(s.context(), 'jira', structuredClone(i) as never);
  assert.deepEqual(i.fields.description, body);
});

test('A stale description is refused by the gate; without copy provenance no title write precedes it', async t => {
  const s = setup(t), o = s.original(), c = s.seed(s.card(2, o.c.name, o.c.desc));
  s.beforeGet(u => { if (u.pathname.endsWith(c.id) && u.searchParams.get('fields') === 'idBoard,closed,desc') c.desc += '\nHuman edit'; });
  await s.cycle();
  assert.deepEqual(s.writes(), []);
  assert.match(c.desc, /Human edit/);
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 1);
});

test('R1: a read-back that differs from the planned body is held and nothing is created, also in later cycles', async t => {
  const s = setup(t), o = s.original(), c = s.seed(s.card(2, 'own title', o.c.desc));
  s.transform(() => 'Provider changed the human body');
  await s.cycle(); await s.cycle();
  assert.equal(s.holdOf(c.id)!.reason, readbackReason);
  assert.equal(s.writes().length, 1);
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 1);
});

test('F1: a clone by a person is never adopted for an unknown create; the genuine issue, once visible, is adopted by its creator', async t => {
  const s = setup(t), c = s.seed(s.card(1, 'original source'));
  const origin = s.cl(c), intent = s.f.store.prepareIntent(s.f.config.flow, 'trello', c.id, 'jira', {title: c.name, origin});
  s.f.store.setIntentStatus(intent.id, 'unknown');
  const genuine = s.seed(s.issue(7, 'original source', appendAdf(doc(p('Human')), origin), now, engineJira));
  const clone = s.seed(s.issue(8, 'CLONE - original source', structuredClone(genuine.fields.description), now, personJira));
  s.hiddenIssues.add(genuine.id);
  await s.cycle([pairingHandler, titleHandler]);
  assert.deepEqual(s.f.store.pairs(s.f.config.flow), []);
  assert.deepEqual(s.writes(), []);
  assert.match(s.holdOf(c.id)!.reason, /not created by the engine account/);
  // The hold is evaluated again each cycle and clears when the evidence appears.
  s.hiddenIssues.delete(genuine.id);
  await s.cycle([pairingHandler, titleHandler]);
  assert.equal(s.f.store.pairs(s.f.config.flow).find(pair => pair.card_id === c.id)?.issue_id, genuine.id);
  assert.equal(s.holdOf(c.id), undefined);
  assert.ok(s.writes().every(w => !w.path.endsWith('/' + genuine.id)));
  assert.equal(parseMarkdown(c.desc)[0].id, genuine.id, 'the origin card names the genuine issue, never the clone');
  await s.cycle([pairingHandler, titleHandler]);
  assert.notEqual(s.f.store.pairs(s.f.config.flow).find(pair => pair.issue_id === clone.id)?.card_id, c.id, 'the clone gets its own card');
});

test('F1: engine and person on one account (as on the lab): two candidates are held, nothing is written', async t => {
  const s = setup(t), c = s.seed(s.card(1, 'original source'));
  const origin = s.cl(c), intent = s.f.store.prepareIntent(s.f.config.flow, 'trello', c.id, 'jira', {title: c.name, origin});
  s.f.store.setIntentStatus(intent.id, 'unknown');
  const genuine = s.seed(s.issue(7, 'original source', appendAdf(doc(p('Human')), origin), now, engineJira));
  s.seed(s.issue(8, 'CLONE - original source', structuredClone(genuine.fields.description), now, engineJira));
  await s.cycle([pairingHandler, titleHandler]); await s.cycle([pairingHandler, titleHandler]);
  assert.deepEqual(s.writes(), []);
  assert.deepEqual(s.f.store.pairs(s.f.config.flow), []);
  assert.match(s.holdOf(c.id)!.reason, /Multiple counterparts name this origin and were created by the engine account/);
});

test('F1: a lost create answer is recovered by its creator and time; a clone by a person does not compete; never sent again', async t => {
  const s = setup(t), c = s.seed(s.card(1, 'origin'));
  s.loseCreate();
  await s.cycle();
  const intent = s.f.store.intentFor(s.f.config.flow, 'trello', c.id)!;
  assert.equal(intent.status, 'unknown');
  const created = [...s.issues.values()].find(i => parseAdf(i.fields.description).some(link => link.id === c.id))!;
  const clone = s.seed(s.issue(9, 'CLONE - origin', structuredClone(created.fields.description), now, personJira));
  await s.cycle();
  assert.equal(s.f.store.pairs(s.f.config.flow).find(pair => pair.card_id === c.id)?.issue_id, created.id);
  assert.equal(s.writes().filter(w => w.path === '/rest/api/3/issue' && w.method === 'POST').length, 1, 'never sent again');
  await s.cycle();
  assert.notEqual(s.f.store.pairs(s.f.config.flow).find(pair => pair.issue_id === clone.id)?.card_id, c.id);
});

test('F1: an issue origin with a lost card create: the card the engine created (createCard) is adopted, a person\'s copy is not', async t => {
  const s = setup(t), i = s.seed(s.issue(5, 'issue origin', doc(p('Human'))));
  const origin = s.jl(i), intent = s.f.store.prepareIntent(s.f.config.flow, 'jira', i.id, 'trello', {title: i.fields.summary, origin});
  s.f.store.setIntentStatus(intent.id, 'unknown');
  const own = s.seed({...s.card(30, 'DEMO-5 ⁃ issue origin', appendMarkdown('Human', origin)), creator: engineTrello});
  const copy = s.seed({...s.card(31, own.name, own.desc), source: own.id, creator: engineTrello});
  await s.cycle();
  assert.equal(s.f.store.pairs(s.f.config.flow).find(pair => pair.issue_id === i.id)?.card_id, own.id);
  assert.ok(s.writes().every(w => !w.path.endsWith('/' + own.id) && !w.path.endsWith('/' + i.id)));
  // The person's copy is then a proven copy of the recovered pair and gets its own issue.
  assert.notEqual(s.f.store.pairs(s.f.config.flow).find(pair => pair.card_id === copy.id)?.issue_id, i.id);
});

test('F1: the destination id stored from the create answer recovers the counterpart', async t => {
  const s = setup(t), c = s.seed(s.card(1, 'origin'));
  const origin = s.cl(c), intent = s.f.store.prepareIntent(s.f.config.flow, 'trello', c.id, 'jira', {title: c.name, origin});
  s.f.store.setIntentStatus(intent.id, 'unknown');
  const created = s.seed(s.issue(7, 'origin', appendAdf(doc(p('Human')), origin), now, personJira));
  s.f.store.setCursor(s.f.config.flow, `intentDestination:${intent.id}`, created.id);
  await s.cycle();
  assert.equal(s.f.store.pairs(s.f.config.flow)[0]?.issue_id, created.id);
});

test('F1: lost pair rows are restored from the origin\'s reciprocal footer even when the genuine issue is missing from search', async t => {
  const s = setup(t), c = s.seed(s.card(1, 'original source'));
  const genuine = s.seed(s.issue(7, 'original source', appendAdf(doc(p('Human')), s.cl(c))));
  const clone = s.seed(s.issue(8, 'CLONE - original source', structuredClone(genuine.fields.description)));
  c.desc = appendMarkdown('Human', s.jl(genuine));
  const intent = s.f.store.prepareIntent(s.f.config.flow, 'trello', c.id, 'jira', {title: c.name, origin: s.cl(c)});
  s.f.store.setIntentStatus(intent.id, 'unknown');
  s.hiddenIssues.add(genuine.id);
  await s.cycle([pairingHandler, titleHandler]);
  assert.equal(s.f.store.pairs(s.f.config.flow)[0].issue_id, genuine.id);
  assert.ok(s.writes().every(w => !w.path.endsWith('/' + genuine.id)));
  assert.equal(parseMarkdown(c.desc)[0].id, genuine.id);
  s.hiddenIssues.delete(genuine.id);
  await s.cycle([pairingHandler, titleHandler]);
  // The clone is now a proven copy of the restored pair: it gets its own card.
  const clonePair = s.f.store.pairs(s.f.config.flow).find(pair => pair.issue_id === clone.id)!;
  assert.notEqual(clonePair.card_id, c.id);
  assert.deepEqual(genuine.fields.description, appendAdf(doc(p('Human')), s.cl(c)));
});

test('F1: a contradictory origin footer is never overridden, and a paired record is never a recovery match', async t => {
  const s = setup(t), o = s.original(), c = s.seed(s.card(1 + 20, 'source'));
  // The origin names the issue of another stored pair.
  c.desc = appendMarkdown('Human', s.jl(o.i));
  const intent = s.f.store.prepareIntent(s.f.config.flow, 'trello', c.id, 'jira', {title: c.name, origin: s.cl(c)});
  s.f.store.setIntentStatus(intent.id, 'unknown');
  await s.cycle(); await s.cycle();
  assert.deepEqual(s.writes(), []);
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 1);
  assert.match(s.holdOf(c.id)!.reason, /already part of a stored pair/);
  // An origin footer whose counterpart names another origin.
  const other = s.seed(s.issue(30, 'stranger', appendAdf(doc(p('x')), s.cl(o.c))));
  c.desc = appendMarkdown('Human', s.jl(other));
  await s.cycle();
  assert.deepEqual(s.writes(), []);
  assert.match(s.holdOf(c.id)!.reason, /names another record/);
});

test('Control: archived, unreadable or suspended originals never receive cleanup writes', async t => {
  for (const variant of ['archived', 'unreadable', 'suspended']) {
    await t.test(variant, async t => {
      const s = setup(t), o = s.original(); s.copyOf(o.c, 2);
      if (variant === 'archived') o.c.closed = true;
      if (variant === 'unreadable') { s.hiddenCards.add(o.c.id); s.errors.set('/1/cards/' + o.c.id, 404); }
      if (variant === 'suspended') s.f.store.suspend(o.pair.id, 'Adoption in progress');
      await s.cycle();
      assert.equal(s.f.store.pairs(s.f.config.flow).length, 2);
      assert.ok(s.writes().every(w => !w.path.endsWith('/' + o.c.id) && !w.path.endsWith('/' + o.i.id)));
      assert.deepEqual(s.f.store.pair(o.pair.id), o.pair);
    });
  }
});

test('Control: a lost cleanup answer resumes once the record equals the plan; one create, no second cleanup', async t => {
  const s = setup(t), o = s.original(), c = s.copyOf(o.c, 2); s.loseCleanup();
  await s.cycle();
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 1);
  assert.equal(c.desc, 'Human body');
  await s.cycle(); await s.cycle();
  assert.equal(s.writes().filter(w => w.path === '/rest/api/3/issue' && w.method === 'POST').length, 1);
  assert.equal(s.writes().filter(w => w.method === 'PUT').length, 2);
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 2);
});

test('Control: copies older than the enable time get no cleanup or create', async t => {
  const s = setup(t), o = s.original(); s.seed(s.card(2, o.c.name, o.c.desc, enabled - 10_000));
  s.seed(s.issue(8, 'CLONE', structuredClone(o.i.fields.description), enabled - 10_000));
  await s.cycle();
  assert.deepEqual(s.writes(), []);
});

test('F6: a paired issue moved to another project and still returned by the paired search holds only its pair', async t => {
  const s = setup(t), o = s.original(); o.i.fields.project.id = 'outside'; s.hiddenDiscoveryIssues.add(o.i.id);
  let loaded: unknown = 'not run';
  await s.cycle([{field: 'probe', run: async c => { loaded = await loadPair(c, o.pair); }}]);
  assert.equal(loaded, undefined);
  assert.equal(s.f.store.cursor<{status: string}>(s.f.config.flow, 'lastCycle')!.status, 'complete');
  assert.match(s.holdOf(o.i.id)!.reason, /Pair moved outside the configured board or project/);
  assert.deepEqual(s.writes(), []);
});

test('F6: an unrequested or unpaired record outside the lab still stops the cycle', async t => {
  const s = setup(t); s.original();
  const stranger = s.seed(s.issue(40, 'foreign')); stranger.fields.project.id = 'outside';
  await assert.rejects(s.cycle([{field: 'probe', run: async () => {}}]), /Cycle read escaped/);
  const t2 = setup(t); t2.original();
  const card = t2.seed(t2.card(41, 'foreign card')); card.idBoard = 'another-board';
  await assert.rejects(t2.cycle([{field: 'probe', run: async () => {}}]), /Cycle read escaped/);
});

test('F6: a paired card returned by the board read from another board holds its pair, the cycle completes', async t => {
  const s = setup(t), o = s.original(); o.c.idBoard = 'another-board';
  await s.cycle([pairingHandler, {field: 'probe', run: async c => { await loadPair(c, o.pair); }}]);
  assert.equal(s.f.store.cursor<{status: string}>(s.f.config.flow, 'lastCycle')!.status, 'complete');
  assert.match(s.holdOf(o.i.id)!.reason, /Pair moved outside the configured board or project/);
  assert.deepEqual(s.writes(), []);
});

test('F2: sixty template copies and a pending human edit: no pause, the edit syncs first, all copies paired in bounded cycles', async t => {
  const s = setup(t), o = s.original();
  s.f.store.setBaseline(o.pair.id, 'title', 'original');
  o.i.fields.summary = 'Human title pending'; o.i.fields.updated = new Date(now).toISOString();
  const copies = Array.from({length: 60}, (_, n) => s.copyOf(o.c, n + 2));
  await s.cycle([pairingHandler, titleHandler]);
  assert.equal(o.c.name, 'DEMO-7 ⁃ Human title pending', 'the existing pair syncs in the first cycle');
  const view = () => s.f.store.cursor<{waiting: unknown[]; held: unknown[]}>(s.f.config.flow, 'intakeView')!;
  assert.equal(view().waiting.length, 57);
  let cycles = 1;
  while (s.f.store.pairs(s.f.config.flow).length < 61 && cycles < 25) { await s.cycle([pairingHandler, titleHandler]); cycles++; }
  assert.equal(s.f.store.pauseReason(s.f.config.flow), undefined);
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 61);
  assert.ok(cycles <= 20, `${cycles} cycles`);
  await s.cycle([pairingHandler, titleHandler]);
  assert.equal(view().waiting.length, 0);
  assert.ok(copies.every(copy => /^DEMO-\d+ ⁃ original$/.test(copy.name) && copy.name !== o.c.name));
  assert.ok((s.f.store.heldFields() as unknown[]).length === 0);
});

test('Template cards are never paired and get no hold; a card made from one is an ordinary new card', async t => {
  const s = setup(t);
  const template = s.seed({...s.card(2, 'Template'), isTemplate: true});
  await s.cycle(); await s.cycle();
  assert.deepEqual(s.f.store.pairs(s.f.config.flow), []);
  assert.equal(s.holdOf(template.id), undefined);
  assert.deepEqual(s.writes(), []);
  const made = s.seed({...s.card(3, 'Template'), source: template.id});
  await s.cycle();
  assert.deepEqual(s.f.store.pairs(s.f.config.flow).map(pair => pair.card_id), [made.id]);
});

test('A paired template card (taken over with its issue): a card made from it, edited by a customer, becomes its own pair', async t => {
  // Template cards that are themselves synced pairs carry a key prefix and the engine footer.
  const s = setup(t), flow = s.f.config.flow;
  const template = s.seed({...s.card(1, 'DEMO-7 ⁃ Domain entry: ##########', '', now - 3_600_000), isTemplate: true});
  const issue = s.seed(s.issue(7, 'Domain entry: ##########', null, now - 3_600_000));
  template.desc = appendMarkdown('Please enter domain and target', s.jl(issue)); issue.fields.description = appendAdf(doc(p('Please enter domain and target')), s.cl(template));
  // As adopt-apply stores and releases a pair it takes over.
  const adopted = s.f.store.importPair(flow, template.id, issue.id, issue.key, template.url, 'Adoption in progress: test');
  s.f.store.releaseAdoption(flow, adopted.id, template.id, {});
  assert.equal(s.f.store.pairEstablished(adopted.id), 'adopted');
  // The customer replaced the placeholder in the title and the text above the footer before the engine looked.
  const made = s.seed({...s.card(2, 'DEMO-7 ⁃ Domain entry: example.org', appendMarkdown('Domain: example.org\nTarget: 192.0.2.10', s.jl(issue))), source: template.id});
  // A second customer deleted prefix and footer altogether.
  const plain = s.seed({...s.card(3, 'Domain entry: example.net', 'Domain: example.net'), source: template.id});
  await s.cycle(); await s.cycle();
  assert.equal(made.name, 'Domain entry: example.org'); assert.equal(made.desc, 'Domain: example.org\nTarget: 192.0.2.10');
  for (const [card, title] of [[made, 'Domain entry: example.org'], [plain, 'Domain entry: example.net']] as const) {
    const pair = s.f.store.pairs(flow).find(pair => pair.card_id === card.id)!;
    assert.ok(pair, `${title} is paired`); assert.notEqual(pair.issue_id, issue.id);
    assert.equal(s.issues.get(pair.issue_id)!.fields.summary, title);
  }
  assert.ok(s.writes().every(w => !w.path.endsWith('/' + template.id) && !w.path.endsWith('/' + issue.id)), 'template pair untouched');
  assert.equal(s.holdOf(made.id), undefined); assert.equal(s.holdOf(plain.id), undefined);
});

test('A card made from a paired template whose inherited footer the customer buried under new text is held, not paired, not written', async t => {
  const s = setup(t), flow = s.f.config.flow;
  const template = s.seed({...s.card(1, 'DEMO-7 ⁃ Template', '', now - 3_600_000), isTemplate: true}), issue = s.seed(s.issue(7, 'Template', null, now - 3_600_000));
  template.desc = appendMarkdown('Template text', s.jl(issue)); issue.fields.description = appendAdf(doc(p('Template text')), s.cl(template));
  const adopted = s.f.store.importPair(flow, template.id, issue.id, issue.key, template.url, 'Adoption in progress: test');
  s.f.store.releaseAdoption(flow, adopted.id, template.id, {});
  const made = s.seed({...s.card(2, 'DEMO-7 ⁃ Template', template.desc + '\n\nCustomer addition'), source: template.id});
  const before = {name: made.name, desc: made.desc};
  await s.cycle(); await s.cycle();
  assert.deepEqual({name: made.name, desc: made.desc}, before);
  assert.equal(s.f.store.pairs(flow).some(pair => pair.card_id === made.id), false);
  assert.match(s.holdOf(made.id)!.reason, /not treated as a copy|carries a link/);
  assert.deepEqual(s.writes(), []);
});

test('A copy of a card that still carries a Unito footer the engine parser does not read (link title, leading space) is held: nothing created, nothing written', async t => {
  // As on a board taken over from Unito: the card is not adopted (or waits for its release), so no stored pair explains the footer.
  const line = (lead: string, title: string, site = 'https://example.atlassian.net') => `Human body\n\n${lead}┆Card is synchronized with this [Jira Task](${site}/browse/DEMO-7${title})`;
  for (const [name, desc] of [['invisible link title', line('', ' "\u200c"')], ['empty link title', line('', ' ""') + '\n'], ['leading space', line(' ', '') + '\n'], ['both, under a divider', 'Human body\n\n---\n\n' + line(' ', ' "\u200c"').split('\n\n')[1]], ['foreign Jira site', line(' ', '', 'https://your-org.atlassian.net') + '\n']]) {
    await t.test(name, async t => {
      const s = setup(t), flow = s.f.config.flow;
      assert.equal(parseMarkdown(desc).length, 0, 'The engine parser does not read this footer');
      const left = s.seed(s.card(1, 'DEMO-7 ⁃ original', desc, now - 10_800_000));
      const made = s.copyOf(left, 2), fresh = s.seed(s.card(3, 'DEMO-7 ⁃ typed by hand', desc));
      await s.cycle([pairingHandler, titleHandler]); await s.cycle([pairingHandler, titleHandler]);
      for (const c of [made, fresh]) {
        assert.deepEqual([c.name, c.desc], [c === made ? 'DEMO-7 ⁃ original' : 'DEMO-7 ⁃ typed by hand', desc]);
        assert.deepEqual([s.holdOf(c.id)?.field, s.holdOf(c.id)?.reason], ['create', linkedReason]);
      }
      assert.deepEqual([s.f.store.pairs(flow), s.f.store.intents(flow), s.issues.size, s.writes()], [[], [], 0, []]);
    });
  }
});

test('Control: footer followed by text, an edited footer, code and quote examples are held without writes', async t => {
  for (const variant of ['below', 'edited', 'code', 'quote', 'two-legacy']) {
    await t.test(variant, async t => {
      const s = setup(t), o = s.original(); let desc = o.c.desc;
      if (variant === 'below') desc += '\nPerson wrote below.';
      if (variant === 'edited') desc = desc.replace('Jira Task', 'human edited label');
      if (variant === 'code') desc = '```text\n' + desc + '```';
      if (variant === 'quote') desc = desc.split('\n').map(line => '> ' + line).join('\n');
      if (variant === 'two-legacy') desc = desc.replace(/#jt-sync-v1:jira:\d+/, '') + '\n' + o.c.desc;
      const c = s.seed(s.card(2, 'own title', desc));
      await s.cycle();
      assert.equal(c.desc, desc);
      assert.deepEqual(s.writes(), []);
      assert.ok(s.holdOf(c.id));
    });
  }
});

test('A title of only the original prefix is held on a real copy; a different key stays', async t => {
  const s = setup(t), o = s.original();
  const empty = s.seed({...s.card(2, 'DEMO-7 ⁃ ', o.c.desc), source: o.c.id}), other = s.seed({...s.card(3, 'DEMO-99 ⁃ human title', o.c.desc), source: o.c.id});
  await s.cycle(); await s.cycle();
  assert.equal(empty.desc, o.c.desc); assert.equal(empty.name, 'DEMO-7 ⁃ ');
  assert.equal(s.holdOf(empty.id)!.field, 'title');
  assert.equal(other.name.endsWith('DEMO-99 ⁃ human title'), true);
});

test('F5: an authored tooltip on the Jira footer link holds the clone untouched', async t => {
  const s = setup(t), o = s.original(), description = structuredClone(o.i.fields.description)!;
  (description.content.at(-1)!.content!.at(-1)!.marks!.find(m => m.type === 'link')!.attrs as Record<string, unknown>).title = 'Human explanation';
  const i = s.seed(s.issue(8, 'CLONE', description));
  await s.cycle();
  assert.deepEqual(i.fields.description, description);
  assert.deepEqual(s.writes(), []);
  assert.equal(s.holdOf(i.id)!.reason, shapeReason);
});

test('Control: ordinary new card and issue get one counterpart each and stay quiet', async t => {
  const s = setup(t); s.seed(s.card(2, 'new card', 'Human')); s.seed(s.issue(8, 'new issue', doc(p('Human'))));
  for (let n = 0; n < 3; n++) await s.cycle();
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 2);
  assert.equal(s.writes().filter(w => w.method === 'POST').length, 2);
  assert.equal(s.writes().filter(w => w.method === 'PUT').length, 0);
});

test('Control: both the genuine counterpart and a clone visible during an unknown create hold without writes', async t => {
  const s = setup(t), c = s.seed(s.card(1, 'source')), origin = s.cl(c);
  const intent = s.f.store.prepareIntent(s.f.config.flow, 'trello', c.id, 'jira', {title: c.name, origin}); s.f.store.setIntentStatus(intent.id, 'unknown');
  const i = s.seed(s.issue(7, 'source', appendAdf(null, origin))); s.seed(s.issue(8, 'CLONE', structuredClone(i.fields.description)));
  await s.cycle(); await s.cycle();
  assert.deepEqual(s.writes(), []);
  assert.match(s.holdOf(c.id)!.reason, /Multiple counterparts/);
});

test('intent link: accepted only for a readable lab destination carrying the origin marker and not in another pair', async t => {
  const s = setup(t), o = s.original(), c = s.seed(s.card(1 + 40, 'origin'));
  const origin = s.cl(c), intent = s.f.store.prepareIntent(s.f.config.flow, 'trello', c.id, 'jira', {title: c.name, origin});
  s.f.store.setIntentStatus(intent.id, 'held');
  const plain = s.seed(s.issue(50, 'no marker')), marked = s.seed(s.issue(51, 'origin', appendAdf(doc(p('Human')), origin), now, engineJira));
  const runtime = s.runtime as never;
  await assert.rejects(linkIntent(s.f.config, s.f.store, runtime, intent.id, plain.id), /origin marker/);
  await assert.rejects(linkIntent(s.f.config, s.f.store, runtime, intent.id, o.i.id), /another pair/);
  await assert.rejects(linkIntent(s.f.config, s.f.store, runtime, intent.id, '9999'), /not readable/);
  await assert.rejects(linkIntent(s.f.config, s.f.store, runtime, 'no-such-intent', marked.id), /No unresolved intent/);
  assert.deepEqual(listIntents(s.f.config, s.f.store).map(row => [row.id, row.status]), [[intent.id, 'held']]);
  assert.match(await linkIntent(s.f.config, s.f.store, runtime, intent.id, marked.key), /linked/);
  assert.equal(s.f.store.pairs(s.f.config.flow).find(pair => pair.card_id === c.id)?.issue_id, marked.id);
  assert.deepEqual(listIntents(s.f.config, s.f.store), []);
  assert.deepEqual(s.writes(), [], 'link writes nothing to a provider');
});

test('intent abandon: the origin becomes a new record again; on a stored pair the hold is lifted and the pair stays', async t => {
  const s = setup(t), c = s.seed(s.card(1, 'origin'));
  const intent = s.f.store.prepareIntent(s.f.config.flow, 'trello', c.id, 'jira', {title: c.name, origin: s.cl(c)});
  s.f.store.setIntentStatus(intent.id, 'unknown');
  s.f.store.setCursor(s.f.config.flow, `intentSubmittedAt:${intent.id}`, now);
  await s.cycle();
  assert.match(s.holdOf(c.id)!.reason, /Create outcome unknown/);
  assert.match(abandonIntent(s.f.config, s.f.store, intent.id), /treated as a new record/);
  await s.cycle();
  assert.equal(s.f.store.pairs(s.f.config.flow).length, 1);
  assert.equal(s.f.store.intentFor(s.f.config.flow, 'trello', c.id)!.status, 'complete');
  assert.equal(s.f.store.cursor(s.f.config.flow, `intentSubmittedAt:${intent.id}`) !== now, true, 'old recovery evidence dropped');
  // The residual of the adoption work: an unresolved intent on a stored pair.
  const o = s.original(), stale = s.f.store.prepareIntent(s.f.config.flow, 'trello', o.c.id, 'jira', {title: 'x', origin: s.cl(o.c)});
  s.f.store.setIntentStatus(stale.id, 'unknown');
  await s.cycle();
  assert.match(s.holdOf(o.c.id)!.reason, /already part of a stored pair/);
  assert.match(abandonIntent(s.f.config, s.f.store, stale.id), /stays in its stored pair/);
  await s.cycle();
  assert.equal(s.holdOf(o.c.id), undefined);
  assert.deepEqual(s.f.store.pair(o.pair.id), o.pair);
});

test('intent link and abandon are refused while an engine holds the state file lock', async t => {
  const s = setup(t);
  const other = new Store(s.f.config.stateFile);
  t.after(() => other.close());
  assert.throws(() => other.acquireLock(), StateLockError);
  assert.throws(() => abandonIntent(s.f.config, other, 'x'), /lock required/);
});

test('Status lists records waiting for intake and records held by the copy and recovery rules, with shortened titles', async t => {
  const s = setup(t), o = s.original();
  for (let n = 2; n < 7; n++) s.copyOf(o.c, n);
  const held = s.seed(s.card(20, 'A card with a long title that a person wrote for a task that needs a lot of words', o.c.desc + '\n' + o.c.desc));
  await s.cycle();
  const intake = (s.f.store.status(s.f.config.flow) as {intake: {waiting: {id: string; title: string}[]; held: {id: string; title: string; reason: string}[]}}).intake;
  assert.equal(intake.waiting.length, 2);
  assert.ok(intake.waiting.every(row => row.title === o.c.name));
  const row = intake.held.find(row => row.id === held.id)!;
  assert.equal(row.reason, multipleReason);
  assert.equal(row.title.length, 60);
  assert.ok(row.title.endsWith('...'));
});

test('Intake budget arithmetic: lab worst case and the validator rule', () => {
  const lab = demoConfig();
  assert.equal(intakeWrites(lab, 'trello'), 12);
  assert.equal(intakeWrites(lab, 'jira'), 9);
  assert.equal(intakeWorstCase(lab), 12);
  assert.ok(3 * intakeWorstCase(lab) <= 40);
  validateConfig({...structuredClone(lab), intakePerCycle: 3});
  assert.throws(() => validateConfig({...structuredClone(lab), intakePerCycle: 4}), /exceeds 40/);
  assert.throws(() => validateConfig({...structuredClone(lab), intakePerCycle: 0}), /Invalid configuration/);
});
