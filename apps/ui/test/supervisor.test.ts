// Built-in supervisor (supervisor mode): engine children started, stopped, restarted with backoff and marked failed,
// clean shutdown with SIGKILL fallback, every host action over the JobStore NDJSON protocol (update-config with
// rollback, credentials with 0600 files, shared fan-out and no secret in any log, prepare-dry-run → activate-flow for
// adoption and greenfield, cancel-draft, remove-flow, reactivate), refusals of bad names and symlinks, daily backups.
// The engine is apps/ui/test/fake-engine.ts (real config loader, Store and backupState; simulated provider work).
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, type PathLike } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SyncConfig } from '../../sync/config.ts';
import { Store } from '../../sync/store.ts';
import type { Job } from '../server/api-types.ts';
import { ADOPTION_SUSPENSION, findFlow } from '../server/flows.ts';
import { JobStore, type ActionRequest } from '../server/jobs.ts';
import { dryRunSummary } from '../server/onboarding.ts';
import { Supervisor, type SupervisorOptions } from '../server/supervisor.ts';
import { fakeEnv, FAKE_CREDENTIALS, FAKE_CREDENTIALS_ALT, LOCALIZED_BOARD, LOCALIZED_PROJECT, NEW_BOARD, NEW_PROJECT, writeFakeAdoption } from './fake-providers.ts';
import { SEED_FLOWS } from './seed.ts';

const ENGINE = ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('./fake-engine.ts', import.meta.url))];
const mode = (file: string) => statSync(file).mode & 0o777;
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) { if (Date.now() > deadline) throw new Error('timed out'); await sleep(50); }
}
const SECRETS = [FAKE_CREDENTIALS.jira.token, FAKE_CREDENTIALS.trello.key, FAKE_CREDENTIALS.trello.token,
  FAKE_CREDENTIALS_ALT.jira.token, FAKE_CREDENTIALS_ALT.trello.key, FAKE_CREDENTIALS_ALT.trello.token, 'fake-token-in-url'];

function setup(t: TestContext, options: Partial<SupervisorOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jt-sync-supervisor-'));
  const etcDir = join(root, 'config'), stateDir = join(root, 'state');
  mkdirSync(etcDir, {recursive: true, mode: 0o700});
  mkdirSync(stateDir, {recursive: true, mode: 0o700});
  const logs: string[] = [];
  const make = (extra: Partial<SupervisorOptions> = {}) => new Supervisor({etcDir, stateDir, engine: ENGINE, log: line => logs.push(line), stopTimeoutMs: 1500,
    backoffMs: [100, 200], cycleWaitMs: 20_000, cyclePollMs: 100, staggerMs: 50, ...options, ...extra});
  const supervisors = [make()];
  const sup = supervisors[0]!;
  t.after(async () => { await Promise.all(supervisors.map(s => s.stopAll())); rmSync(root, {recursive: true, force: true}); });
  const jobs = new JobStore(sup.actionTransport());
  const run = async (request: Omit<ActionRequest, 'operator'>): Promise<Job> => {
    const job = jobs.start({...request, operator: 'alice'});
    await until(() => job.status !== 'running', 60_000);
    return job;
  };
  const unit = async (flow: string) => (await sup.unitStates([`jt-sync-engine@${flow}.service`])).get(`jt-sync-engine@${flow}.service`)!;
  const flowDir = (flow: string) => join(etcDir, 'flows', flow);
  const registryFile = join(etcDir, 'approved-flows.json');
  const registry = (): {flow: string; jiraSite: string}[] => existsSync(registryFile) ? JSON.parse(readFileSync(registryFile, 'utf8')).flows : [];
  /** A flow configuration with its files in the data directory. */
  const configOf = (index: number, patch: {flow?: string; board?: typeof NEW_BOARD; project?: typeof NEW_PROJECT} = {}): SyncConfig => {
    const c = structuredClone(SEED_FLOWS[index]!.config);
    if (patch.flow) c.flow = patch.flow;
    if (patch.board) Object.assign(c.trello, {boardId: patch.board.id, boardShortLink: patch.board.shortLink});
    if (patch.project) Object.assign(c.jira, {projectId: patch.project.id, projectKey: patch.project.key});
    c.allowlist = {boardIds: [c.trello.boardId], projectIds: [c.jira.projectId]};
    c.stateFile = join(stateDir, `${c.flow}.sqlite`);
    c.jira.credentialsFile = join(flowDir(c.flow), 'jira.env');
    c.trello.credentialsFile = join(flowDir(c.flow), 'trello.env');
    return c;
  };
  /** An installed, approved flow (as activate-flow leaves it), with its own credentials. */
  const install = (index: number, markers: string[] = []) => {
    const c = configOf(index);
    mkdirSync(flowDir(c.flow), {recursive: true});
    writeFileSync(join(flowDir(c.flow), 'config.json'), JSON.stringify(c, null, 2), {mode: 0o600});
    for (const provider of ['jira', 'trello'] as const) writeFileSync(join(flowDir(c.flow), `${provider}.env`), fakeEnv(provider), {mode: 0o600});
    for (const marker of markers) writeFileSync(join(flowDir(c.flow), marker), '');
    const entries = registry().filter(e => e.flow !== c.flow);
    entries.push({flow: c.flow, label: SEED_FLOWS[index]!.label, jiraSite: c.jira.site, boardId: c.trello.boardId, boardShortLink: c.trello.boardShortLink,
      projectId: c.jira.projectId, projectKey: c.jira.projectKey, issueType: c.jira.issueType, approvedBy: 'alice', approvedAt: new Date().toISOString()} as never);
    writeFileSync(registryFile, JSON.stringify({version: 1, flows: entries}, null, 2), {mode: 0o600});
    return c;
  };
  const shared = (credentials = FAKE_CREDENTIALS) => {
    mkdirSync(join(etcDir, 'shared'), {recursive: true});
    for (const provider of ['jira', 'trello'] as const) writeFileSync(join(etcDir, 'shared', `${provider}.env`), fakeEnv(provider, credentials), {mode: 0o600});
  };
  const leaks = (jobsDone: Job[]) => SECRETS.filter(secret => [...logs, ...jobsDone.flatMap(job => [...job.logs, job.error ?? ''])].some(line => line.includes(secret)));
  return {root, etcDir, stateDir, sup, logs, jobs, run, unit, flowDir, registry, configOf, install, shared, leaks,
    another: (extra: Partial<SupervisorOptions> = {}) => { const s = make(extra); supervisors.push(s); return s; }};
}

test('start and stop: enabled-flows.json (0600), unit states, [flow:<name>] log lines with redaction', async t => {
  const env = setup(t);
  env.install(0);
  const started = await env.run({action: 'start', flow: 'demo'});
  assert.equal(started.status, 'succeeded', started.logs.join('\n'));
  assert.ok(started.logs.some(line => /^first cycle complete at /.test(line)));
  assert.deepEqual(await env.unit('demo'), {state: 'active', enabled: true});
  const enabledFile = join(env.etcDir, 'enabled-flows.json');
  assert.deepEqual(JSON.parse(readFileSync(enabledFile, 'utf8')), ['demo']);
  assert.equal(mode(enabledFile), 0o600);
  assert.ok(env.logs.includes('[flow:demo] run started, flow demo'));
  assert.ok(env.logs.some(line => line.startsWith('[flow:demo] GET https://api.trello.com/1/boards/x?[redacted]')));
  const again = await env.run({action: 'start', flow: 'demo'});
  assert.equal(again.error, null);
  assert.match(again.logs.at(-1)!, /already runs/);
  const stopped = await env.run({action: 'stop', flow: 'demo'});
  assert.equal(stopped.status, 'succeeded');
  assert.deepEqual(await env.unit('demo'), {state: 'inactive', enabled: false});
  assert.deepEqual(JSON.parse(readFileSync(enabledFile, 'utf8')), []);
  assert.ok(env.logs.includes('[flow:demo] run stopped'));
  assert.deepEqual(await env.sup.unitStates(['nginx.service']), new Map([['nginx.service', {state: 'unknown', enabled: null}]]));
  assert.deepEqual(env.leaks([started, stopped]), []);
});

test('unexpected exits: restart with backoff, failed after more than 5 within the window, start again resets', async t => {
  const env = setup(t);
  env.install(0, ['crash']);
  const job = await env.run({action: 'start', flow: 'demo'});
  assert.equal(job.status, 'failed');
  assert.equal(job.exitCode, 4);
  assert.deepEqual(await env.unit('demo'), {state: 'failed', enabled: true});
  assert.ok(env.logs.some(line => line === '[flow:demo] exited unexpectedly (exit 3): restarting in 0.1 s'));
  assert.ok(env.logs.some(line => line === '[flow:demo] exited unexpectedly (exit 3): restarting in 0.2 s'));
  assert.equal(env.logs.filter(line => line.startsWith('[flow:demo] exited unexpectedly')).length, 6);
  assert.ok(env.logs.some(line => /6 times within 10 minutes: marked failed, not restarted/.test(line)));
  await sleep(400);
  assert.equal(env.logs.filter(line => line === '[flow:demo] fake engine: simulated crash').length, 6, 'no restart after failed');
  rmSync(join(env.flowDir('demo'), 'crash'));
  const fixed = await env.run({action: 'start', flow: 'demo'});
  assert.equal(fixed.status, 'succeeded', fixed.logs.join('\n'));
  assert.deepEqual(await env.unit('demo'), {state: 'active', enabled: true});
});

test('boot and shutdown: enabled flows start staggered; stopAll sends SIGTERM, then SIGKILL after the timeout', async t => {
  const env = setup(t);
  env.install(0);
  env.install(2, ['ignore-sigterm']);
  writeFileSync(join(env.etcDir, 'enabled-flows.json'), JSON.stringify(['demo', 'ops', '../evil']), {mode: 0o600});
  const sup = env.another();
  await sup.startEnabled();
  const cycles = (flow: string) => { const s = new Store(join(env.stateDir, `${flow}.sqlite`)); try { return s.cursor<number>(flow, 'completedCycles') ?? 0; } finally { s.close(); } };
  await until(() => existsSync(join(env.stateDir, 'demo.sqlite')) && existsSync(join(env.stateDir, 'ops.sqlite')) && cycles('demo') === 1 && cycles('ops') === 1);
  const units = await sup.unitStates(['jt-sync-engine@demo.service', 'jt-sync-engine@ops.service']);
  assert.deepEqual([...units.values()], [{state: 'active', enabled: true}, {state: 'active', enabled: true}]);
  await until(() => env.logs.includes('[flow:ops] run started, flow ops'));
  const began = Date.now();
  await sup.stopAll();
  assert.ok(Date.now() - began >= 1400, 'waited for the stop timeout');
  assert.ok(env.logs.includes('[flow:ops] ignoring SIGTERM'));
  assert.ok(env.logs.includes('[flow:ops] no exit within 1.5 s of SIGTERM: SIGKILL'));
  assert.ok(env.logs.includes('[flow:demo] run stopped'));
  const after = await sup.unitStates(['jt-sync-engine@demo.service', 'jt-sync-engine@ops.service']);
  assert.deepEqual([...after.values()].map(u => u.state), ['inactive', 'inactive']);
  assert.deepEqual(JSON.parse(readFileSync(join(env.etcDir, 'enabled-flows.json'), 'utf8')), ['demo', 'ops', '../evil'], 'shutdown keeps the flows enabled');
});

test('update-config: validated and installed 0600 with restart; refused configs change nothing; a configuration that cannot start is rolled back', async t => {
  const env = setup(t);
  const c = env.install(0);
  const file = join(env.flowDir('demo'), 'config.json');
  assert.equal((await env.run({action: 'start', flow: 'demo'})).status, 'succeeded');
  const changed = await env.run({action: 'update-config', flow: 'demo', configJson: JSON.stringify({...c, pollIntervalMs: 60_000})});
  assert.equal(changed.status, 'succeeded', changed.logs.join('\n'));
  assert.match(changed.error ?? changed.logs.at(-1)!, /installed, flow running again, first cycle complete/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pollIntervalMs, 60_000);
  assert.equal(mode(file), 0o600);
  const installed = readFileSync(file, 'utf8');
  const refusals: [string, Record<string, unknown>][] = [
    ['configJson names another flow', {...c, flow: 'ops'}],
    ['configuration refused', {...c, pollIntervalMs: 10}],
    ['must stay in its data directory', {...c, stateFile: '/tmp/elsewhere.sqlite'}],
    ['configuration refused', {...c, allowlist: {boardIds: [], projectIds: []}}]
  ];
  for (const [message, config] of refusals) {
    const job = await env.run({action: 'update-config', flow: 'demo', configJson: JSON.stringify(config)});
    assert.equal(job.status, 'failed');
    assert.equal(job.exitCode, 2);
    assert.ok(job.error!.includes(message), job.error!);
    assert.equal(readFileSync(file, 'utf8'), installed);
  }
  // Another flow's board: one board, one project per flow.
  const ops = env.install(2);
  const clash = await env.run({action: 'update-config', flow: 'ops', configJson: JSON.stringify({...ops, trello: {...ops.trello}, allowlist: ops.allowlist, jira: {...ops.jira, projectId: c.jira.projectId, projectKey: c.jira.projectKey}})});
  assert.equal(clash.exitCode, 2);
  // Valid, but the engine exits at start: the previous configuration is put back and runs again.
  const crashing = await env.run({action: 'update-config', flow: 'demo', configJson: JSON.stringify({...c, pollIntervalMs: 4242})});
  assert.equal(crashing.status, 'failed');
  assert.equal(crashing.exitCode, 4);
  assert.match(crashing.error!, /REFUSED at start; previous configuration restored, flow running again/);
  assert.equal(readFileSync(file, 'utf8'), installed);
  assert.deepEqual(await env.unit('demo'), {state: 'active', enabled: true});
});

test('credentials: 0600 atomic files, shared rotation fans out to matching flows and restarts running ones, no value in any log', async t => {
  const env = setup(t);
  env.install(0);
  env.install(2);
  const done: Job[] = [];
  const jira = (c = FAKE_CREDENTIALS) => ({provider: 'jira' as const, email: c.jira.email, apiToken: c.jira.token});
  const trello = (c = FAKE_CREDENTIALS) => ({provider: 'trello' as const, apiKey: c.trello.key, apiToken: c.trello.token});
  for (const values of [jira(), trello()]) {
    const job = await env.run({action: 'set-credentials', flow: 'shared', ...values});
    done.push(job);
    assert.equal(job.status, 'succeeded', job.logs.join('\n'));
    assert.match(job.logs.at(-1)!, /there were none before, so no flow changed/);
  }
  assert.equal(mode(join(env.etcDir, 'shared', 'jira.env')), 0o600);
  // ops (running) and demo (stopped) switch to the shared files; mobile-app keeps its own.
  env.install(1);
  const ownJira = 'JIRA_EMAIL=mobile@example.invalid\nJIRA_API_TOKEN=mobile-own-token\n';
  writeFileSync(join(env.flowDir('mobile-app'), 'jira.env'), ownJira, {mode: 0o600});
  for (const flow of ['demo', 'ops']) writeFileSync(join(env.flowDir(flow), 'jira.env'), 'JIRA_EMAIL=old@example.com\nJIRA_API_TOKEN=old-token\n', {mode: 0o600});
  assert.equal((await env.run({action: 'start', flow: 'ops'})).status, 'succeeded');
  const use = await env.run({action: 'use-shared-credentials', flow: 'demo', providers: ['jira']});
  done.push(use);
  assert.match(use.logs.at(-1)!, /now uses the shared credentials: jira; it stays stopped/);
  const useRunning = await env.run({action: 'use-shared-credentials', flow: 'ops'});
  done.push(useRunning);
  assert.equal(useRunning.status, 'succeeded', useRunning.logs.join('\n'));
  assert.match(useRunning.logs.at(-1)!, /restarted, first cycle complete/);
  assert.ok(useRunning.logs.includes('flow ops already has the shared trello credentials'));
  // Rotation: the new values reach both flows that used the old shared file, never mobile-app.
  const rotated = await env.run({action: 'set-credentials', flow: 'shared', ...jira(FAKE_CREDENTIALS_ALT)});
  done.push(rotated);
  assert.equal(rotated.status, 'succeeded', rotated.logs.join('\n'));
  assert.match(rotated.logs.at(-1)!, /^shared jira credentials rotated \([0-9a-f]{12} -> [0-9a-f]{12}\) and fanned out to 2 flows: demo, ops$/);
  assert.ok(rotated.logs.includes('flow demo is not running; it stays stopped'));
  assert.ok(rotated.logs.includes('flow ops runs: restarting it'));
  for (const flow of ['demo', 'ops']) {
    assert.equal(readFileSync(join(env.flowDir(flow), 'jira.env'), 'utf8'), readFileSync(join(env.etcDir, 'shared', 'jira.env'), 'utf8'), flow);
    assert.equal(mode(join(env.flowDir(flow), 'jira.env')), 0o600);
  }
  assert.equal(readFileSync(join(env.flowDir('mobile-app'), 'jira.env'), 'utf8'), ownJira, 'a flow with its own account is never touched');
  assert.ok(readFileSync(join(env.etcDir, 'shared', 'jira.env'), 'utf8').includes(FAKE_CREDENTIALS_ALT.jira.token));
  // One flow's own credentials, refused values, unknown flows.
  const own = await env.run({action: 'set-credentials', flow: 'ops', ...trello(FAKE_CREDENTIALS_ALT)});
  done.push(own);
  assert.equal(own.status, 'succeeded', own.logs.join('\n'));
  assert.match(own.logs.join('\n'), /restarting it/);
  for (const bad of [{provider: 'jira', email: 'not-an-email', apiToken: 'x'}, {provider: 'trello', apiKey: 'has space', apiToken: 'x'},
    {provider: 'jira', email: 'a@b.example', apiToken: 'x', apiKey: 'y'}, {provider: 'nope'}]) {
    const job = await env.run({action: 'set-credentials', flow: 'shared', ...bad} as never);
    done.push(job);
    assert.equal(job.exitCode, 2, JSON.stringify(bad));
  }
  assert.equal((await env.run({action: 'set-credentials', flow: 'nosuch', ...jira()})).exitCode, 2);
  assert.deepEqual(env.leaks(done), []);
  assert.ok(!readdirSync(join(env.etcDir, 'shared')).some(name => name.endsWith('.tmp')));
});

test('credentials: a failed follower write requires per-flow rotation', async t => {
  const env = setup(t);
  env.shared();
  env.install(0);
  const sharedFile = join(env.etcDir, 'shared', 'jira.env');
  const followerFile = join(env.flowDir('demo'), 'jira.env');
  const previous = fakeEnv('jira');
  const next = fakeEnv('jira', FAKE_CREDENTIALS_ALT);
  const request = {action: 'set-credentials', flow: 'shared', provider: 'jira',
    email: FAKE_CREDENTIALS_ALT.jira.email, apiToken: FAKE_CREDENTIALS_ALT.jira.token} as const;

  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (source: PathLike, target: PathLike) => {
    if (target === followerFile) throw new Error('simulated credential rename failure');
    rename(source, target);
  });
  syncBuiltinESMExports();
  const failed = await env.run(request).finally(() => {
    fault.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 4);
  assert.match(failed.error!, /FAILED for: demo\b/);
  assert.ok(failed.logs.includes('flow demo: jira credentials NOT updated (simulated credential rename failure)'));
  assert.equal(readFileSync(sharedFile, 'utf8'), next);
  assert.equal(readFileSync(followerFile, 'utf8'), previous);

  const retry = await env.run(request);
  assert.equal(retry.status, 'succeeded');
  assert.match(retry.logs.at(-1)!, /^shared jira credentials unchanged \([0-9a-f]{12}\); no flow changed$/);
  assert.equal(readFileSync(followerFile, 'utf8'), previous);

  const recovered = await env.run({...request, flow: 'demo'});
  assert.equal(recovered.status, 'succeeded');
  assert.equal(readFileSync(followerFile, 'utf8'), next);
  assert.deepEqual(env.leaks([failed, retry, recovered]), []);
});

test('prepare-dry-run → activate-flow (adoption): registry entry with jiraSite, copied credentials, kept dry-run output, verified plan, apply, start', async t => {
  const env = setup(t);
  env.shared();
  const c = env.configOf(0, {flow: 'acme', board: NEW_BOARD, project: NEW_PROJECT});
  const prepared = await env.run({action: 'prepare-dry-run', flow: 'acme', configJson: JSON.stringify(c), label: 'ACME Relaunch', credentialSource: 'shared'});
  assert.equal(prepared.status, 'succeeded', prepared.logs.join('\n'));
  const sha = prepared.logs.map(line => /^planSha256 ([0-9a-f]{64})$/.exec(line)?.[1]).find(Boolean)!;
  assert.ok(sha);
  const entry = env.registry().find(e => e.flow === 'acme')!;
  assert.deepEqual({...entry, approvedAt: undefined}, {flow: 'acme', label: 'ACME Relaunch', jiraSite: c.jira.site, boardId: NEW_BOARD.id, boardShortLink: NEW_BOARD.shortLink,
    projectId: NEW_PROJECT.id, projectKey: NEW_PROJECT.key, issueType: c.jira.issueType, approvedBy: 'alice', approvedAt: undefined});
  for (const name of ['config.json', 'jira.env', 'trello.env']) assert.equal(mode(join(env.flowDir('acme'), name)), 0o600, name);
  assert.equal(readFileSync(join(env.flowDir('acme'), 'jira.env'), 'utf8'), readFileSync(join(env.etcDir, 'shared', 'jira.env'), 'utf8'));
  assert.deepEqual(await env.unit('acme'), {state: 'inactive', enabled: false});
  // The kept dry-run output is what the onboarding summary reads.
  const source = {etcDir: env.etcDir, stateDir: env.stateDir, systemctl: false};
  const summary = dryRunSummary(findFlow(source, 'acme')!)!;
  assert.equal(summary.planSha256, sha);
  assert.deepEqual(summary.dryRun?.pairs, {adopt: 4, alreadyAdopted: 0, suspended: 0, deferred: 0, skipped: 0, held: 0, repaired: 0});
  assert.ok(readdirSync(join(env.stateDir, 'adoption', 'acme')).some(name => /^plan-\d{8}T\d{6}Z\.[A-Za-z0-9]{6}$/.test(name)));
  const refusals: [Partial<ActionRequest>, RegExp][] = [
    [{planSha256: sha}, /previous sync tool/], [{planSha256: 'f'.repeat(64), priorSyncOffConfirmed: true}, /changed since the dry run/]];
  for (const [patch, message] of refusals) {
    const job = await env.run({action: 'activate-flow', flow: 'acme', ...patch});
    assert.equal(job.exitCode, 2);
    assert.match(job.error!, message);
  }
  const activated = await env.run({action: 'activate-flow', flow: 'acme', planSha256: sha, priorSyncOffConfirmed: true,
    configJson: JSON.stringify({...c, adoption: {rule: 'last-change-wins', archived: 'suspended'}})});
  assert.equal(activated.status, 'succeeded', activated.logs.join('\n'));
  assert.ok(activated.logs.includes('applying the verified plan: 4 pairs to adopt or store suspended'));
  assert.ok(activated.logs.includes('Applied: 4 pairs adopted'));
  assert.match(activated.logs.at(-1)!, new RegExp(`^flow acme live: plan ${sha.slice(0, 12)} applied, first cycle complete$`));
  assert.equal(JSON.parse(readFileSync(join(env.flowDir('acme'), 'config.json'), 'utf8')).adoption.rule, 'last-change-wins');
  const store = new Store(join(env.stateDir, 'acme.sqlite'));
  t.after(() => store.close());
  assert.equal(store.cursor<number>('acme', 'adoptApplied'), 4);
  assert.deepEqual(await env.unit('acme'), {state: 'active', enabled: true});
  // A flow that runs is never prepared again.
  assert.equal((await env.run({action: 'prepare-dry-run', flow: 'acme', configJson: JSON.stringify(c), label: 'x', credentialSource: 'shared'})).exitCode, 2);
});

test('complete-adoption: refusals (no plan, never adopted, global/operator pause); stops running flow, lifts flow breaker, applies, restarts', async t => {
  const env = setup(t);
  const c = env.install(0);
  // No plan yet.
  let job = await env.run({action: 'complete-adoption', flow: c.flow});
  assert.equal(job.exitCode, 2);
  assert.match(job.error!, /no adoption plan/);
  // Plan present, but no adopted or waiting pair in state.
  writeFakeAdoption(join(env.stateDir, 'adoption', c.flow), {board: {id: c.trello.boardId, name: 'Demo', shortLink: c.trello.boardShortLink}, project: {id: c.jira.projectId, key: c.jira.projectKey, name: 'Demo'}, jiraSite: c.jira.site});
  job = await env.run({action: 'complete-adoption', flow: c.flow});
  assert.equal(job.exitCode, 2);
  assert.match(job.error!, /was never adopted/);
  // Seed an adopted waiting pair + pauses.
  const seedState = (fn: (s: Store) => void) => { const s = new Store(join(env.stateDir, `${c.flow}.sqlite`)); try { fn(s); } finally { s.close(); } };
  seedState(s => {
    s.acquireLock();
    s.importPair(c.flow, 'eeeeeeeeeeeeeeeeeeeeeee1', '29001', 'DEMO-1', 'https://trello.com/c/Card0001', ADOPTION_SUSPENSION);
    s.pause('*', 'Incident');
  });
  job = await env.run({action: 'complete-adoption', flow: c.flow});
  assert.equal(job.exitCode, 2);
  assert.match(job.error!, /global pause/);
  seedState(s => { s.resume('*'); s.pause(c.flow, 'Operator pause'); });
  job = await env.run({action: 'complete-adoption', flow: c.flow});
  assert.equal(job.exitCode, 2);
  assert.match(job.error!, /only a flow breaker pause/);
  // Start the flow, then set a Flow breaker pause: complete-adoption stops it, lifts the breaker, runs adopt-apply, and restarts it.
  assert.equal((await env.run({action: 'start', flow: c.flow})).status, 'succeeded');
  seedState(s => s.pause(c.flow, 'Flow breaker: the limit of 40 writes per cycle was reached in 5 consecutive cycles'));
  job = await env.run({action: 'complete-adoption', flow: c.flow});
  assert.equal(job.status, 'succeeded', job.logs.join('\n'));
  assert.match(job.logs.join('\n'), /lifting the flow breaker pause/);
  assert.match(job.logs.join('\n'), /Applied: 4 pairs adopted/);
  assert.match(job.logs.at(-1)!, /running again, first cycle complete/);
  assert.deepEqual(await env.unit(c.flow), {state: 'active', enabled: true});
  assert.deepEqual(JSON.parse(readFileSync(join(env.etcDir, 'enabled-flows.json'), 'utf8')), [c.flow]);
  seedState(s => assert.deepEqual((s.pauseState() as {paused: number}[]).filter(r => r.paused === 1), []));
  // An unexpected I/O exception while saving adoption output still restarts a previously running flow and keeps it enabled.
  const write = fs.writeFileSync;
  const fault = t.mock.method(fs, 'writeFileSync', (file: PathLike, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
    if (String(file).includes('/apply-')) throw new Error('simulated adoption output write failure');
    write(file, data, options);
  });
  syncBuiltinESMExports();
  const failed = await env.run({action: 'complete-adoption', flow: c.flow}).finally(() => {
    fault.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal(failed.status, 'failed');
  assert.match(failed.error!, /simulated adoption output write failure.*running again, first cycle complete/);
  assert.deepEqual(await env.unit(c.flow), {state: 'active', enabled: true});
  assert.deepEqual(JSON.parse(readFileSync(join(env.etcDir, 'enabled-flows.json'), 'utf8')), [c.flow]);
});

test('prepare-dry-run → activate-flow (greenfield): no pairs, no confirmation needed, apply skipped', async t => {
  const env = setup(t);
  env.install(2);
  const c = env.configOf(0, {flow: 'fresh', board: LOCALIZED_BOARD, project: LOCALIZED_PROJECT});
  // The credentials of another flow serve as the source.
  const prepared = await env.run({action: 'prepare-dry-run', flow: 'fresh', configJson: JSON.stringify(c), label: 'Fresh', credentialSource: 'ops', rule: 'trello-leads'});
  assert.equal(prepared.status, 'succeeded', prepared.logs.join('\n'));
  const sha = prepared.logs.map(line => /^planSha256 ([0-9a-f]{64})$/.exec(line)?.[1]).find(Boolean)!;
  const activated = await env.run({action: 'activate-flow', flow: 'fresh', planSha256: sha});
  assert.equal(activated.status, 'succeeded', activated.logs.join('\n'));
  assert.ok(activated.logs.includes('the plan has no pairs to adopt or store suspended: adoption apply skipped'));
  assert.ok(!readdirSync(join(env.stateDir, 'adoption', 'fresh')).some(name => name.startsWith('apply-')));
  // Refusals: a board already synced, an unknown credential source, a missing shared source, a bad label.
  const ops = env.configOf(2, {flow: 'twin'});
  const refusals: [Omit<ActionRequest, 'operator'>, RegExp][] = [
    [{action: 'prepare-dry-run', flow: 'twin', configJson: JSON.stringify(ops), label: 'Twin', credentialSource: 'ops'}, /already approved|already synced/],
    [{action: 'prepare-dry-run', flow: 'other', configJson: JSON.stringify(env.configOf(0, {flow: 'other'})), label: 'Other', credentialSource: 'shared'}, /credential source shared/],
    [{action: 'prepare-dry-run', flow: 'other', configJson: JSON.stringify(env.configOf(0, {flow: 'other'})), label: 'Other', credentialSource: 'other'}, /credentialSource/],
    [{action: 'prepare-dry-run', flow: 'other', configJson: JSON.stringify(env.configOf(0, {flow: 'other'})), label: ' ', credentialSource: 'ops'}, /label/]
  ];
  for (const [request, message] of refusals) {
    const job = await env.run(request);
    assert.equal(job.exitCode, 2, job.error!);
    assert.match(job.error!, message);
  }
  assert.ok(!existsSync(env.flowDir('twin')) && !existsSync(env.flowDir('other')));
  assert.deepEqual(env.registry().map(e => e.flow).sort(), ['fresh', 'ops']);
});

test('cancel-draft removes a never-run draft entirely; remove-flow keeps state; running and used flows are refused', async t => {
  const env = setup(t);
  env.shared();
  const c = env.configOf(0, {flow: 'acme', board: NEW_BOARD, project: NEW_PROJECT});
  assert.equal((await env.run({action: 'prepare-dry-run', flow: 'acme', configJson: JSON.stringify(c), label: 'ACME', credentialSource: 'shared'})).status, 'succeeded');
  new Store(join(env.stateDir, 'acme.sqlite')).close(); // an empty state file (never a completed cycle)
  const cancelled = await env.run({action: 'cancel-draft', flow: 'acme'});
  assert.equal(cancelled.status, 'succeeded', cancelled.logs.join('\n'));
  assert.ok(!existsSync(env.flowDir('acme')) && !existsSync(join(env.stateDir, 'adoption', 'acme')) && !existsSync(join(env.stateDir, 'acme.sqlite')));
  assert.deepEqual(env.registry(), []);
  assert.equal((await env.run({action: 'cancel-draft', flow: 'acme'})).exitCode, 2, 'no longer registered');

  env.install(2);
  assert.equal((await env.run({action: 'start', flow: 'ops'})).status, 'succeeded');
  for (const action of ['cancel-draft', 'remove-flow'] as const) {
    const job = await env.run({action, flow: 'ops'});
    assert.equal(job.exitCode, 2);
    assert.match(job.error!, /runs or is enabled/);
  }
  assert.equal((await env.run({action: 'stop', flow: 'ops'})).status, 'succeeded');
  const used = await env.run({action: 'cancel-draft', flow: 'ops'});
  assert.match(used.error!, /not a draft: it has recorded sync activity/);
  const removed = await env.run({action: 'remove-flow', flow: 'ops'});
  assert.equal(removed.status, 'succeeded', removed.logs.join('\n'));
  assert.ok(!existsSync(env.flowDir('ops')));
  assert.ok(existsSync(join(env.stateDir, 'ops.sqlite')), 'the state stays');
  assert.deepEqual(env.registry(), []);
  assert.equal((await env.run({action: 'remove-flow', flow: 'ops'})).exitCode, 2);
});

test('reactivate: stops a running flow, runs the engine command, starts it again; a failed reactivation still restarts', async t => {
  const env = setup(t);
  env.install(0);
  assert.equal((await env.run({action: 'start', flow: 'demo'})).status, 'succeeded');
  const ok = await env.run({action: 'reactivate', flow: 'demo', pairId: 7});
  assert.equal(ok.status, 'succeeded', ok.logs.join('\n'));
  assert.ok(ok.logs.includes('Pair 7 reactivated without a write'));
  assert.match(ok.logs.at(-1)!, /^pair 7 reactivated, flow demo running again$/);
  const failed = await env.run({action: 'reactivate', flow: 'demo', pairId: 999});
  assert.equal(failed.exitCode, 1);
  assert.match(failed.error!, /reactivate of pair 999 FAILED, flow demo running again/);
  assert.deepEqual(await env.unit('demo'), {state: 'active', enabled: true});
  assert.equal((await env.run({action: 'reactivate', flow: 'demo', pairId: 0})).exitCode, 2);
});

test('flow names and symlinks: every action refuses invalid names, reserved names and links in the data directory', async t => {
  const env = setup(t);
  for (const flow of ['../x', 'Bad', 'shared', 'soak', '', 'a/b']) {
    const job = await env.run({action: 'start', flow} as never);
    assert.equal(job.exitCode, 2, flow);
    assert.match(job.error!, /invalid flow name/);
  }
  const outside = join(env.root, 'outside');
  mkdirSync(outside);
  mkdirSync(join(env.etcDir, 'flows'), {recursive: true});
  symlinkSync(outside, env.flowDir('linked'));
  for (const request of [{action: 'start', flow: 'linked'}, {action: 'remove-flow', flow: 'linked'},
    {action: 'set-credentials', flow: 'linked', provider: 'trello', apiKey: 'k', apiToken: 't'}] as Omit<ActionRequest, 'operator'>[]) {
    const job = await env.run(request);
    assert.equal(job.exitCode, 2, request.action);
    assert.match(job.error!, /symbolic links are not allowed/);
  }
  assert.deepEqual(readdirSync(outside), []);
  assert.equal((await env.run({action: 'nonsense' as never, flow: 'demo'})).exitCode, 2);
});

test('daily backups: each flow with a state file, newest five kept, 0600; the timer calls the runner', async t => {
  const env = setup(t);
  env.install(0);
  env.install(2);
  assert.equal((await env.run({action: 'start', flow: 'demo'})).status, 'succeeded');
  assert.equal((await env.run({action: 'stop', flow: 'demo'})).status, 'succeeded');
  const dir = join(env.stateDir, 'backups');
  mkdirSync(dir, {recursive: true});
  for (let day = 1; day <= 6; day++) writeFileSync(join(dir, `demo-2026010${day}T000000Z.sqlite`), '');
  await env.sup.backupAll();
  const kept = readdirSync(dir).filter(name => name.startsWith('demo-')).sort();
  assert.equal(kept.length, 5);
  assert.deepEqual(kept.slice(0, 4), ['demo-20260103T000000Z.sqlite', 'demo-20260104T000000Z.sqlite', 'demo-20260105T000000Z.sqlite', 'demo-20260106T000000Z.sqlite']);
  assert.equal(mode(join(dir, kept[4]!)), 0o600);
  assert.ok(!readdirSync(dir).some(name => name.startsWith('ops-')), 'ops never ran: no state, no backup');
  assert.ok(env.logs.some(line => /^\[backup:demo\] Backup .* 5 kept, 2 older removed$/.test(line)));
  const calls: string[] = [];
  const timed = env.another({backupIntervalMs: 50, backupRunner: async flow => { calls.push(flow); }});
  const stop = timed.startBackups();
  await until(() => calls.length >= 2);
  stop();
  assert.deepEqual([...new Set(calls)], ['demo']);
});

test('start succeeds when cycle 2 starts immediately and overwrites lastCycle with running', async t => {
  const env = setup(t, {cycleWaitMs: 3_000, cyclePollMs: 50});
  env.install(0, ['back-to-back']);
  const started = await env.run({action: 'start', flow: 'demo'});
  assert.equal(started.status, 'succeeded', started.logs.join('\n'));
  assert.ok(started.logs.some(line => /^first cycle complete at /.test(line)));
  assert.deepEqual(await env.unit('demo'), {state: 'active', enabled: true});
});
