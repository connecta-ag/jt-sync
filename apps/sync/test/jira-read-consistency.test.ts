import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { JiraClient, type JiraIssue } from '../clients/jira.ts';
import { TrelloClient } from '../clients/trello.ts';
import { Http, ProviderError } from '../http.ts';
import { issueNumber, pairingHandler, probeIssueNumbers } from '../pairing.ts';
import { Store } from '../store.ts';
import type { CycleContext } from '../engine.ts';
import { fixture, json } from './fixture.ts';

const issue = (n: number, project = '20001'): JiraIssue => ({id: String(80000 + n), key: `${project === '20001' ? 'DEMO' : 'OTHER'}-${n}`, fields: {project: {id: project}, security: null, summary: `issue ${n}`, updated: '2026-11-13T12:00:00Z', created: '2026-11-13T12:00:00Z', description: null, status: {id: '10100', name: 'Backlog', statusCategory: {key: 'new'}}}});
const missing = () => new ProviderError('jira', 404, 'not found');

test('Number parsing accepts only positive safe numbers of the configured project', () => {
  assert.equal(issueNumber('DEMO-711', 'DEMO'), 711);
  for (const key of ['OTHER-12', 'DEMO-0', 'DEMO-01', 'DEMO--1', 'DEMO-1.5', 'DEMO-9007199254740992']) assert.equal(issueNumber(key, 'DEMO'), undefined);
});

test('Discovery crosses normal gaps and leaves trailing misses available for future issues', async () => {
  const reads: number[] = [], advanced: number[] = [];
  const found = await probeIssueNumbers(100, '20001', async n => {reads.push(n); if ([102, 105].includes(n)) return issue(n); throw missing();}, n => advanced.push(n));
  assert.deepEqual(found.map(record => record.key), ['DEMO-102', 'DEMO-105']);
  assert.deepEqual(reads, [101, 102, 103, 104, 105, 106, 107, 108, 109, 110]);
  assert.deepEqual(advanced, [102, 105]);
});

test('Five consecutive 404s stop discovery without consuming unallocated numbers', async () => {
  const reads: number[] = [], advanced: number[] = [];
  await probeIssueNumbers(711, '20001', async n => {reads.push(n); throw missing();}, n => advanced.push(n));
  assert.deepEqual(reads, [712, 713, 714, 715, 716]);
  assert.deepEqual(advanced, []);
});

test('Discovery makes at most ten direct reads even with more available issues', async () => {
  const reads: number[] = [];
  const found = await probeIssueNumbers(711, '20001', async n => {reads.push(n); return issue(n);}, () => {});
  assert.equal(reads.length, 10);
  assert.equal(found.at(-1)!.key, 'DEMO-721');
});

test('A 403 and a moved issue consume their numbers and reset the consecutive 404 run', async () => {
  const advanced: number[] = [], reads: number[] = [];
  const found = await probeIssueNumbers(10, '20001', async n => {
    reads.push(n);
    if (n === 15) throw new ProviderError('jira', 403, 'forbidden');
    if (n === 16) return issue(n, 'other-project');
    if (n === 17) return issue(n);
    throw missing();
  }, n => advanced.push(n));
  assert.equal(reads.length, 10);
  assert.deepEqual(advanced, [15, 16, 17]);
  assert.deepEqual(found.map(record => record.key), ['DEMO-17']);
});

test('Other provider errors do not consume the failing number', async () => {
  const advanced: number[] = [];
  await assert.rejects(probeIssueNumbers(10, '20001', async () => {throw new ProviderError('jira', 429, 'retry later');}, n => advanced.push(n)), /429/);
  assert.deepEqual(advanced, []);
});

test('The high watermark persists through reopen, never decreases, and restart resumes above it', async t => {
  const f = fixture(t);
  f.store.advanceJiraIssueNumber(f.config.flow, 100);
  await probeIssueNumbers(100, '20001', async n => {if (n === 102) return issue(n); throw missing();}, n => {f.store.advanceJiraIssueNumber(f.config.flow, n);});
  const reopened = new Store(f.config.stateFile);
  try {
    assert.equal(reopened.cursor(f.config.flow, 'jiraIssueNumber'), 102);
    assert.equal(reopened.advanceJiraIssueNumber(f.config.flow, 99), 102);
    const reads: number[] = [];
    await probeIssueNumbers(reopened.cursor<number>(f.config.flow, 'jiraIssueNumber')!, '20001', async n => {reads.push(n); throw missing();}, () => {});
    assert.deepEqual(reads, [103, 104, 105, 106, 107]);
  } finally {reopened.close();}
});

test('First start initializes from the newest project search without probing or pairing historical records', async t => {
  const f = fixture(t);
  f.store.enable(f.config.flow, '2026-11-13T12:01:00Z');
  const requests: URL[] = [];
  const http = new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: 'https://example.atlassian.net', sleep: async () => {}, fetch: async input => {requests.push(new URL(String(input))); return json({issues: [issue(711)], isLast: false, nextPageToken: 'ignored-bootstrap-page'});}});
  const jira = new JiraClient(f.config, http, f.gate);
  const c: CycleContext = {config: f.config, store: f.store, runtime: {jira} as CycleContext['runtime'], pairs: [], cards: [], issues: [], cardMap: new Map(), issueMap: new Map()};
  await pairingHandler.run(c);
  assert.equal(requests.length, 1);
  assert.match(requests[0].searchParams.get('jql')!, /ORDER BY key DESC$/);
  assert.equal(requests[0].searchParams.get('maxResults'), '1');
  assert.equal(f.store.cursor(f.config.flow, 'jiraIssueNumber'), 711);
  assert.equal(c.issueMap.size, 0, 'Discovery must not seed the paired-record cache with a pre-create snapshot');
  assert.deepEqual(f.store.intents(f.config.flow), []);
  assert.deepEqual(f.store.pairs(f.config.flow), []);
});

test('An indexed later key does not skip an earlier new issue at the direct frontier', async t => {
  const f = fixture(t);
  f.store.enable(f.config.flow, '2026-11-13T12:01:00Z');
  f.store.advanceJiraIssueNumber(f.config.flow, 100);
  const reads: string[] = [];
  const jira = {issue: async (key: string) => {reads.push(key); if (key === 'DEMO-101') return issue(101); if (key === 'DEMO-102') return issue(102); throw missing();}, newestIssues: async () => []};
  const c: CycleContext = {config: f.config, store: f.store, runtime: {jira} as unknown as CycleContext['runtime'], pairs: [], cards: [], issues: [issue(102)], cardMap: new Map(), issueMap: new Map()};
  await pairingHandler.run(c);
  assert.equal(reads[0], 'DEMO-101');
  assert.deepEqual(c.issues.map(record => record.key).sort(), ['DEMO-101', 'DEMO-102']);
  assert.equal(f.store.cursor(f.config.flow, 'jiraIssueNumber'), 102);
  assert.equal(c.issueMap.size, 0);
});

test('Paired searches reconcile batches of fifty with an identical set on every page', async t => {
  const f = fixture(t);
  const queries: URLSearchParams[] = [];
  let time = 0;
  const http = new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: 'https://example.atlassian.net', now: () => time, sleep: async ms => {time += ms;}, fetch: async input => {
    const q = new URL(String(input)).searchParams; queries.push(q);
    return json({issues: [], ...(queries.length === 1 ? {isLast: false, nextPageToken: 'second'} : {isLast: true})});
  }});
  const ids = Array.from({length: 51}, (_, n) => String(80000 + n));
  await new JiraClient(f.config, http, f.gate).issuesById(ids);
  assert.equal(queries.length, 3);
  assert.deepEqual(queries[0].getAll('reconcileIssues'), ids.slice(0, 50));
  assert.deepEqual(queries[1].getAll('reconcileIssues'), ids.slice(0, 50));
  assert.equal(queries[1].get('nextPageToken'), 'second');
  assert.deepEqual(queries[2].getAll('reconcileIssues'), ids.slice(50));
  assert.ok(queries.every(q => q.getAll('reconcileIssues').length <= 50));
});

test('A slow key sweep every five minutes finds an issue behind five missing keys regardless of update time', async t => {
  const f = fixture(t);
  f.store.enable(f.config.flow, '2026-11-13T12:01:00Z');
  f.store.advanceJiraIssueNumber(f.config.flow, 100);
  const searches: URLSearchParams[] = [];
  let newest = [issue(106), issue(100)], time = 0;
  const http = new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: 'https://example.atlassian.net', now: () => time, sleep: async ms => {time += ms;}, fetch: async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/issue/DEMO-106')) return json(issue(106));
    if (!url.pathname.endsWith('/search/jql')) return json({errorMessages: ['missing']}, 404);
    searches.push(url.searchParams); return json({issues: newest, isLast: false, nextPageToken: 'next'});
  }});
  const run = async () => {
    const c: CycleContext = {config: f.config, store: f.store, runtime: {jira: new JiraClient(f.config, http, f.gate)} as CycleContext['runtime'], pairs: [], cards: [], issues: [], cardMap: new Map(), issueMap: new Map()};
    await pairingHandler.run(c); return c.issues.map(record => record.key);
  };
  assert.deepEqual(await run(), ['DEMO-106']);
  assert.equal(searches.length, 1, 'The page stops at the first key at or below the frontier');
  assert.equal(searches[0].get('jql'), `project = ${f.config.jira.projectId} ORDER BY key DESC`);
  assert.equal(f.store.cursor(f.config.flow, 'jiraIssueNumber'), 106, 'Reached by direct reads, not by the sweep');
  assert.deepEqual(await run(), []); assert.equal(searches.length, 1, 'At most once every five minutes');
  f.store.setCursor(f.config.flow, 'jiraKeySweepAt', new Date(Date.now() - 301_000).toISOString());
  newest = [issue(106)];
  assert.deepEqual(await run(), []); assert.equal(searches.length, 2, 'Nothing new costs one request');
});

// A cycle with a stub Jira: `indexed` is what the recent search returned, `exists` what a direct read finds.
function walker(t: TestContext, frontier: number, exists: (n: number) => boolean) {
  const f = fixture(t);
  f.store.enable(f.config.flow, '2026-11-13T12:01:00Z');
  f.store.advanceJiraIssueNumber(f.config.flow, frontier);
  f.store.setCursor(f.config.flow, 'jiraKeySweepAt', new Date().toISOString());
  const reads: number[][] = [];
  const jira = {newestIssues: async () => [], issue: async (key: string) => {const n = Number(key.split('-')[1]); reads.at(-1)!.push(n); if (exists(n)) return issue(n); throw missing();}};
  const run = async (indexed: JiraIssue[] = []) => {
    reads.push([]);
    const c: CycleContext = {config: f.config, store: f.store, runtime: {jira} as unknown as CycleContext['runtime'], pairs: [], cards: [], issues: indexed, cardMap: new Map(), issueMap: new Map()};
    await pairingHandler.run(c);
    return c.issues.map(record => record.key).sort();
  };
  return {f, reads, run, frontier: () => f.store.cursor<number>(f.config.flow, 'jiraIssueNumber')};
}

test('A late-indexed lower number is found: a later key in search never moves the frontier past it', async t => {
  // 101 to 105 were deleted; 106 exists but is not indexed yet; 110 is indexed.
  const w = walker(t, 100, n => n === 106 || n === 110);
  assert.deepEqual(await w.run([issue(110)]), ['DEMO-106', 'DEMO-110']);
  assert.deepEqual(w.reads[0], [101, 102, 103, 104, 105, 106, 107, 108, 109, 110]);
  assert.equal(w.frontier(), 110);
});

test('A gap of thirty deleted numbers below a known issue is crossed in bounded cycles', async t => {
  const w = walker(t, 100, n => n === 131);
  const seen = [await w.run([issue(131)])];
  for (let cycle = 0; cycle < 3; cycle++) seen.push(await w.run());
  assert.deepEqual(w.reads.map(reads => reads.length), [10, 10, 10, 6]);
  assert.deepEqual(seen.at(-1), ['DEMO-131']);
  assert.equal(w.frontier(), 131);
});

test('The open end costs at most five reads per cycle and is tried again', async t => {
  const w = walker(t, 131, () => false);
  await w.run([issue(120)]); await w.run();
  assert.deepEqual(w.reads, [[132, 133, 134, 135, 136], [132, 133, 134, 135, 136]]);
  assert.equal(w.frontier(), 131);
});

test('An issue arriving from the search and later from the walk gets exactly one counterpart', async t => {
  const fresh = {...issue(106), fields: {...issue(106).fields, created: '2026-11-13T12:05:00Z', updated: '2026-11-13T12:05:00Z'}};
  let f: ReturnType<typeof fixture>;
  f = fixture(t, async (input, init) => {
    const url = new URL(String(input)), verb = init?.method ?? 'GET';
    if (verb === 'GET' && url.pathname.endsWith('/search/jql')) return json({issues: [], isLast: true});
    if (verb === 'GET' && /\/issue\/(DEMO-106|80106)$/.test(url.pathname)) return json(fresh);
    if (verb === 'GET' && url.pathname.includes('/issue/')) return json({errorMessages: ['missing']}, 404);
    if (verb === 'GET' && /\/boards\/[^/]+\/cards$/.test(url.pathname)) return json([]);
    if (verb === 'GET' && /\/lists\/[^/]+$/.test(url.pathname)) return json({id: url.pathname.split('/').at(-1), idBoard: f.config.trello.boardId, closed: false});
    if (verb === 'POST' && url.pathname.endsWith('/cards')) return json({id: 'b'.repeat(24), idBoard: f.config.trello.boardId, idList: f.config.trello.defaultListId, name: 'x', desc: '', closed: false, shortLink: 'abc12345', url: 'https://trello.com/c/abc12345', dateLastActivity: '2026-11-13T12:06:00Z'});
    throw new Error('Unexpected stub route ' + verb + ' ' + url.pathname);
  });
  f.store.enable(f.config.flow, '2026-11-13T12:01:00Z');
  f.store.advanceJiraIssueNumber(f.config.flow, 90);
  const runtime = {gate: f.gate, jira: new JiraClient(f.config, f.jira, f.gate), trello: new TrelloClient(f.config, f.trello, f.gate)};
  const run = async (indexed: JiraIssue[]) => {
    const c: CycleContext = {config: f.config, store: f.store, runtime: runtime as unknown as CycleContext['runtime'], pairs: [], cards: [], issues: indexed, cardMap: new Map(), issueMap: new Map()};
    await pairingHandler.run(c); return c.issues.map(record => record.key);
  };
  assert.deepEqual(await run([fresh]), ['DEMO-106'], 'First arrival from the search; the walk reads 91 to 100');
  assert.equal(f.store.cursor(f.config.flow, 'jiraIssueNumber'), 100);
  assert.deepEqual(await run([]), ['DEMO-106'], 'Second arrival from the walk');
  assert.equal(f.store.cursor(f.config.flow, 'jiraIssueNumber'), 106);
  assert.equal(f.writes().filter(request => request.method === 'POST').length, 1);
  assert.equal(f.store.pairs(f.config.flow).length, 1);
});

test('probeIssueNumbers probes serially and stops immediately on a fatal error on the first key', async () => {
  let inFlight = 0, maxInFlight = 0;
  const reads: number[] = [];
  await assert.rejects(probeIssueNumbers(200, '20001', async n => {
    reads.push(n);
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 5));
    inFlight--;
    throw new ProviderError('jira', 500, 'server error');
  }, () => {}), /HTTP 500/);
  assert.deepEqual(reads, [201], 'Fatal error on first key must not dispatch subsequent reads');
  assert.equal(maxInFlight, 1);
});
