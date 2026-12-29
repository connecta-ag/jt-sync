// VS3 server: the configuration editor (read, merge onto the installed identity, validateConfig, diff without host
// paths, apply as an update-config job) and the live discovery endpoints over the GET-only transport.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ConfigValidation, EditableFlowConfig, FieldDiscovery, FlowConfigResponse, FlowDetail, Job, JobAccepted, StatusDiscovery, UserDiscovery } from '../server/api-types.ts';
import { providerReader, readOnlyFetch } from '../server/discovery.ts';
import { createHandler, type UiOptions } from '../server/http.ts';
import { JobStore, type ActionRequest, type ActionTransport } from '../server/jobs.ts';
import { FAKE_CREDENTIALS, fakeProviders, NEW_COLLEAGUE, TASK_OWNER_FIELD } from './fake-providers.ts';
import { seedFixture, TEST_JIRA_SITE, TEST_ORIGIN } from './seed.ts';

const good = {'content-type': 'application/json', origin: TEST_ORIGIN, 'sec-fetch-site': 'same-origin'};
const secrets = [FAKE_CREDENTIALS.jira.token, FAKE_CREDENTIALS.trello.key, FAKE_CREDENTIALS.trello.token, FAKE_CREDENTIALS.jira.email];
/** Host paths and credential material that no response may contain. */
const hostPath = /\/var\/lib\/jt-sync-engine|\/etc\/jt-sync-engine|\.env\b|stateFile|credentialsFile/;

function scripted() {
  const calls: {request: ActionRequest; send: (line: object) => void; close: () => void}[] = [];
  const transport: ActionTransport = (req, onData) => new Promise(resolve => calls.push({request: req, send: line => onData(JSON.stringify(line) + '\n'), close: resolve}));
  return {transport, calls};
}

async function start(t: TestContext, patch: Partial<UiOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jt-sync-ui-vs3-'));
  const seeded = seedFixture(root);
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
  const get = (path: string, headers: Record<string, string> = {}) => call('GET', path, undefined, headers);
  const load = async (flow: string) => (await get(`/api/v1/flows/${flow}/config`)).json as FlowConfigResponse;
  const configFile = (flow: string) => readFileSync(join(seeded.etcDir, 'flows', flow, 'config.json'), 'utf8');
  return {root, seeded, fake, providers, call, get, load, configFile, texts,
    validate: (flow: string, body: unknown, headers: Record<string, string> = {}) => call('POST', `/api/v1/flows/${flow}/config/validate`, body, {...good, ...headers}),
    apply: (flow: string, body: unknown, headers: Record<string, string> = {}) => call('PUT', `/api/v1/flows/${flow}/config`, body, {...good, ...headers})};
}
const edit = (c: FlowConfigResponse, change: (config: EditableFlowConfig) => void) => { const config = structuredClone(c.config); change(config); return {version: c.version, config}; };
const priority = {trelloFieldId: 'aaaaaaaaaaaaaaaaaaaa0001', jiraFieldId: 'customfield_10050', trelloType: 'list' as const,
  jiraSchema: {type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select'}, direction: 'both' as const, optionMap: {aaaaaaaaaaaaaaaaaaaa0011: '10100'}};

test('GET config: every flow is editable with identity and no host paths', async t => {
  const {get, load, texts} = await start(t);
  const staging = await load('staging');
  assert.equal(staging.editable, true);
  assert.deepEqual([staging.flow, staging.jira.site, staging.jira.projectKey, staging.jira.projectId, staging.trello.boardShortLink, staging.trello.boardId],
    ['staging', TEST_JIRA_SITE, 'STG', '20004', 'StAg1234', '000000000000000000000004']);
  assert.deepEqual([staging.intakeLimit, staging.intakeWorstCase, staging.config.intakePerCycle], [40, 11, 3]);
  assert.match(staging.version, /^[0-9a-f]{16}$/);
  assert.equal(staging.config.users.filter(u => u.confirmed).length, 2);
  assert.deepEqual(staging.config.adoption, {rule: null, archived: null});
  const demo = await load('demo');
  assert.equal(demo.editable, true);
  assert.equal((await get('/api/v1/flows/nope/config')).status, 404);
  assert.equal((await get('/api/v1/flows/Bad_Name/config')).status, 404);
  for (const text of texts) assert.ok(!hostPath.test(text), `host path in ${text.slice(0, 200)}`);
});

test('validate: a harmless edit is valid, summarised and diffed without host paths; the installed file is untouched', async t => {
  const {load, validate, configFile} = await start(t);
  const before = configFile('staging'), staging = await load('staging');
  const result = await validate('staging', edit(staging, c => { c.pollIntervalMs = 60_000; c.users[0]!.confirmed = false; c.labels.map.push({trello: 'Urgent', jira: 'urgent'}); }));
  assert.equal(result.status, 200, result.text);
  const v = result.json as ConfigValidation;
  assert.deepEqual([v.valid, v.errors, v.changed, v.willRestart, v.serviceState], [true, [], true, false, 'unknown']);
  assert.deepEqual(v.diff.summary, ['Poll interval: 30 s → 1 min', 'People sync: 2 confirmed → 1 confirmed', 'Label overrides: 0 → 1 pairs (Urgent ↔ urgent)']);
  assert.deepEqual([v.intakeWorstCase, v.worstCycleWrites, v.intakeLimit], [11, 33, 40]);
  assert.ok(!hostPath.test(v.diff.beforeJson) && !hostPath.test(v.diff.afterJson), 'No host path in the diff');
  assert.equal(JSON.parse(v.diff.afterJson).pollIntervalMs, 60_000);
  assert.equal(JSON.parse(v.diff.beforeJson).pollIntervalMs, 30_000);
  assert.equal(configFile('staging'), before, 'Validation writes nothing');
  // Unchanged: nothing to apply, and the installed form is kept (no defaults written into the file).
  const same = (await validate('staging', {version: staging.version, config: staging.config})).json as ConfigValidation;
  assert.deepEqual([same.valid, same.changed, same.diff.summary, same.diff.beforeJson === same.diff.afterJson], [true, false, [], true]);
});

test('validate and apply refuse spoofed identity, allowlist and paths, a stale version and a cross-site request', async t => {
  const {load, validate, apply, fake, configFile} = await start(t);
  const staging = await load('staging'), before = configFile('staging');
  const spoofs: [string, Record<string, unknown>][] = [
    ['flow', {flow: 'ops'}], ['allowlist', {allowlist: {boardIds: ['000000000000000000000003'], projectIds: ['20003']}}], ['stateFile', {stateFile: '/tmp/x.sqlite'}],
    ['soak', {soak: {stateFile: '/tmp/soak.sqlite'}}], ['jira', {jira: {projectId: '20003'}}], ['pairTitleFilter', {pairTitleFilter: 'only these cards'}]
  ];
  for (const [name, patch] of spoofs) {
    const result = await validate('staging', {version: staging.version, config: {...staging.config, ...patch}});
    assert.equal(result.status, 400, name);
    assert.match(result.json.error.message, new RegExp(`Not editable in the UI: ${name}`));
  }
  for (const [name, patch] of [['trello.boardId', {boardId: '000000000000000000000003'}], ['trello.boardShortLink', {boardShortLink: 'OpEr1234'}], ['trello.credentialsFile', {credentialsFile: '/tmp/t.env'}]] as const) {
    const result = await apply('staging', {version: staging.version, config: {...staging.config, trello: {...staging.config.trello, ...patch}}});
    assert.equal(result.status, 400, name);
    assert.match(result.json.error.message, new RegExp(`Not editable in the UI: ${name.replace('.', '\\.')}`));
  }
  const manual = await validate('staging', {version: staging.version, config: {...staging.config, adoption: {rule: null, archived: null, manualPairs: []}}});
  assert.match(manual.json.error.message, /adoption\.manualPairs/);
  const stale = await validate('staging', {version: '0000000000000000', config: staging.config});
  assert.deepEqual([stale.status, stale.json.error.code], [409, 'config_changed']);
  assert.equal((await validate('staging', {config: staging.config})).status, 400, 'version required');
  assert.equal((await validate('staging', {version: staging.version})).status, 400, 'config required');
  for (const headers of [{origin: 'https://evil.example'}, {'sec-fetch-site': 'cross-site'}, {'content-type': 'text/plain'}] as Record<string, string>[]) {
    for (const send of [validate, apply]) assert.equal((await send('staging', edit(staging, c => { c.dryRun = true; }), headers)).status, 403, JSON.stringify(headers));
  }
  assert.equal(configFile('staging'), before);
  assert.equal(fake.calls.length, 0, 'No job started');
});

test('validate: invalid configurations are refused by validateConfig with field-level errors', async t => {
  const {load, validate, apply, fake, configFile} = await start(t);
  const staging = await load('staging'), before = configFile('staging');
  const closedList = staging.config.trello.lists[0]!.id;
  const cases: [string, (c: EditableFlowConfig) => void, RegExp, string][] = [
    ['budget', c => { c.intakePerCycle = 4; }, /4 new records × 11 worst-case writes = 44, more than 40/, 'intakePerCycle'],
    ['duplicate custom field', c => { c.customFields = [priority, {...priority, jiraFieldId: 'priority', jiraSchema: {type: 'priority', system: 'priority'}, optionMap: undefined}]; }, /mapped twice/, 'customFields'],
    ['footer and custom field', c => { c.customFields = [priority]; c.footerFields = [{trelloFieldId: priority.trelloFieldId}]; }, /already a synced custom field/, 'footerFields.0'],
    ['unmapped default list', c => { c.trello.defaultListId = 'abcdefabcdefabcdefabcdef'; }, /Default intake list must be an open Trello list/, 'trello.defaultListId'],
    ['closed default list', c => { c.trello.lists[0]!.closed = true; c.trello.defaultListId = closedList; c.status.lists = c.status.lists.filter(l => l.listId !== closedList); }, /Default intake list/, 'trello.defaultListId'],
    ['bad option map', c => { c.customFields = [{...priority, optionMap: {aaaaaaaaaaaaaaaaaaaa0011: '10100', aaaaaaaaaaaaaaaaaaaa0012: '10100'}}]; }, /every mapped option needs its own Jira option/, 'customFields.0.optionMap'],
    ['incompatible field', c => { c.customFields = [{...priority, jiraFieldId: 'customfield_10070', jiraSchema: {type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea'}, optionMap: undefined}]; }, /does not fit/, 'customFields.0'],
    ['checkbox without value map', c => { c.customFields = [{...priority, trelloFieldId: 'aaaaaaaaaaaaaaaaaaaa0003', trelloType: 'checkbox', optionMap: undefined}]; }, /checked and unchecked/, 'customFields.0.valueMap'],
    ['status without default', c => { c.status.lists[0]!.defaultStatusId = '99999'; }, /default status must be one of its mapped statuses/, 'status.lists.0.defaultStatusId'],
    ['done status unmapped', c => { c.status.doneStatusId = '424242'; }, /Done status must be mapped/, 'status.doneStatusId'],
    ['two members on one Jira user', c => { c.users[1]!.jiraAccountId = c.users[0]!.jiraAccountId; }, /confirmed for two Trello members/, 'users'],
    ['due time', c => { c.due.time = '25:00'; }, /HH:MM/, 'due.time'],
    ['time zone', c => { c.due.timeZone = 'Mars/Olympus'; }, /Unknown time zone/, 'due.timeZone'],
    ['label with space', c => { c.labels.map = [{trello: 'Needs review', jira: 'needs review'}]; }, /no spaces/, 'labels.map.0'],
    ['poll interval', c => { c.pollIntervalMs = 500; }, /at least 1000/, 'pollIntervalMs'],
    ['malformed users', c => { (c as unknown as {users: unknown}).users = [null]; }, /needs a Trello member and a Jira user|malformed/, '']
  ];
  for (const [name, change, message, path] of cases) {
    const result = await validate('staging', edit(staging, change));
    assert.equal(result.status, 200, `${name}: ${result.text}`);
    const v = result.json as ConfigValidation;
    assert.equal(v.valid, false, name);
    assert.ok(v.errors.some(e => message.test(e.message) && (path === '' || e.path === path)), `${name}: ${JSON.stringify(v.errors)}`);
    const applied = await apply('staging', edit(staging, change));
    assert.deepEqual([applied.status, applied.json.error.code], [400, 'invalid_config'], name);
  }
  // A valid custom field mapping raises the worst case by one write.
  const ok = (await validate('staging', edit(staging, c => { c.customFields = [priority]; }))).json as ConfigValidation;
  assert.deepEqual([ok.valid, ok.intakeWorstCase, ok.worstCycleWrites], [true, 12, 36]);
  assert.ok(ok.diff.summary.includes('Custom field added: aaaaaaaaaaaaaaaaaaaa0001 ↔ customfield_10050 (list, both)'), ok.diff.summary.join('\n'));
  assert.equal(configFile('staging'), before, 'Zero disk changes');
  assert.equal(fake.calls.length, 0);
});

test('apply: 202 with an update-config job carrying the merged configuration; one job per flow; unchanged is refused', async t => {
  const {load, apply, fake, get} = await start(t);
  const staging = await load('staging');
  assert.deepEqual((await apply('staging', {version: staging.version, config: staging.config})).json.error.code, 'no_changes');
  const accepted = await apply('staging', edit(staging, c => { c.pollIntervalMs = 60_000; }), {'x-remote-user': 'alice'});
  assert.equal(accepted.status, 202, accepted.text);
  const job = (accepted.json as JobAccepted).job;
  assert.deepEqual([job.action, job.flow, job.operator, job.status], ['update-config', 'staging', 'alice', 'running']);
  assert.ok(!('configJson' in job) && !accepted.text.includes('configJson'), 'The configuration is not echoed in the job');
  const sent = fake.calls[0]!.request;
  assert.deepEqual([sent.action, sent.flow, sent.operator], ['update-config', 'staging', 'alice']);
  const merged = JSON.parse(sent.configJson!);
  assert.equal(merged.pollIntervalMs, 60_000);
  // Identity, allowlist and host paths come from the installed file.
  assert.deepEqual([merged.flow, merged.stateFile, merged.jira.credentialsFile, merged.trello.credentialsFile, merged.allowlist],
    ['staging', '/var/lib/jt-sync-engine/staging.sqlite', '/etc/jt-sync-engine/flows/staging/jira.env', '/etc/jt-sync-engine/flows/staging/trello.env',
      {boardIds: ['000000000000000000000004'], projectIds: ['20004']}]);
  const busy = await apply('staging', edit(staging, c => { c.pollIntervalMs = 120_000; }));
  assert.deepEqual([busy.status, busy.json.error.code], [409, 'job_running']);
  fake.calls[0]!.send({type: 'log', line: 'configuration changed'});
  fake.calls[0]!.send({type: 'done', ok: true, exitCode: 0, message: 'configuration of flow staging installed; the flow stays stopped'});
  fake.calls[0]!.close();
  let done: Job | undefined;
  for (let i = 0; i < 100 && done?.status !== 'succeeded'; i++) { await new Promise(r => setTimeout(r, 5)); done = (await get(`/api/v1/jobs/${job.id}`)).json; }
  assert.equal(done?.status, 'succeeded');
});

test('apply without the root helper answers 503', async t => {
  const {load, apply} = await start(t, {jobs: undefined});
  const staging = await load('staging');
  assert.equal((await apply('staging', edit(staging, c => { c.dryRun = true; }))).status, 503);
});

test('adoption edits preserve manualPairs and partial checkbox valueMap routes error to customFields', async t => {
  const manualPairs = [{cardId: 'aaaaaaaaaaaaaaaaaaaa0001', issueKey: 'STG-1'}];
  const {seeded, load, apply, validate, fake} = await start(t);
  const file = join(seeded.etcDir, 'flows', 'staging', 'config.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.adoption = {rule: 'trello-leads', manualPairs};
  writeFileSync(file, JSON.stringify(raw, null, 2));
  const staging = await load('staging');
  const partial = await validate('staging', edit(staging, c => {
    c.customFields = [{
      trelloFieldId: 'aaaaaaaaaaaaaaaaaaaa0003', jiraFieldId: 'customfield_10050', trelloType: 'checkbox',
      jiraSchema: {type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select'},
      direction: 'both', valueMap: {true: '10100', false: ''}
    }];
  }));
  assert.equal(partial.json.valid, false);
  assert.ok(partial.json.errors.some((e: {path: string}) => e.path === 'customFields.0.valueMap'), JSON.stringify(partial.json.errors));

  const res = await apply('staging', edit(staging, c => { c.adoption.rule = 'last-change-wins'; c.adoption.archived = 'skip'; }));
  assert.equal(res.status, 202, res.text);
  const merged = JSON.parse(fake.calls[0]!.request.configJson!);
  assert.deepEqual(merged.adoption, {rule: 'last-change-wins', archived: 'skip', manualPairs});
});

test('discovery: statuses, users and fields over the GET-only transport, merged with the installed configuration', async t => {
  const {get, providers, texts} = await start(t);
  const statuses = await get('/api/v1/flows/staging/discovery/statuses', {'sec-fetch-site': 'same-origin'});
  assert.equal(statuses.status, 200, statuses.text);
  const s = statuses.json as StatusDiscovery;
  assert.deepEqual(s.lists.slice(0, 3).map(l => l.name), ['Backlog', 'QA', 'To Do'], 'Sorted by board position');
  assert.ok(s.lists.some(l => l.name === 'Old ideas' && l.closed), 'Closed lists are listed too');
  assert.ok(s.statuses.some(x => x.id === '10200' && x.name === 'Waiting for customer'));
  assert.equal(s.statuses.length, 9, 'Only the configured issue type');

  const users = (await get('/api/v1/flows/staging/discovery/users')).json as UserDiscovery;
  assert.deepEqual(users.users.filter(u => !u.isNew).map(u => [u.displayName, u.confirmed]), [['Alice Example', true], ['Bob Example', true], ['Sync Bot', false]], 'Installed rows and confirmations kept');
  assert.deepEqual(users.users.filter(u => u.isNew).map(u => [u.displayName, u.trelloMemberId, u.jiraAccountId, u.confirmed]), [[NEW_COLLEAGUE.name, NEW_COLLEAGUE.trello, NEW_COLLEAGUE.jira, false]]);
  assert.ok(!users.jiraUsers.some(u => u.name === 'Automation for Jira'), 'App accounts are not assignable people');
  assert.ok(!JSON.stringify(users).includes('hidden@example.invalid'), 'No e-mail address');

  const fields = (await get('/api/v1/flows/staging/discovery/fields')).json as FieldDiscovery;
  assert.deepEqual(fields.compatible.aaaaaaaaaaaaaaaaaaaa0001, ['priority', 'customfield_10050'], 'list: select and priority');
  assert.deepEqual(fields.compatible.aaaaaaaaaaaaaaaaaaaa0004, ['summary', 'customfield_10060'], 'text: no rich text');
  assert.deepEqual(fields.proposals.map(p => [p.trello.name, p.jira.id]), [['Priority', 'priority'], ['Story Points', 'customfield_10016'], ['Billable', 'customfield_10050'], ['Customer ref', 'customfield_10060']]);
  assert.deepEqual(fields.proposals[0]!.options.map(o => [o.trello.name, o.jira.map(j => j.id)]), [['High', ['2']], ['Medium', ['3']], ['Low', ['4']]]);
  assert.deepEqual(fields.jira.find(f => f.id === 'customfield_10050')?.options, [{id: '10100', name: 'Yes'}, {id: '10101', name: 'No'}]);
  assert.equal(fields.jira.find(f => f.id === 'customfield_10070')?.kind, null, 'Rich text has no supported kind');

  assert.ok(providers.requests.length > 0 && providers.requests.every(r => r.method === 'GET'), 'GET only');
  for (const text of texts) for (const secret of secrets) assert.ok(!text.includes(secret), 'No credential in any response');
});

test('discovery: origin guard, method refusals, redacted provider and credential errors, no provider budget burnt', async t => {
  const {get, call, providers} = await start(t);
  for (const headers of [{origin: 'https://evil.example'}, {'sec-fetch-site': 'cross-site'}, {'sec-fetch-site': 'same-site'}] as Record<string, string>[]) {
    const refused = await get('/api/v1/flows/staging/discovery/users', headers);
    assert.deepEqual([refused.status, refused.json.error.code], [403, 'csrf'], JSON.stringify(headers));
  }
  assert.equal((await get('/api/v1/flows/staging/discovery/everything')).status, 404);
  assert.equal((await call('HEAD', '/api/v1/flows/staging/discovery/statuses', undefined, {})).status, 405);
  assert.equal((await call('POST', '/api/v1/flows/staging/discovery/statuses', {})).status, 405);
  assert.equal(providers.requests.length, 0, 'Refused before any provider read');

  const denied = await start(t, {discovery: cfg => providerReader(FAKE_CREDENTIALS, fakeProviders({fail: {provider: 'jira', status: 401}}).fetch, cfg.jira.site)});
  const error = await denied.get('/api/v1/flows/staging/discovery/statuses');
  assert.deepEqual([error.status, error.json.error], [502, {code: 'provider_error', message: 'Jira refused the flow credentials (HTTP 401)'}]);
  const thrown = await start(t, {discovery: cfg => providerReader(FAKE_CREDENTIALS, (async (url: URL) => { throw new Error(`connect failed ${url.href}`); }) as unknown as typeof fetch, cfg.jira.site)});
  const network = await thrown.get('/api/v1/flows/staging/discovery/fields');
  assert.equal(network.status, 502);
  assert.ok(!/https?:|token|key=/.test(network.text), network.text);

  // The production reader: the fixture's credential paths (/etc/jt-sync-engine/flows/staging/*.env) do not exist here.
  const real = await start(t, {discovery: undefined});
  const missing = await real.get('/api/v1/flows/staging/discovery/users');
  assert.deepEqual([missing.status, missing.json.error.code], [503, 'credentials_unavailable']);
  assert.ok(!hostPath.test(missing.text), missing.text);
});

test('discovery: a second request joins the running read instead of reading again', async t => {
  const providers = fakeProviders({delayMs: 30});
  const {get} = await start(t, {discovery: cfg => providerReader(FAKE_CREDENTIALS, providers.fetch, cfg.jira.site)});
  const [a, b] = await Promise.all([get('/api/v1/flows/staging/discovery/statuses'), get('/api/v1/flows/staging/discovery/statuses')]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(providers.requests.length, 2, 'One Trello and one Jira read for both requests');
});

test('readOnlyFetch refuses every method other than GET and any body; providerReader requires a valid Jira site', async () => {
  const seen: string[] = [];
  const inner = (async (url: string) => { seen.push(url); return new Response('[]'); }) as unknown as typeof fetch;
  const guarded = readOnlyFetch(inner);
  for (const init of [{method: 'POST'}, {method: 'put'}, {method: 'DELETE'}, {method: 'PATCH'}, {method: 'GET', body: 'x'}]) {
    await assert.rejects(guarded('https://api.trello.com/1/cards', init), /read-only/, JSON.stringify(init));
  }
  await assert.rejects(guarded(new Request('https://api.trello.com/1/cards', {method: 'POST', body: '{}'})), /read-only/);
  assert.deepEqual(seen, []);
  await guarded('https://api.trello.com/1/boards/x/lists');
  assert.equal(seen.length, 1);
  // Missing jiraSite produces instance_not_configured for Jira while Trello still works.
  const noSite = providerReader(FAKE_CREDENTIALS, inner, null);
  await assert.rejects(noSite.jira('/rest/api/3/myself'), (err: { code?: string }) => err.code === 'instance_not_configured');
  // The reader itself never leaves the provider's API: other origins and paths are refused.
  const reader = providerReader(FAKE_CREDENTIALS, inner, TEST_JIRA_SITE);
  await assert.rejects(reader.trello('//evil.example/1/x'), /Invalid provider route/);
  await assert.rejects(reader.jira('/wiki/rest/api/content'), /Invalid provider route/);
  assert.equal(seen.length, 1);
  // Jira discovery forces English answers whatever the account's locale: the wizard matches statuses by name.
  let sent: Headers | undefined;
  const english = providerReader(FAKE_CREDENTIALS, (async (_url: unknown, init?: RequestInit) => { sent = new Headers(init?.headers); return new Response('[]', {headers: {'content-type': 'application/json'}}); }) as typeof fetch, TEST_JIRA_SITE);
  await english.jira('/rest/api/3/project/DEMO/statuses');
  assert.deepEqual([sent?.get('accept-language'), sent?.get('x-force-accept-language')], ['en', 'true']);
});

test('Task owner field: read, edit, validate and apply; options without a person are not written; refusals point to People', async t => {
  const {seeded, load, validate, apply, fake, get, configFile} = await start(t);
  const before = configFile('staging'), stg = await load('staging');
  assert.equal(stg.config.owner, undefined, 'No owner field installed');
  const fields = (await get('/api/v1/flows/staging/discovery/fields')).json as FieldDiscovery;
  assert.deepEqual(fields.trello.find(f => f.name === 'Task owner')?.options.map(o => o.name), ['A. Example', 'B. Example', 'External']);
  const alice = stg.config.users.find(u => u.confirmed)!;
  const bobId = '0000000000000000000000e2';
  const [o1, o2] = TASK_OWNER_FIELD.options.map(o => o.id);
  const withBob = (c: EditableFlowConfig) => {
    if (!c.users.some(u => u.trelloMemberId === bobId)) c.users.push({trelloMemberId: bobId, jiraAccountId: '712020:bob', displayName: 'Bob Example', confirmed: true});
  };
  const owner = {trelloFieldId: TASK_OWNER_FIELD.id, options: [{optionId: o1!, trelloMemberId: alice.trelloMemberId}, {optionId: o2!, trelloMemberId: bobId}]};
  const ok = (await validate('staging', edit(stg, c => { withBob(c); c.owner = structuredClone(owner); }))).json as ConfigValidation;
  assert.deepEqual([ok.valid, ok.changed], [true, true], JSON.stringify(ok.errors));
  assert.ok(ok.diff.summary.some(line => line.startsWith(`Task owner field: none → field ${TASK_OWNER_FIELD.id}, 2 options mapped (`)), ok.diff.summary.join('\n'));
  const empty = (await validate('staging', edit(stg, c => { c.owner = {trelloFieldId: TASK_OWNER_FIELD.id, options: []}; }))).json as ConfigValidation;
  assert.deepEqual([empty.valid, empty.changed], [true, false]);
  const refusals: [string, (c: EditableFlowConfig) => void, string][] = [
    ['unconfirmed', c => { withBob(c); c.owner = structuredClone(owner); c.users.find(u => u.trelloMemberId === alice.trelloMemberId)!.confirmed = false; }, 'owner.options.0'],
    ['twice', c => { c.owner = {trelloFieldId: TASK_OWNER_FIELD.id, options: [{optionId: o1!, trelloMemberId: alice.trelloMemberId}, {optionId: o2!, trelloMemberId: alice.trelloMemberId}]}; }, 'owner'],
    ['custom field', c => { withBob(c); c.owner = structuredClone(owner); c.customFields = [{...priority, trelloFieldId: TASK_OWNER_FIELD.id, optionMap: undefined}]; }, 'owner']
  ];
  for (const [name, change, path] of refusals) {
    const result = (await validate('staging', edit(stg, change))).json as ConfigValidation;
    assert.equal(result.valid, false, name);
    assert.ok(result.errors.some(e => e.path === path && /^Task owner field: /.test(e.message)), `${name}: ${JSON.stringify(result.errors)}`);
  }
  assert.equal(configFile('staging'), before, 'Validation writes nothing');
  const single = {trelloFieldId: TASK_OWNER_FIELD.id, options: [{optionId: o1!, trelloMemberId: alice.trelloMemberId}]};
  const res = await apply('staging', edit(stg, c => { c.owner = {...structuredClone(single), options: single.options.map(o => ({...o, name: 'display helper'}))} as never; }));
  assert.equal(res.status, 202, res.text);
  assert.deepEqual(JSON.parse(fake.calls[0]!.request.configJson!).owner, single);
  fake.calls[0]!.send({type: 'done', ok: true, exitCode: 0, message: 'ok'}); fake.calls[0]!.close();
  const file = join(seeded.etcDir, 'flows', 'staging', 'config.json');
  writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file, 'utf8')), owner: single}, null, 2));
  const installed = await load('staging');
  assert.deepEqual(installed.config.owner, single);
  assert.deepEqual(((await get('/api/v1/flows/staging')).json as FlowDetail).config?.owner, {trelloFieldId: TASK_OWNER_FIELD.id, options: 1, people: [alice.displayName]});
  assert.equal(((await validate('staging', {version: installed.version, config: installed.config})).json as ConfigValidation).changed, false);
  const removed = (await validate('staging', edit(installed, c => { delete c.owner; }))).json as ConfigValidation;
  assert.deepEqual([removed.valid, removed.changed], [true, true]);
  assert.ok(removed.diff.summary.some(line => /^Task owner field: field .*, 1 option mapped .* → none$/.test(line)), removed.diff.summary.join('\n'));
  assert.ok(!JSON.parse(removed.diff.afterJson).owner);
});
