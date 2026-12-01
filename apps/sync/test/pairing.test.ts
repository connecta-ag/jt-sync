import assert from 'node:assert/strict';
import test from 'node:test';
import type { CycleContext } from '../engine.ts';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { appendAdf, parseAdf } from '../footer.ts';
import { awaitedIntent, clockTolerance, namesOrigin, pairingHandler } from '../pairing.ts';
import type { Runtime } from '../runtime.ts';
import { fixture } from './fixture.ts';

// Decision logic of pairing only: client methods are replaced by plain values, no HTTP.
const enabled = Date.parse('2026-11-13T12:00:00Z');
const cardIdAt = (time: number, n: number) => Math.floor(time / 1000).toString(16) + String(n).padStart(16, '0');
function card(time: number, n: number, desc = ''): TrelloCard {
  return {id: cardIdAt(time, n), idBoard: '000000000000000000000001', idList: '0000000000000000000000a7', name: `card ${n}`, desc, shortLink: `short${n}`, closed: false, dateLastActivity: new Date(time).toISOString(), url: `https://trello.com/c/short${n}`};
}
function issue(time: number, n: number, description: JiraIssue['fields']['description'] = null): JiraIssue {
  return {id: String(1000 + n), key: `DEMO-${n}`, fields: {project: {id: '20001'}, security: null, summary: `issue ${n}`, updated: new Date(time).toISOString(), created: new Date(time).toISOString(), description, status: {id: '10100', name: 'Backlog', statusCategory: {key: 'new'}}}};
}
function context(t: import('node:test').TestContext, records: {cards?: TrelloCard[]; issues?: JiraIssue[]; search?: JiraIssue[]}) {
  const f = fixture(t);
  f.store.enable(f.config.flow, new Date(enabled).toISOString());
  for (const item of records.cards ?? []) f.store.setCursor(f.config.flow, `creation:${item.id}`, {date: item.dateLastActivity, boardId: item.idBoard});
  const runtime = {
    jira: {issues: async () => records.search ?? [], issue: async (id: string) => records.issues!.find(item => item.id === id)!, url: (key: string) => `https://example.atlassian.net/browse/${key}`},
    trello: {card: async (id: string) => records.cards!.find(item => item.id === id)!, cards: async () => records.cards ?? []}
  } as unknown as Runtime;
  const c: CycleContext = {config: f.config, store: f.store, runtime, pairs: [], cards: records.cards ?? [], issues: records.issues ?? [], cardMap: new Map(), issueMap: new Map()};
  return {f, c};
}
const holds = (c: CycleContext) => c.store.heldFields() as {record_id: string; reason: string}[];

test('FT1 review fix 3: a record created after an unresolved create intent waits instead of becoming a new origin', async t => {
  const later = issue(enabled + 120_000, 2);
  const {c} = context(t, {issues: [later]});
  const intent = c.store.createIntent(c.config.flow, 'trello', cardIdAt(enabled + 60_000, 1), 'jira', enabled + 60_000);
  c.store.setIntentStatus(intent, 'unknown');
  await pairingHandler.run(c);
  assert.equal(c.store.intentFor(c.config.flow, 'jira', later.id), undefined);
  assert.match(holds(c).find(row => row.record_id === later.id)!.reason, /unresolved create intent/);
  assert.equal(awaitedIntent(c.store.intents(c.config.flow), 'jira', enabled + 60_000 - clockTolerance - 1), undefined);
  c.store.setIntentStatus(intent, 'pending');
  assert.equal(awaitedIntent(c.store.intents(c.config.flow), 'jira', enabled + 120_000), undefined);
});

test('FT1 review fix 4: adoption needs the visible link and the ownership marker to name the intent origin', () => {
  const intent = {id: 'i', flow: 'demo-flow', origin_provider: 'trello' as const, origin_id: cardIdAt(enabled, 1), destination: 'jira' as const, status: 'unknown', created_at: enabled, pair_id: null};
  const origin = {provider: 'trello' as const, id: intent.origin_id, url: 'https://trello.com/c/short1/1-slug'};
  const [own] = parseAdf(appendAdf(null, origin));
  const [other] = parseAdf(appendAdf(null, {...origin, url: 'https://trello.com/c/otherOrigin'}));
  const [stranger] = parseAdf(appendAdf(null, {...origin, id: cardIdAt(enabled, 9)}));
  assert.equal(namesOrigin(own, intent, origin), true);
  assert.equal(namesOrigin(other, intent, origin), false);
  assert.equal(namesOrigin(stranger, intent, origin), undefined);
});

test('FT1 review fix 5, replaced in the copies round: recovery adopts only with evidence, never by the origin marker alone', async t => {
  const source = card(enabled + 60_000, 1);
  const origin = {provider: 'trello' as const, id: source.id, url: source.url};
  // The intent takes the local clock; the provider reports a creation four minutes earlier.
  const counterpart = issue(Date.now() - 240_000, 2, appendAdf(null, origin));
  for (const evidence of [false, true]) {
    const {c} = context(t, {cards: [source], issues: [counterpart], search: [counterpart]});
    const intent = c.store.prepareIntent(c.config.flow, 'trello', source.id, 'jira', {title: source.name, origin});
    c.store.setIntentStatus(intent.id, 'unknown');
    // The destination id stored from the create answer is evidence.
    if (evidence) c.store.setCursor(c.config.flow, `intentDestination:${intent.id}`, counterpart.id);
    c.cards = []; c.issues = [];
    // The counterpart carries no creator of the engine account: a clone would look the same.
    (c.runtime.jira as unknown as {account: () => Promise<{accountId: string}>}).account = async () => ({accountId: 'engine-account'});
    await pairingHandler.run(c);
    assert.equal(c.store.recentWrites().length, 0);
    if (evidence) assert.deepEqual(c.store.pairs(c.config.flow).map(pair => [pair.card_id, pair.issue_id]), [[source.id, counterpart.id]]);
    else {
      // A clone would carry the same marker: no adoption, no write, the origin is held.
      assert.deepEqual(c.store.pairs(c.config.flow), []);
      assert.match(holds(c).find(row => row.record_id === source.id)!.reason, /not created by the engine account/);
    }
  }
});

test('FT1 review fix 7: a new record that already links an existing record gets no counterpart and is shown', async t => {
  const linked = card(enabled + 60_000, 1, '┆Card is synchronized with this [Jira Task](https://example.atlassian.net/browse/DEMO-1)\n');
  const {c} = context(t, {cards: [linked]});
  await pairingHandler.run(c);
  assert.equal(c.store.intentFor(c.config.flow, 'trello', linked.id), undefined);
  assert.equal(holds(c).find(row => row.record_id === linked.id)?.reason, 'carries a link to an existing record');
});
