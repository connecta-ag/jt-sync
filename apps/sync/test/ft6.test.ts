import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { backupState } from '../backup.ts';
import { JiraClient, type JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { validateConfig } from '../config.ts';
import { cycleLine, type CycleContext } from '../engine.ts';
import { ProviderError } from '../http.ts';
import { filtered, pairingHandler } from '../pairing.ts';
import type { Runtime } from '../runtime.ts';
import { assertSoakTarget, chooseStep, classify, editKinds, limits, median, missingOrigins, summarize, waited, type SoakPair, type SoakStep } from '../soak.ts';
import { PausedRefusal, WriteGate } from '../gate.ts';
import { Store } from '../store.ts';
import { fixture, demoConfig } from './fixture.ts';

const enabled = Date.parse('2026-11-14T08:00:00Z');
const cardAt = (n: number, name: string): TrelloCard => ({id: Math.floor((enabled + 60_000) / 1000).toString(16) + String(n).padStart(16, '0'), idBoard: '000000000000000000000001', idList: '0000000000000000000000a7', name, desc: '', shortLink: `s${n}`, closed: false, dateLastActivity: new Date(enabled + 60_000).toISOString(), url: `https://trello.com/c/s${n}`});
const issueAt = (n: number, summary: string): JiraIssue => ({id: String(5000 + n), key: `DEMO-${n}`, fields: {project: {id: '20001'}, security: null, summary, updated: new Date(enabled + 60_000).toISOString(), created: new Date(enabled + 60_000).toISOString(), description: null, status: {id: '10100', name: 'Backlog', statusCategory: {key: 'new'}}}});

test('FT6: pairTitleExclude keeps live test records from becoming new origins; other records still do', async t => {
  const f = fixture(t);
  f.config.pairTitleExclude = 'jt-sync-test';
  f.store.enable(f.config.flow, new Date(enabled).toISOString());
  f.store.setCursor(f.config.flow, 'jiraIssueNumber', 9); // Discovery stays on the supplied records.
  f.store.setCursor(f.config.flow, 'jiraKeySweepAt', new Date().toISOString());
  const cards = [cardAt(1, 'jt-sync-test 2026 card'), cardAt(2, 'A person made this card')];
  const issues = [issueAt(1, 'jt-sync-test 2026 issue'), issueAt(2, 'A person made this issue')];
  for (const card of cards) f.store.setCursor(f.config.flow, `creation:${card.id}`, {date: card.dateLastActivity, boardId: card.idBoard});
  const runtime = {jira: {issues: async () => [], issue: async (id: string) => { const found = issues.find(item => item.id === id); if (found) return found; throw new ProviderError('jira', 404, 'not found'); }, url: (key: string) => `https://example.atlassian.net/browse/${key}`},
    trello: {card: async (id: string) => cards.find(item => item.id === id)!, cards: async () => cards}} as unknown as Runtime;
  // The pause stops each create right after its intent is stored, so the intents show what was taken as an origin.
  f.store.pause('*', 'unit test: no create');
  const c: CycleContext = {config: f.config, store: f.store, runtime, pairs: [], cards, issues, cardMap: new Map(), issueMap: new Map()};
  // The intake budget starts one record of this worst case per cycle; the second cycle takes the other.
  await pairingHandler.run(c);
  await pairingHandler.run(c);
  const origins = f.store.intents(f.config.flow).map(intent => intent.origin_id).sort();
  assert.deepEqual(origins.filter(id => id === cards[0].id || id === issues[0].id), [], 'Excluded titles never become origins');
  assert.ok(origins.includes(cards[1].id), 'A card without the text still becomes an origin');
  assert.equal(filtered({config: {...f.config, pairTitleExclude: 'jt-sync-test'}}, 'DEMO-9 ⁃ jt-sync-test run issue'), true, 'An engine-made counterpart title of a test record is excluded too');
  assert.equal(filtered({config: {...f.config, pairTitleExclude: undefined, pairTitleFilter: 'run-12345'}}, 'jt-sync-soak run-12345 1'), false);
  assert.equal(filtered({config: {...f.config, pairTitleExclude: 'jt-sync-test', pairTitleFilter: 'run-12345'}}, 'jt-sync-test run-12345'), true, 'Exclusion wins over the filter');
});

test('FT6: configuration accepts pairTitleExclude and a soak section, and refuses unsafe values', () => {
  const lab = () => structuredClone(demoConfig());
  const config = lab(), allow = {allowBoardId: config.trello.boardId, allowProjectId: config.jira.projectId};
  for (const bad of [{pairTitleExclude: 'ab'}, {pairTitleExclude: 7}, {soak: {stateFile: 'relative.sqlite', ...allow}}, {soak: {stateFile: '/tmp/x.sqlite', ...allow, runId: 'bad id'}},
    {soak: {stateFile: '/tmp/x.sqlite'}}, {soak: {stateFile: '/tmp/x.sqlite', ...allow, allowBoardId: '000000000000000000000002'}}, {soak: {stateFile: '/tmp/x.sqlite', ...allow, allowProjectId: '1'}}]) {
    assert.throws(() => validateConfig({...lab(), ...bad}), /Invalid configuration/, JSON.stringify(bad));
  }
  assert.throws(() => validateConfig({...config, soak: {stateFile: config.stateFile, ...allow}}), /own state file/);
  validateConfig({...config, pairTitleExclude: 'jt-sync-test', soak: {stateFile: '/tmp/jt-sync-soak.sqlite', ...allow, runId: 'rehearsal-2026'}});
});

test('FT6: a cycle logs one line only when something happened, with field names and counts only', () => {
  const none = new Set<string>(), one = new Set(['trello:abc:status']);
  assert.equal(cycleLine([], none, none, undefined, undefined), undefined);
  assert.equal(cycleLine([], one, new Set(one), 'x', 'x'), undefined, 'An unchanged hold or pause is not repeated');
  assert.equal(cycleLine([{field: 'title', outcome: 'applied'}, {field: 'title', outcome: 'applied'}, {field: 'status', outcome: 'rejected'}], none, one, undefined, undefined),
    'cycle complete; writes title=2; rejected status=1; holds 1 (+1 -0)');
  assert.equal(cycleLine([], none, none, undefined, '*: Loop breaker'), 'cycle complete; paused: *: Loop breaker');
  assert.equal(cycleLine([], none, none, 'x', undefined), 'cycle complete; resumed');
  assert.equal(cycleLine([], none, none, undefined, undefined, 'Jira 503'), 'cycle failed; error: Jira 503');
});

const pair = (id: number, extra: Partial<SoakPair> = {}): SoakPair => ({id, name: `p${id}`, origin: 'trello', card_id: `c${id}`, issue_id: `${id}`, issue_key: `DEMO-${id}`, created_at: id, paired_at: id, archived_at: null, ...extra});
const sequence = (...values: number[]) => { let i = 0; return () => values[i++ % values.length]; };

test('FT6 soak: step selection picks only active pairs, every kind and side, and an hourly alternating creation', () => {
  const now = Date.parse('2026-11-14T12:00:00Z');
  const pairs = [pair(1), pair(2, {archived_at: 5}), pair(3, {paired_at: null}), pair(4)];
  const seen = new Set<string>();
  let seed = 12345;
  const random = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
  for (let n = 0; n < 500; n++) {
    const choice = chooseStep(random, {pairs, lastCreationAt: now - 60_000, lastCreatedSide: 'trello', now});
    assert.ok(choice && choice.kind !== 'create');
    assert.ok([1, 4].includes(choice.pairId), 'Archived and unpaired records are never edited');
    seen.add(`${choice.kind}:${choice.side}`);
  }
  assert.equal(seen.size, editKinds.length * 2, 'Every kind is chosen on both sides');
  assert.deepEqual(chooseStep(sequence(0), {pairs, lastCreationAt: now - limits.creationIntervalMs, lastCreatedSide: 'trello', now}), {kind: 'create', side: 'jira'});
  assert.deepEqual(chooseStep(sequence(0), {pairs, lastCreationAt: now, lastCreatedSide: 'jira', now, forceCreate: true}), {kind: 'create', side: 'trello'});
  assert.deepEqual(chooseStep(sequence(0.99, 0.99, 0.2), {pairs, lastCreationAt: now, lastCreatedSide: null, now}), {pairId: 4, kind: 'comment', side: 'trello'});
  assert.equal(chooseStep(sequence(0), {pairs: [pair(2, {archived_at: 1})], lastCreationAt: now, lastCreatedSide: null, now}), undefined);
  assert.deepEqual(chooseStep(sequence(0.99), {pairs, lastCreationAt: now - limits.creationIntervalMs, lastCreatedSide: null, now, kind: 'status', side: 'jira'}), {pairId: 4, kind: 'status', side: 'jira'}, 'A fixed kind and side replace the draw, also when a creation is due');
});

test('FT6 soak: report arithmetic', () => {
  assert.equal(median([]), null);
  assert.equal(median([7]), 7);
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(classify(null), 'failed');
  assert.equal(classify(60), 'ok');
  assert.equal(classify(60.1), 'late');
  const step = (kind: SoakStep['kind'], side: SoakStep['side'], seconds: number | null): SoakStep => ({time: 0, kind, side, pair_id: 1, seconds, outcome: classify(seconds), reason: null});
  const skipped: SoakStep = {...step('title', 'trello', null), ...waited('paused', 60, 'unused')};
  assert.deepEqual(waited('paused', 60, 'x'), {seconds: null, outcome: 'skipped', reason: 'engine paused during the wait'});
  assert.deepEqual(waited(null, 60, 'other side did not follow'), {seconds: null, outcome: 'failed', reason: 'other side did not follow'});
  assert.deepEqual(waited(75, 90, 'x'), {seconds: 75, outcome: 'ok', reason: null});
  const result = summarize([step('title', 'trello', 10), step('title', 'trello', 30), step('title', 'trello', 95), step('title', 'trello', null), skipped, step('due', 'jira', 20), step('create', 'trello', 40)]);
  assert.deepEqual(result.byKind['title from trello'], {steps: 5, ok: 2, late: 1, failed: 1, skipped: 1, medianSeconds: 30, maxSeconds: 95});
  assert.deepEqual(result.edits, {steps: 6, ok: 3, late: 1, failed: 1, skipped: 1, medianSeconds: 25, maxSeconds: 95});
  assert.deepEqual(result.all, {steps: 7, ok: 4, late: 1, failed: 1, skipped: 1, medianSeconds: 30, maxSeconds: 95});
  assert.deepEqual(Object.keys(result.byKind), ['create from trello', 'due from jira', 'title from trello']);
});

test('FT6 soak: refuses to run unless its soak section names exactly this flow\'s board and project', () => {
  const config = demoConfig();
  assert.throws(() => assertSoakTarget(config), /only with a soak section/);
  const soak = {...config, soak: {stateFile: '/tmp/x.sqlite', allowBoardId: config.trello.boardId, allowProjectId: config.jira.projectId}};
  assertSoakTarget(soak);
  assert.throws(() => assertSoakTarget({...soak, dryRun: true}), /without dry run/);
  assert.throws(() => assertSoakTarget({...soak, soak: {stateFile: '/tmp/x.sqlite'}} as never), /allowBoardId and allowProjectId/);
  assert.throws(() => assertSoakTarget({...soak, trello: {...soak.trello, boardId: '000000000000000000000002'}}), /allowBoardId and allowProjectId/);
  assert.throws(() => assertSoakTarget({...soak, jira: {...soak.jira, projectId: '1'}}), /allowBoardId and allowProjectId/);
  assert.throws(() => assertSoakTarget({...soak, soak: {...soak.soak, allowProjectId: '1'}}), /allowBoardId and allowProjectId/);
  assert.throws(() => assertSoakTarget({...soak, allowlist: {boardIds: [config.trello.boardId, 'other'], projectIds: [config.jira.projectId]}}), /allowBoardId and allowProjectId/);
});

test('FT6: backup copies the state consistently while the lock is held and keeps the newest five', async t => {
  const f = fixture(t);
  f.store.addPair(f.config.flow, 'c1', 'i1');
  const dir = join(f.directory, 'backups');
  mkdirSync(dir);
  for (let n = 1; n <= 6; n++) writeFileSync(join(dir, `${f.config.flow}-2026010${n}T000000Z.sqlite`), 'old');
  writeFileSync(join(dir, 'unrelated.txt'), 'kept');
  const line = await backupState(f.config, f.store, dir, new Date('2026-11-14T03:04:05Z'));
  assert.match(line, /demo-flow-20261114T030405Z\.sqlite .*5 kept, 2 older removed/);
  assert.deepEqual(readdirSync(dir).sort(), ['demo-flow-20260103T000000Z.sqlite', 'demo-flow-20260104T000000Z.sqlite', 'demo-flow-20260105T000000Z.sqlite', 'demo-flow-20260106T000000Z.sqlite', 'demo-flow-20261114T030405Z.sqlite', 'unrelated.txt']);
  const copy = new DatabaseSync(join(dir, 'demo-flow-20261114T030405Z.sqlite'), {readOnly: true});
  t.after(() => copy.close());
  assert.deepEqual(copy.prepare('SELECT card_id, issue_id FROM pairs').all().map(row => ({...row})), [{card_id: 'c1', issue_id: 'i1'}]);
});

test('FT6 finding: every page of the updated-issue search uses the same JQL, even across a minute boundary', async t => {
  const f = fixture(t);
  const urls: string[] = [];
  let now = Date.parse('2026-11-14T10:00:59.900Z');
  t.mock.method(Date, 'now', () => now);
  const http = {read: async (url: string) => { urls.push(url); now += 500; return urls.length === 1 ? {issues: [], nextPageToken: 'next', isLast: false} : {issues: [], isLast: true}; }};
  const client = new JiraClient(f.config, http as never, f.gate);
  await client.issues(new Date(Date.parse('2026-11-14T10:00:00Z') - 180 * 60_000).toISOString());
  const jql = urls.map(url => new URL(url, 'https://x.invalid').searchParams.get('jql'));
  assert.equal(urls.length, 2);
  assert.equal(jql[0], jql[1]);
  assert.equal(new URL(urls[1], 'https://x.invalid').searchParams.get('nextPageToken'), 'next');
});

test('FT6 review M1: an engine pause set between planning and dispatch stops a soak write before it is sent', async t => {
  const f = fixture(t);
  const engine = new Store(join(f.directory, 'engine.sqlite'));
  t.after(() => engine.close());
  let checks = 0;
  // First check (planning) sees no pause; the engine is paused before the dispatch check, as by an operator pause mid-step.
  const gate = new WriteGate(f.config, f.store, {jira: f.jira, trello: f.trello}, {now: f.now, pauseReason: () => { if (++checks === 2) engine.pause('*', 'Operator pause on the host'); return engine.pauseReason(f.config.flow); }});
  await assert.rejects(gate.execute({provider: 'trello', action: 'name', cardId: 'aaaaaaaaaaaaaaaaaaaaaaaa', value: 'soak title'}), PausedRefusal);
  assert.equal(checks, 2, 'The pause was read again directly before dispatch');
  assert.deepEqual(f.writes(), [], 'No mutation reached the provider');
  assert.equal(f.store.latestWriteId(), 0, 'Nothing was logged as sent');
  // Paused before the step: refused at planning, still nothing sent.
  await assert.rejects(gate.execute({provider: 'trello', action: 'name', cardId: 'aaaaaaaaaaaaaaaaaaaaaaaa', value: 'again'}), /Writes paused: \*: Operator pause on the host/);
  assert.deepEqual(f.writes(), []);
  engine.resume('*');
  const result = await gate.execute({provider: 'trello', action: 'name', cardId: 'aaaaaaaaaaaaaaaaaaaaaaaa', value: 'resumed'});
  assert.equal(result.sent, true, 'Control: after resume the same write is sent');
});

test('FT6 review N1: soak init creates only what is missing for the set; rows without a known record do not count', () => {
  const row = (id: number, origin: 'trello' | 'jira', known: boolean): SoakPair => pair(id, {origin, card_id: origin === 'trello' && known ? `c${id}` : null, issue_id: origin === 'jira' && known ? `${id}` : null, paired_at: null});
  assert.deepEqual(missingOrigins([], 8), {trello: 4, jira: 4});
  assert.deepEqual(missingOrigins([], 5), {trello: 3, jira: 2});
  assert.deepEqual(missingOrigins([row(1, 'trello', true), row(2, 'trello', false)], 2), {trello: 0, jira: 1}, 'An interrupted run left one card and one row without a record');
  assert.deepEqual(missingOrigins([row(1, 'trello', true), row(2, 'jira', true), row(3, 'trello', true)], 2), {trello: 0, jira: 0}, 'Hourly creations never cause new init creates');
});

test('FT6 review N2: backup removes its own stale partial copies older than a day and nothing else', async t => {
  const f = fixture(t);
  const dir = join(f.directory, 'backups'), now = new Date('2026-11-14T03:04:05Z');
  mkdirSync(dir);
  const old = join(dir, 'demo-flow-20261112T000000Z.sqlite.partial'), recent = join(dir, 'demo-flow-20261114T020000Z.sqlite.partial'), foreign = join(dir, 'other-20261101T000000Z.sqlite.partial');
  for (const file of [old, recent, foreign]) writeFileSync(file, 'partial');
  utimesSync(old, new Date('2026-11-12T00:00:00Z'), new Date('2026-11-12T00:00:00Z'));
  utimesSync(foreign, new Date('2026-11-01T00:00:00Z'), new Date('2026-11-01T00:00:00Z'));
  utimesSync(recent, new Date('2026-11-14T02:00:00Z'), new Date('2026-11-14T02:00:00Z'));
  await backupState(f.config, f.store, dir, now);
  assert.deepEqual(readdirSync(dir).sort(), ['demo-flow-20261114T020000Z.sqlite.partial', 'demo-flow-20261114T030405Z.sqlite', 'other-20261101T000000Z.sqlite.partial']);
});
