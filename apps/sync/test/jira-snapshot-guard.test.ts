import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { CycleContext } from '../engine.ts';
import { JiraClient, type JiraIssue } from '../clients/jira.ts';
import { changedAt, issueOf, remember } from '../pair-records.ts';
import { Store, type Provider, type WriteEntry } from '../store.ts';
import { cardId, fixture, issueId, json } from './fixture.ts';

const time = 2_000_000;
const issue = (value: string, updated = time): JiraIssue => ({id: issueId, key: 'DEMO-1', fields: {project: {id: '20001'}, security: null, summary: value, description: null, updated: new Date(updated).toISOString(), created: new Date(0).toISOString(), status: {id: '10100', name: 'Backlog', statusCategory: {key: 'new'}}}});
function setup(t: import('node:test').TestContext) {
  let reads = 0;
  const fresh = issue('High', time + 1000);
  const f = fixture(t, async () => {reads++; return json(fresh);});
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  const jira = new JiraClient(f.config, f.jira, f.gate);
  const context = (record: JiraIssue): CycleContext => ({config: f.config, store: f.store, runtime: {jira} as CycleContext['runtime'], pairs: [pair], cards: [], issues: [], cardMap: new Map(), issueMap: new Map([[issueId, record]])});
  const write = (provider: Provider | null = 'jira', at = time, outcome: WriteEntry['outcome'] = 'applied') => f.store.logWrite({time: at, flow: f.config.flow, cycle: 'unit', pair: pair.id, field: 'title', oldValue: 'Low', newValue: 'High', status: outcome === 'applied' ? 204 : outcome === 'rejected' ? 400 : null, outcome, provider: provider ?? undefined});
  return {...f, fresh, context, write, reads: () => reads};
}

test('Write-log provider is nullable on old state files and appears in status', t => {
  const f = fixture(t), filename = f.directory + '/legacy.sqlite';
  const legacy = new DatabaseSync(filename);
  legacy.exec("CREATE TABLE write_log (id INTEGER PRIMARY KEY,time INTEGER NOT NULL,flow TEXT NOT NULL,cycle TEXT NOT NULL,pair_id INTEGER,field TEXT NOT NULL,old_hash TEXT NOT NULL,new_hash TEXT NOT NULL,old_value TEXT NOT NULL,http_status INTEGER,outcome TEXT NOT NULL); INSERT INTO write_log VALUES(1,1,'demo-flow','old',NULL,'title','old','new','null',204,'applied')");
  legacy.close();
  const migrated = new Store(filename);
  try {
    assert.equal(migrated.recentWrites()[0].provider, null);
    assert.equal((migrated.status(f.config.flow) as {recentWrites: {provider: unknown}[]}).recentWrites[0].provider, null);
  } finally {migrated.close();}
  const reopened = new Store(filename);
  try {assert.equal(reopened.recentWrites()[0].provider, null);} finally {reopened.close();}
});

test('The gate annotates the provider of a successful write', async t => {
  const f = fixture(t);
  await f.gate.execute({provider: 'jira', action: 'create', projectId: f.config.jira.projectId, summary: 'unit'});
  assert.equal(f.store.recentWrites()[0].provider, 'jira');
  assert.equal((f.store.status(f.config.flow) as {recentWrites: {provider: unknown}[]}).recentWrites[0].provider, 'jira');
});

test('Only successful Jira writes set the issue floor; legacy rows conservatively fall back to the pair', t => {
  const s = setup(t);
  s.write();
  s.write('trello', time + 1000);
  for (const outcome of ['rejected', 'unknown', 'dry-run'] as const) s.write('jira', time + 2000, outcome);
  assert.equal(s.store.lastSuccessfulJiraWrite(issueId)!.time, time);
  s.write(null, time + 3000);
  assert.equal(s.store.lastSuccessfulJiraWrite(issueId)!.time, time + 3000);
});

test('A stale searched issue gets one direct read per cycle and a fresh conflict timestamp', async t => {
  const s = setup(t);s.write();
  const c = s.context(issue('Low', time - 1000));
  assert.equal((await issueOf(c, issueId)).fields.summary, 'High');
  assert.equal(changedAt(c, c.issueMap.get(issueId)!), s.fresh.fields.updated);
  assert.equal((await issueOf(c, issueId)).fields.summary, 'High');
  assert.equal(s.reads(), 1);
});

test('A fresh reconciled issue uses the shared snapshot without another request', async t => {
  const s = setup(t);s.write();
  const c = s.context(s.fresh);
  await issueOf(c, issueId);await issueOf(c, issueId);
  assert.equal(s.reads(), 0);
});

test('Equal-timestamp stale values cannot undo the confirmed post-write readback, including on a later cycle', async t => {
  const s = setup(t);
  // The independent B2 stub keeps updated constant and uses an unrelated log clock.
  s.fresh.fields.updated = '2026-11-13T10:00:00Z';
  s.write();remember(s.context(issue('Low')), s.fresh);
  const stale = {...s.fresh, fields: {...s.fresh.fields, summary: 'Low'}};
  for (let cycle = 0; cycle < 2; cycle++) assert.equal((await issueOf(s.context(stale), issueId)).fields.summary, 'High');
  assert.equal(s.reads(), 2);
});

test('JSON key order alone does not cause a same-timestamp fallback', async t => {
  const s = setup(t);s.write();remember(s.context(issue('Low')), s.fresh);
  const reordered = {...s.fresh, fields: Object.fromEntries(Object.entries(s.fresh.fields).reverse())} as JiraIssue;
  await issueOf(s.context(reordered), issueId);
  assert.equal(s.reads(), 0);
});
