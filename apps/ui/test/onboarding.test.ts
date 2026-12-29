// VS4 server: onboarding discovery and proposal (GET-only provider reads, generic English + statusCategory fallback),
// the candidate configuration of a new flow (with instance settings), dry-run summary, greenfield vs. adoption
// activation (priorSyncOffConfirmed), cancel / remove jobs and refusals. No host path or credential leaves.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { validateConfig, type ApprovedFlow } from '../../sync/config.ts';
import { Store } from '../../sync/store.ts';
import type { DraftResponse, DryRunSummary, FlowDetail, Job, OnboardingSources, ProposeResponse } from '../server/api-types.ts';
import { ADOPTION_SUSPENSION, ARCHIVED_SUSPENSION } from '../server/flows.ts';
import { providerReader } from '../server/discovery.ts';
import { createHandler, type UiOptions } from '../server/http.ts';
import { DEFAULT_INSTANCE } from '../server/instance.ts';
import { JobStore, type ActionRequest, type ActionTransport } from '../server/jobs.ts';
import { FAKE_CREDENTIALS, fakeProviders, LOCALIZED_BOARD, LOCALIZED_PROJECT, NEW_BOARD, NEW_PROJECT, writeFakeAdoption } from './fake-providers.ts';
import { seedFixture, TEST_JIRA_SITE, TEST_ORIGIN } from './seed.ts';

const good = {'content-type': 'application/json', origin: TEST_ORIGIN, 'sec-fetch-site': 'same-origin', 'x-remote-user': 'alice'};
const secrets = [FAKE_CREDENTIALS.jira.token, FAKE_CREDENTIALS.trello.key, FAKE_CREDENTIALS.trello.token, FAKE_CREDENTIALS.jira.email, 'shared-token-never-leaves'];
const hostPath = /\/var\/lib\/jt-sync-engine|\/etc\/jt-sync-engine|\.env\b|stateFile|credentialsFile|jt-sync-ui-vs4-/;
const identity = {flowName: 'acme', label: 'ACME Relaunch', credentialSource: 'shared', boardId: NEW_BOARD.id, boardShortLink: NEW_BOARD.shortLink,
  projectId: NEW_PROJECT.id, projectKey: NEW_PROJECT.key, issueTypeId: '10000', issueTypeName: 'Task'};

function scripted() {
  const calls: {request: ActionRequest; send: (line: object) => void; close: () => void}[] = [];
  const transport: ActionTransport = (req, onData) => new Promise(resolve => calls.push({request: req, send: line => onData(JSON.stringify(line) + '\n'), close: resolve}));
  return {transport, calls};
}

async function start(t: TestContext, patch: Partial<UiOptions> = {}, opts: { seed?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jt-sync-ui-vs4-'));
  const seeded = opts.seed === false
    ? (() => { const etcDir = join(root, 'etc'), stateDir = join(root, 'state'); mkdirSync(etcDir, {recursive: true}); mkdirSync(stateDir, {recursive: true}); return {etcDir, stateDir, now: Date.now()}; })()
    : seedFixture(root);
  mkdirSync(join(seeded.etcDir, 'shared'), {recursive: true});
  for (const file of ['jira.env', 'trello.env']) writeFileSync(join(seeded.etcDir, 'shared', file), 'TOKEN=shared-token-never-leaves\n');
  const fake = scripted(), providers = fakeProviders();
  const options: UiOptions = {etcDir: seeded.etcDir, stateDir: seeded.stateDir, webDir: join(root, 'web'), systemctl: false, now: () => seeded.now,
    jobs: new JobStore(fake.transport), discovery: cfg => providerReader(FAKE_CREDENTIALS, providers.fetch, cfg.jira.site), ...patch};
  const server: Server = createServer(createHandler(options));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.close(); rmSync(root, {recursive: true, force: true}); });
  const port = (server.address() as AddressInfo).port;
  const texts: string[] = [];
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = good) =>
    new Promise<{status: number; json: any; text: string}>((done, fail) => {
      const req = request({host: '127.0.0.1', port, path, method, headers}, res => {
        let text = ''; res.setEncoding('utf8'); res.on('data', chunk => text += chunk);
        res.on('end', () => { texts.push(text); let json: unknown; try { json = JSON.parse(text); } catch { json = text; } done({status: res.statusCode!, json, text}); });
      });
      req.on('error', fail);
      req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => call('POST', path, body, {...good, ...headers});
  const get = (path: string, headers: Record<string, string> = {}) => call('GET', path, undefined, headers);
  /** The draft as prepare-dry-run leaves it: registry entry, installed configuration, plan and dry-run output. */
  const installDraft = (configJson: string, pairs = true) => {
    const c = JSON.parse(configJson);
    const registryFile = join(seeded.etcDir, 'approved-flows.json');
    const existing = JSON.parse(readFileSync(registryFile, 'utf8')) as { version: 1; flows: Record<string, unknown>[] };
    existing.flows = [...existing.flows.filter(e => e.flow !== c.flow), {
      flow: c.flow, label: identity.label, jiraSite: c.jira.site, boardId: c.trello.boardId,
      boardShortLink: c.trello.boardShortLink, projectId: c.jira.projectId, projectKey: c.jira.projectKey,
      issueType: c.jira.issueType, approvedBy: 'alice', approvedAt: new Date().toISOString()
    }];
    writeFileSync(registryFile, JSON.stringify(existing, null, 2));
    mkdirSync(join(seeded.etcDir, 'flows', c.flow), {recursive: true});
    writeFileSync(join(seeded.etcDir, 'flows', c.flow, 'config.json'), JSON.stringify(c, null, 2));
    return writeFakeAdoption(join(seeded.stateDir, 'adoption', c.flow), {board: NEW_BOARD, project: NEW_PROJECT, pairs, jiraSite: c.jira.site});
  };
  const finishJob = (index: number) => { fake.calls[index]!.send({type: 'done', ok: true, exitCode: 0, message: 'ok'}); fake.calls[index]!.close(); };
  return {root, seeded, fake, providers, call, post, get, texts, installDraft, finishJob};
}
const leaks = (texts: string[]) => texts.filter(text => hostPath.test(text) || secrets.some(secret => text.includes(secret)));

test('GET /onboarding/sources: origin guard, credential sources without paths, boards and projects badged by the flow that syncs them', async t => {
  const {get, providers, texts} = await start(t);
  assert.equal((await get('/api/v1/onboarding/sources', {'sec-fetch-site': 'cross-site'})).status, 403);
  assert.equal((await get('/api/v1/onboarding/sources', {origin: 'https://evil.example'})).status, 403);
  assert.equal(providers.requests.length, 0, 'Refused before any provider read');
  const ok = await get('/api/v1/onboarding/sources', {'sec-fetch-site': 'same-origin'});
  assert.equal(ok.status, 200, ok.text);
  const body = ok.json as OnboardingSources;
  assert.equal(body.credentialSource, 'shared');
  assert.deepEqual(body.credentialSources, [{id: 'shared', label: 'Shared sync accounts'}], 'The seeded flows have no complete credential pairs');
  const board = (name: string) => body.boards.find(b => b.name === name);
  assert.deepEqual(board(NEW_BOARD.name), {id: NEW_BOARD.id, shortLink: NEW_BOARD.shortLink, name: NEW_BOARD.name, url: `https://trello.com/b/${NEW_BOARD.shortLink}`, alreadySyncedBy: null, draft: false});
  assert.equal(board('Mobile App')!.alreadySyncedBy, 'mobile-app');
  assert.equal(board('Demo Board')!.alreadySyncedBy, 'demo');
  assert.ok(!board('Archived board'));
  const acme = body.projects.find(p => p.key === 'ACME')!;
  assert.deepEqual([acme.alreadySyncedBy, acme.issueTypes.map(type => type.name)], [null, ['Task', 'Bug']]);
  assert.equal(body.projects.find(p => p.key === 'STG')!.alreadySyncedBy, 'staging');
  assert.ok(providers.requests.every(r => r.method === 'GET'));
  assert.equal((await get('/api/v1/onboarding/sources?credentialSource=nosuch')).status, 400);
  assert.deepEqual(leaks(texts), []);
});

test('GET /onboarding/sources returns 409 instance_not_configured when jiraSite is unset and no flows exist', async t => {
  const {get, providers} = await start(t, {instance: { ...DEFAULT_INSTANCE, jiraSite: null }}, {seed: false});
  const res = await get('/api/v1/onboarding/sources', {'sec-fetch-site': 'same-origin'});
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.error.code, 'instance_not_configured');
  assert.equal(providers.requests.length, 0, 'No provider read when Jira site is unset');
});

test('POST /onboarding/propose: refusals, generic English defaults, statusCategory fallback, tokenOwner exclusion, warnings', async t => {
  const {post, providers, texts, seeded} = await start(t);
  assert.equal((await post('/api/v1/onboarding/propose', identity, {'content-type': 'text/plain'})).status, 403);
  const refused: [Record<string, unknown>, number, RegExp][] = [
    [{flowName: 'Bad Name'}, 400, /Flow name/], [{flowName: 'soak'}, 400, /Flow name/], [{flowName: 'shared'}, 400, /Flow name/],
    [{flowName: 'mobile-app'}, 409, /A flow named mobile-app exists already/], [{label: ''}, 400, /Display label/],
    [{boardId: '000000000000000000000002', boardShortLink: 'MoBl1234'}, 409, /already synced by flow mobile-app/],
    [{projectId: '20004', projectKey: 'STG'}, 409, /already synced by flow staging/],
    [{credentialSource: 'ops'}, 400, /Unknown credential source/]
  ];
  for (const [change, status, message] of refused) {
    const result = await post('/api/v1/onboarding/propose', {...identity, ...change});
    assert.equal(result.status, status, JSON.stringify(change));
    assert.match(result.json.error.message, message);
  }
  // A removed flow's kept state file blocks its name (the host refuses it too).
  const kept = new Store(join(seeded.stateDir, 'old.sqlite'));
  kept.setCursor('old', 'completedCycles', 4);
  kept.close();
  const old = await post('/api/v1/onboarding/propose', {...identity, flowName: 'old'});
  assert.equal(old.status, 409);
  assert.match(old.json.error.message, /A removed flow named old left its state \(4 completed cycles, 0 pairs\)/);
  assert.equal((await post('/api/v1/onboarding/propose', {...identity, flowName: 'new'})).status, 400, 'The wizard address is reserved');
  assert.equal(providers.requests.length, 0, 'Refusals read nothing');
  const ok = await post('/api/v1/onboarding/propose', identity);
  assert.equal(ok.status, 200, ok.text);
  const p = ok.json as ProposeResponse;
  assert.deepEqual(p.identity, identity);
  const d = p.draft, names = d.status.statusNames, list = (name: string) => d.status.lists.find(l => l.name === name);
  assert.deepEqual([d.pollIntervalMs, d.dryRun, d.titleSeparator, d.due, d.adoption, d.customFields, d.footerFields],
    [30_000, false, ' ⁃ ', {timeZone: 'UTC', time: '17:00'}, {rule: 'trello-leads', archived: 'suspended'}, [], []]);
  assert.deepEqual(list('In Progress')!.statusIds.map(id => names[id]), ['In Progress', 'Doing']);
  assert.equal(names[list('In Progress')!.defaultStatusId], 'In Progress');
  assert.deepEqual(list('To Do')!.statusIds.map(id => names[id]), ['To Do', 'Selected for Development']);
  assert.deepEqual(['Backlog', 'Blocked', 'In Review', 'Done'].map(name => list(name)!.statusIds.map(id => names[id])), [['Backlog'], ['Blocked'], ['In Review'], ['Done']]);
  assert.equal(names[d.status.doneStatusId], 'Done');
  assert.equal(d.trello.lists.find(l => l.id === d.trello.defaultListId)!.name, 'Backlog');
  assert.ok(!list('QA') && !list('Old ideas'));
  assert.ok(p.warnings.some(w => /Trello list “QA” has no Jira status/.test(w)), p.warnings.join('\n'));
  assert.ok(p.warnings.some(w => /Jira status “Waiting for customer” has no Trello list/.test(w)));
  assert.ok(p.warnings.some(w => /custom field matches found/.test(w)));
  const user = (name: string) => d.users.find(u => u.displayName === name);
  assert.equal(user('Trello Sync')!.confirmed, false, 'The sync token owner stays unconfirmed');
  assert.equal(user('Alice Example')!.confirmed, true);
  assert.equal(user('New Teammate')!.confirmed, true);

  // statusCategory fallback for non-English Jira status names.
  const localizedRes = await post('/api/v1/onboarding/propose', {
    flowName: 'loc-flow', label: 'Localized', credentialSource: 'shared',
    boardId: LOCALIZED_BOARD.id, boardShortLink: LOCALIZED_BOARD.shortLink,
    projectId: LOCALIZED_PROJECT.id, projectKey: LOCALIZED_PROJECT.key, issueTypeId: '10000', issueTypeName: 'Task'
  });
  assert.equal(localizedRes.status, 200, localizedRes.text);
  const loc = localizedRes.json as ProposeResponse;
  const locNames = loc.draft.status.statusNames;
  assert.deepEqual(loc.draft.status.lists.map(l => [l.name, l.statusIds.map(id => locNames[id])]), [
    ['To Do', ['Offen']], ['In Progress', ['In Arbeit']], ['Done', ['Fertig']]
  ]);
  assert.equal(locNames[loc.draft.status.doneStatusId], 'Fertig');
  assert.ok(providers.requests.every(r => r.method === 'GET'));
  assert.deepEqual(leaks(texts), []);
});

test('POST /onboarding/prepare-dry-run: engine validation, instance footer/timezone propagated into candidateConfig, 202', async t => {
  const {post, fake, seeded, texts} = await start(t, {
    instance: {
      jiraSite: TEST_JIRA_SITE, publicUrl: TEST_ORIGIN, defaultTimeZone: 'America/New_York',
      footerMarker: 'acme-sync-v1', acceptedFooterMarkers: ['legacy-v1'], operatorHeader: 'x-remote-user'
    }
  });
  const draft = (await post('/api/v1/onboarding/propose', identity)).json.draft as ProposeResponse['draft'];
  assert.equal(draft.due.timeZone, 'America/New_York');
  const broken = structuredClone(draft);
  broken.status.lists = broken.status.lists.filter(l => l.name !== 'Done');
  const invalid = await post('/api/v1/onboarding/prepare-dry-run', {...identity, config: broken});
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error.code, 'invalid_config');
  assert.ok(invalid.json.error.details.some((e: {path: string}) => e.path === 'status.doneStatusId'));
  assert.equal((await post('/api/v1/onboarding/prepare-dry-run', {...identity, flowName: 'ops', config: draft})).status, 409);
  assert.equal(fake.calls.length, 0);
  const ok = await post('/api/v1/onboarding/prepare-dry-run', {...identity, config: draft});
  assert.equal(ok.status, 202, ok.text);
  assert.equal((ok.json.job as Job).action, 'prepare-dry-run');
  const sent = fake.calls[0]!.request;
  assert.deepEqual({...sent, configJson: undefined}, {action: 'prepare-dry-run', flow: 'acme', operator: 'alice', label: 'ACME Relaunch', credentialSource: 'shared', configJson: undefined});
  const c = JSON.parse(sent.configJson!);
  assert.equal(c.stateFile, join(seeded.stateDir, 'acme.sqlite'), 'the state file follows the configured state directory');
  assert.equal(c.jira.site, TEST_JIRA_SITE);
  assert.equal(c.jira.credentialsFile, join(seeded.etcDir, 'flows/acme/jira.env'));
  assert.deepEqual(c.allowlist, {boardIds: [NEW_BOARD.id], projectIds: [NEW_PROJECT.id]});
  assert.deepEqual(c.due, {timeZone: 'America/New_York', time: '17:00'});
  assert.deepEqual(c.footer, {marker: 'acme-sync-v1', acceptedMarkers: ['legacy-v1']});
  const entry: ApprovedFlow = {flow: 'acme', label: 'x', jiraSite: c.jira.site, boardId: NEW_BOARD.id, boardShortLink: NEW_BOARD.shortLink, projectId: NEW_PROJECT.id, projectKey: NEW_PROJECT.key, issueType: c.jira.issueType};
  validateConfig(c, [entry]);
  // The same flow name again while that job runs: one job per flow.
  assert.equal((await post('/api/v1/onboarding/prepare-dry-run', {...identity, config: draft})).status, 409);
  assert.deepEqual(leaks(texts), []);
});

test('GET /onboarding/dry-run/:flow: plan hash, counts, dry-run output, descriptions, manual candidates', async t => {
  const {post, get, fake, installDraft, finishJob, texts} = await start(t);
  assert.equal((await get('/api/v1/onboarding/dry-run/acme')).status, 404);
  const draft = (await post('/api/v1/onboarding/propose', identity)).json.draft;
  await post('/api/v1/onboarding/prepare-dry-run', {...identity, config: draft});
  const planSha = installDraft(fake.calls[0]!.request.configJson!);
  finishJob(0);
  const result = await get('/api/v1/onboarding/dry-run/acme');
  assert.equal(result.status, 200, result.text);
  const s = result.json as DryRunSummary;
  assert.equal(s.planSha256, planSha);
  assert.deepEqual([s.counts.mutualPairs, s.counts.repairablePairs, s.counts.archivedPairs, s.counts.cards, s.counts.issues], [3, 1, 1, 6, 6]);
  assert.deepEqual(s.untouched, {cards: {noLink: 1, ambiguous: 1}, issues: {noLink: 1, oneSided: 1}});
  assert.deepEqual(s.dryRun && {...s.dryRun, fields: undefined, repaired: undefined, held: undefined, skipped: undefined, deferred: undefined, ranAt: undefined}, {
    ranAt: undefined, rule: 'trello-leads', archived: 'suspended', pairs: {adopt: 2, alreadyAdopted: 0, suspended: 1, deferred: 0, skipped: 0, held: 1, repaired: 1},
    footers: {cards: 2, issues: 2, attachmentLines: 1}, firstCycleWrites: 3, budget: 40, fields: undefined, repaired: undefined, held: undefined, skipped: undefined, deferred: undefined});
  assert.deepEqual(s.dryRun!.fields.find(f => f.field === 'description'), {field: 'description', equal: 1, toJira: 1, toTrello: 0, notWritten: 1});
  assert.deepEqual(s.dryRun!.repaired[0], {issue: 'ACME-4', card: 'Card0004', issueUrl: `${TEST_JIRA_SITE}/browse/ACME-4`, cardUrl: 'https://trello.com/c/Card0004',
    text: 'both link each other, but the card footer is not the last block'});
  assert.deepEqual(s.descriptions.map(d => [d.issue, d.action]), [['ACME-2', 'hold'], ['ACME-4', 'rewrite']]);
  assert.deepEqual(s.manualCandidates.map(m => [m.card, m.issueKey]), [['Card0005', 'ACME-5']]);
  assert.deepEqual(s.attention.map(r => [r.ref, r.class]), [['Card0006', 'ambiguous'], ['ACME-6', 'oneSided']]);
  assert.match(s.reportText, /Engine writes expected in its first cycle: 3 \(budget 40\)/);
  assert.equal((await get('/api/v1/onboarding/dry-run/demo')).status, 404);
  assert.deepEqual(leaks(texts), []);
});

test('POST /onboarding/activate (adoption): priorSyncOffConfirmed required when pairs > 0', async t => {
  const {post, fake, installDraft, finishJob, seeded} = await start(t);
  const draft = (await post('/api/v1/onboarding/propose', identity)).json.draft;
  await post('/api/v1/onboarding/prepare-dry-run', {...identity, config: draft});
  const planSha = installDraft(fake.calls[0]!.request.configJson!, true);
  finishJob(0);
  const refused: [Record<string, unknown>, number, string][] = [
    [{flow: 'acme', planSha256: planSha}, 400, 'prior_sync_not_confirmed'],
    [{flow: 'acme', planSha256: planSha, priorSyncOffConfirmed: false}, 400, 'prior_sync_not_confirmed'],
    [{flow: 'acme', planSha256: planSha, priorSyncOffConfirmed: 'true'}, 400, 'prior_sync_not_confirmed'],
    [{flow: 'acme', priorSyncOffConfirmed: true}, 400, 'bad_request'],
    [{flow: 'acme', planSha256: 'f'.repeat(64), priorSyncOffConfirmed: true}, 409, 'plan_changed'],
    [{flow: 'soak', planSha256: planSha, priorSyncOffConfirmed: true}, 400, 'bad_request'],
    [{flow: 'nosuch', planSha256: planSha, priorSyncOffConfirmed: true}, 404, 'flow_not_found'],
    [{flow: 'acme', planSha256: planSha, priorSyncOffConfirmed: true, adoptionOptions: {manualPairs: [{cardId: 'x', issueKey: 'ACME-5'}]}}, 400, 'bad_request']
  ];
  for (const [body, status, code] of refused) {
    const result = await post('/api/v1/onboarding/activate', body);
    assert.equal(result.status, status, JSON.stringify(body));
    assert.equal(result.json.error.code, code, JSON.stringify(body));
  }
  assert.equal(fake.calls.length, 1);
  const plain = await post('/api/v1/onboarding/activate', {flow: 'acme', planSha256: planSha, priorSyncOffConfirmed: true, adoptionOptions: {rule: 'trello-leads', archived: 'suspended', manualPairs: []}});
  assert.equal(plain.status, 202, plain.text);
  assert.deepEqual(fake.calls[1]!.request, {action: 'activate-flow', flow: 'acme', operator: 'alice', planSha256: planSha, priorSyncOffConfirmed: true}, 'Unchanged options: no configJson');
  finishJob(1);
  const manual = await post('/api/v1/onboarding/activate', {flow: 'acme', planSha256: planSha, priorSyncOffConfirmed: true,
    adoptionOptions: {rule: 'last-change-wins', manualPairs: [{cardId: 'cdcdcdcdcdcdcdcdcdcd0005', issueKey: 'ACME-5'}]}});
  assert.equal(manual.status, 202, manual.text);
  const c = JSON.parse(fake.calls[2]!.request.configJson!);
  assert.deepEqual(c.adoption, {rule: 'last-change-wins', archived: 'suspended', manualPairs: [{cardId: 'cdcdcdcdcdcdcdcdcdcd0005', issueKey: 'ACME-5'}]});
  // A plan file changed on the host after the review is refused before any job.
  finishJob(2);
  writeFileSync(join(seeded.stateDir, 'adoption/acme/adoption-plan.json'), '{"changed": true}');
  assert.equal((await post('/api/v1/onboarding/activate', {flow: 'acme', planSha256: planSha, priorSyncOffConfirmed: true})).json.error.code, 'plan_changed');
  assert.equal(fake.calls.length, 3);
});

test('POST /onboarding/activate (greenfield): priorSyncOffConfirmed optional when 0 adoptable pairs, required if manualPairs added', async t => {
  const {post, fake, installDraft, finishJob} = await start(t);
  const draft = (await post('/api/v1/onboarding/propose', identity)).json.draft;
  await post('/api/v1/onboarding/prepare-dry-run', {...identity, config: draft});
  const planSha = installDraft(fake.calls[0]!.request.configJson!, false);
  finishJob(0);
  // Greenfield board: omitted priorSyncOffConfirmed is accepted directly.
  const ok = await post('/api/v1/onboarding/activate', {flow: 'acme', planSha256: planSha});
  assert.equal(ok.status, 202, ok.text);
  assert.deepEqual(fake.calls[1]!.request, {action: 'activate-flow', flow: 'acme', operator: 'alice', planSha256: planSha});
  finishJob(1);
  // Adding a manual pair makes adoptablePairs > 0, so confirmation becomes required again.
  const withManual = await post('/api/v1/onboarding/activate', {flow: 'acme', planSha256: planSha,
    adoptionOptions: {manualPairs: [{cardId: 'cdcdcdcdcdcdcdcdcdcd0005', issueKey: 'ACME-5'}]}});
  assert.equal(withManual.status, 400);
  assert.equal(withManual.json.error.code, 'prior_sync_not_confirmed');
  const withManualConfirmed = await post('/api/v1/onboarding/activate', {flow: 'acme', planSha256: planSha, priorSyncOffConfirmed: true,
    adoptionOptions: {manualPairs: [{cardId: 'cdcdcdcdcdcdcdcdcdcd0005', issueKey: 'ACME-5'}]}});
  assert.equal(withManualConfirmed.status, 202, withManualConfirmed.text);
});

test('POST /onboarding/cancel and /flows/:flow/remove: drafts only, typed confirmation, never a running flow', async t => {
  const {post, fake, installDraft, finishJob, seeded} = await start(t);
  const draft = (await post('/api/v1/onboarding/propose', identity)).json.draft;
  await post('/api/v1/onboarding/prepare-dry-run', {...identity, config: draft});
  installDraft(fake.calls[0]!.request.configJson!);
  finishJob(0);
  assert.equal((await post('/api/v1/onboarding/cancel', {flow: 'soak'})).status, 400);
  assert.equal((await post('/api/v1/onboarding/cancel', {flow: 'mobile-app'})).json.error.code, 'not_a_draft');
  assert.equal((await post('/api/v1/onboarding/cancel', {flow: 'acme'}, {'sec-fetch-site': 'cross-site'})).status, 403);
  const store = new Store(join(seeded.stateDir, 'acme.sqlite'));
  store.setCursor('acme', 'completedCycles', 2);
  store.close();
  const ran = await post('/api/v1/onboarding/cancel', {flow: 'acme'});
  assert.equal(ran.status, 409);
  assert.match(ran.json.error.message, /has run \(2 completed cycles, 0 pairs\)/);
  rmSync(join(seeded.stateDir, 'acme.sqlite'));
  const ok = await post('/api/v1/onboarding/cancel', {flow: 'acme'});
  assert.equal(ok.status, 202, ok.text);
  assert.deepEqual(fake.calls[1]!.request, {action: 'cancel-draft', flow: 'acme', operator: 'alice'});
  finishJob(1);

  assert.equal((await post('/api/v1/flows/mobile-app/remove', {confirmFlow: 'ops'})).json.error.code, 'confirmation_mismatch');
  assert.equal((await post('/api/v1/flows/nosuch/remove', {confirmFlow: 'nosuch'})).status, 404);
  assert.equal((await post('/api/v1/flows/mobile-app/remove', {confirmFlow: 'mobile-app'}, {origin: 'https://evil.example'})).status, 403);
  const removed = await post('/api/v1/flows/mobile-app/remove', {confirmFlow: 'mobile-app'});
  assert.equal(removed.status, 202, removed.text);
  assert.deepEqual(fake.calls[2]!.request, {action: 'remove-flow', flow: 'mobile-app', operator: 'alice'});
  // Every flow (including demo) can be removed uniformly.
  finishJob(2);
  const removedDemo = await post('/api/v1/flows/demo/remove', {confirmFlow: 'demo'});
  assert.equal(removedDemo.status, 202, removedDemo.text);
});

test('POST /flows/:flow/remove refuses a running flow (systemctl reports it active)', async t => {
  const bin = mkdtempSync(join(tmpdir(), 'jt-sync-ui-vs4-bin-'));
  writeFileSync(join(bin, 'systemctl'), '#!/bin/bash\ncmd=$1; shift\nfor u in "$@"; do if [ "$u" = jt-sync-engine@ops.service ]; then [ "$cmd" = is-active ] && echo active || echo enabled; else [ "$cmd" = is-active ] && echo inactive || echo disabled; fi; done\n');
  chmodSync(join(bin, 'systemctl'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; rmSync(bin, {recursive: true, force: true}); });
  const {post, fake} = await start(t, {systemctl: true});
  const running = await post('/api/v1/flows/ops/remove', {confirmFlow: 'ops'});
  assert.equal(running.status, 409);
  assert.equal(running.json.error.code, 'flow_running');
  assert.equal((await post('/api/v1/flows/staging/remove', {confirmFlow: 'staging'})).status, 202);
  assert.equal(fake.calls.length, 1);
});

test('writeFakeAdoption returns the planSha256 the helper computes: the SHA-256 of the plan file bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-ui-vs4-plan-'));
  try {
    const sha = writeFakeAdoption(dir, {board: NEW_BOARD, project: NEW_PROJECT});
    assert.equal(sha, createHash('sha256').update(readFileSync(join(dir, 'adoption-plan.json'))).digest('hex'));
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('GET /onboarding/draft/:flow: resumes a stopped, never-started draft with its saved mappings; marks draft on flows and sources', async t => {
  const {get, post, fake, seeded, installDraft, finishJob, texts} = await start(t);
  assert.equal((await get('/api/v1/onboarding/draft/nosuch')).status, 404);
  const proposed = (await post('/api/v1/onboarding/propose', identity)).json as ProposeResponse;
  const config = structuredClone(proposed.draft);
  config.adoption = {rule: 'last-change-wins', archived: 'skip'};
  config.pollIntervalMs = 60_000;
  await post('/api/v1/onboarding/prepare-dry-run', {...identity, config: {...config, adoption: {...config.adoption, manualPairs: [{cardId: 'cdcdcdcdcdcdcdcdcdcd0005', issueKey: 'ACME-5'}]}}});
  installDraft(fake.calls[0]!.request.configJson!);
  finishJob(0);

  const flows = (await get('/api/v1/flows')).json.flows as {flow: string; draft: boolean}[];
  assert.equal(flows.find(f => f.flow === 'acme')!.draft, true);
  assert.equal(flows.find(f => f.flow === 'demo')!.draft, false);
  const sources = (await get('/api/v1/onboarding/sources', {'sec-fetch-site': 'same-origin'})).json as OnboardingSources;
  assert.deepEqual(sources.boards.filter(b => b.alreadySyncedBy === 'acme' || b.alreadySyncedBy === 'mobile-app').map(b => [b.alreadySyncedBy, b.draft]), [['acme', true], ['mobile-app', false]]);
  assert.deepEqual(sources.projects.filter(p => p.key === 'ACME').map(p => [p.alreadySyncedBy, p.draft]), [['acme', true]]);

  const resumed = await get('/api/v1/onboarding/draft/acme');
  assert.equal(resumed.status, 200, resumed.text);
  const d = resumed.json as DraftResponse;
  assert.deepEqual(d.identity, identity);
  assert.deepEqual([d.config!.pollIntervalMs, d.config!.adoption, d.config!.status.lists.length], [60_000, {rule: 'last-change-wins', archived: 'skip'}, proposed.draft.status.lists.length]);
  assert.deepEqual(d.manualPairs, [{cardId: 'cdcdcdcdcdcdcdcdcdcd0005', issueKey: 'ACME-5'}]);
  assert.deepEqual([d.approvedBy, d.hasPlan], ['alice', true]);
  assert.equal((await post('/api/v1/onboarding/propose', d.identity)).status, 200);
  assert.equal((await post('/api/v1/onboarding/propose', {...d.identity, flowName: 'acme-2'})).json.error.code, 'board_synced');

  const store = new Store(join(seeded.stateDir, 'acme.sqlite'));
  store.setCursor('acme', 'completedCycles', 1);
  store.close();
  assert.equal((await get('/api/v1/onboarding/draft/acme')).json.error.code, 'not_a_draft');
  assert.equal(((await get('/api/v1/flows')).json.flows as {flow: string; draft: boolean}[]).find(f => f.flow === 'acme')!.draft, false);
  assert.equal(((await get('/api/v1/onboarding/sources', {'sec-fetch-site': 'same-origin'})).json as OnboardingSources).boards.find(b => b.alreadySyncedBy === 'acme')!.draft, false);
  assert.deepEqual(leaks(texts), []);
});

test('POST /flows/:flow/complete-adoption: guards, refusals (no plan, never adopted, pauses), the job; adoptionWaiting and completeAdoption on detail', async t => {
  const {post, get, fake, seeded, finishJob} = await start(t);
  const route = '/api/v1/flows/ops/complete-adoption';
  assert.equal((await post(route, {}, {'sec-fetch-site': 'cross-site'})).status, 403);
  assert.equal((await post(route, {}, {'content-type': 'text/plain'})).status, 403);
  assert.equal((await post('/api/v1/flows/nosuch/complete-adoption', {})).status, 404);
  assert.equal((await post(route, {})).json.error.code, 'no_plan');
  assert.equal(((await get('/api/v1/flows/ops')).json as FlowDetail).completeAdoption, false);
  writeFakeAdoption(join(seeded.stateDir, 'adoption', 'ops'), {board: NEW_BOARD, project: NEW_PROJECT});
  assert.equal((await post(route, {})).json.error.code, 'not_adopted');
  assert.equal(((await get('/api/v1/flows/ops')).json as FlowDetail).adoptionWaiting, 0);

  const store = new Store(join(seeded.stateDir, 'ops.sqlite'));
  store.acquireLock();
  store.importPair('ops', 'eeeeeeeeeeeeeeeeeeeeeee1', '30002', 'OPS-2', 'https://trello.com/c/Op2abcde/2', ADOPTION_SUSPENSION);
  store.hold('trello', 'eeeeeeeeeeeeeeeeeeeeeee1', 'adoption', 'Adoption not complete');
  store.hold('trello', 'eeeeeeeeeeeeeeeeeeeeeee2', 'adoption', 'the run stopped before this pair');
  store.pause('*', 'Incident');
  store.close();
  assert.equal(((await get('/api/v1/flows/ops')).json as FlowDetail).adoptionWaiting, 2);
  assert.equal(((await get('/api/v1/flows/ops')).json as FlowDetail).completeAdoption, false);
  const pause = (scope: string, reason: string | null) => { const s = new Store(join(seeded.stateDir, 'ops.sqlite')); if (reason) s.pause(scope, reason); else s.resume(scope); s.close(); };
  assert.equal((await post(route, {})).json.error.code, 'paused');
  pause('*', null);
  pause('ops', 'Operator pause');
  const other = await post(route, {});
  assert.equal(other.json.error.code, 'paused');
  assert.match(other.json.error.message, /only a flow breaker pause is lifted/);
  pause('ops', 'Loop breaker: pair 7, field title, ten writes in ten minutes');
  assert.equal((await post(route, {})).json.error.code, 'paused');
  assert.equal(fake.calls.length, 0);
  pause('ops', 'Flow breaker: the limit of 40 writes per cycle was reached in 5 consecutive cycles');
  assert.equal(((await get('/api/v1/flows/ops')).json as FlowDetail).completeAdoption, true);
  const ok = await post(route, {extra: 'ignored'});
  assert.equal(ok.status, 202, ok.text);
  assert.deepEqual(fake.calls[0]!.request, {action: 'complete-adoption', flow: 'ops', operator: 'alice'});
  assert.equal((await post(route, {})).status, 409);
  finishJob(0);

  // Also offered when an archived-at-adoption pair exists and nothing is waiting.
  writeFakeAdoption(join(seeded.stateDir, 'adoption', 'demo'), {board: NEW_BOARD, project: NEW_PROJECT});
  const demo = new Store(join(seeded.stateDir, 'demo.sqlite'));
  demo.acquireLock();
  demo.importPair('demo', 'eeeeeeeeeeeeeeeeeeeeeee3', '30003', 'DEMO-3', 'https://trello.com/c/Dm3abcde/3', ARCHIVED_SUSPENSION);
  demo.close();
  const detail = (await get('/api/v1/flows/demo')).json as FlowDetail;
  assert.deepEqual([detail.adoptionWaiting, detail.completeAdoption], [0, true]);
  assert.equal(detail.suspendedPairs.find(p => p.issueKey === 'DEMO-3')!.reactivateNote,
    'To sync it again, reopen the card and use Complete adoption on this page; reactivate does not release it');
});
