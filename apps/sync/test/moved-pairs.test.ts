import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { CycleContext } from '../engine.ts';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { ProviderError } from '../http.ts';
import { loadPair } from '../pair-records.ts';
import { pairingHandler } from '../pairing.ts';
import type { Runtime } from '../runtime.ts';
import { cardId, fixture, issueId } from './fixture.ts';

// Decision logic only: client methods are plain functions over in-memory records, no HTTP.
const enabled = Date.parse('2026-11-13T12:00:00Z');
const board = '000000000000000000000001', project = '20001';
const issueUrl = (key: string) => `https://example.atlassian.net/browse/${key}`;
const card = (name: string, idBoard: string): TrelloCard => ({id: cardId, idBoard, idList: '0000000000000000000000a7', name, desc: '', shortLink: 'short1', closed: false, dateLastActivity: new Date(enabled).toISOString(), url: 'https://trello.com/c/short1'});
const issue = (projectId: string): JiraIssue => ({id: issueId, key: 'DEMO-1', fields: {project: {id: projectId}, security: null, summary: 'x', updated: new Date(enabled).toISOString(), created: new Date(enabled).toISOString(), description: null, labels: [], status: {id: '10100', name: 'Backlog', statusCategory: {key: 'new'}}}});

// Case d: a paired card moved to another board, a paired issue moved to another project.
function moved(t: TestContext, records: {card?: TrelloCard | Error; issue?: JiraIssue | Error}) {
  const f = fixture(t);
  f.store.enable(f.config.flow, new Date(enabled).toISOString());
  const reads: string[] = [];
  const answer = <T>(value: T | Error | undefined) => { if (value instanceof Error) throw value; return structuredClone(value as T); };
  const runtime = {
    jira: {issue: async (id: string) => { reads.push(`jira ${id}`); return answer(records.issue); }, url: issueUrl, issues: async () => [], newestIssues: async () => []},
    trello: {card: async (id: string) => { reads.push(`trello ${id}`); return answer(records.card); }}
  } as unknown as Runtime;
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  const c: CycleContext = {config: f.config, store: f.store, runtime, pairs: [], cards: [], issues: [], cardMap: new Map(), issueMap: new Map()};
  return {f, c, pair, reads, holds: () => f.store.heldFields() as {provider: string; record_id: string; field: string; reason: string}[]};
}
const pairedCard = (idBoard: string) => card('DEMO-1 ⁃ x', idBoard);
const pairedIssue = (projectId: string) => issue(projectId);

test('Case d: a card moved to another board holds the pair, writes nothing and gets no new counterpart', async t => {
  const env = moved(t, {card: pairedCard('another-board'), issue: pairedIssue(project)});
  assert.equal(await loadPair(env.c, env.pair), undefined);
  assert.deepEqual(env.holds().map(row => [row.record_id, row.reason]), [[issueId, 'Pair moved outside the configured board or project']]);
  // The remaining issue is still in the project search; pairing never makes it a new origin.
  env.c.issues = [pairedIssue(project)];
  await pairingHandler.run(env.c);
  assert.equal(env.f.store.intents(env.f.config.flow).length, 0);
  assert.equal(env.f.writes().length, 0);
  assert.equal(env.f.store.recentWrites().length, 0);
});

test('Case d: an issue moved to another project holds the pair and gets no new counterpart', async t => {
  const env = moved(t, {card: pairedCard(board), issue: pairedIssue('another-project')});
  assert.equal(await loadPair(env.c, env.pair), undefined);
  assert.deepEqual(env.holds().map(row => [row.record_id, row.reason]), [[issueId, 'Pair moved outside the configured board or project']]);
  env.c.cards = [pairedCard(board)];
  await pairingHandler.run(env.c);
  assert.equal(env.f.store.intents(env.f.config.flow).length, 0);
  assert.equal(env.f.writes().length, 0);
});

test('Case d: a record moved out of reach is held and read once per cycle, without an error', async t => {
  for (const [side, records] of [['trello', {card: new ProviderError('trello', 404, 'not found'), issue: pairedIssue(project)}], ['jira', {card: pairedCard(board), issue: new ProviderError('jira', 404, 'not found')}]] as const) {
    await t.test(side, async t => {
      const env = moved(t, records);
      assert.equal(await loadPair(env.c, env.pair), undefined);
      assert.equal(await loadPair(env.c, env.pair), undefined);
      assert.equal(env.reads.filter(read => read.startsWith(side)).length, 1);
      assert.deepEqual(env.holds().map(row => [row.provider, row.record_id, row.field]), [[side, side === 'trello' ? cardId : issueId, '*']]);
      assert.match(env.holds()[0].reason, /not readable \(HTTP 404\)/);
      assert.equal(env.f.writes().length, 0);
    });
  }
});

test('Case d: a server error while reading a pair record is not mistaken for a move', async t => {
  const env = moved(t, {card: new ProviderError('trello', 503, 'unavailable'), issue: pairedIssue(project)});
  await assert.rejects(loadPair(env.c, env.pair), ProviderError);
  assert.deepEqual(env.holds(), []);
});
