// FT7 preparation: the configuration names one flow; one state file serves one flow; a registry, when present,
// must hold the flow with exactly its ids. Every id here is made up.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as configModule from '../config.ts';
import { safePath, validateConfig, type ApprovedFlow, type SyncConfig } from '../config.ts';
import { Store } from '../store.ts';
import { demoConfig, demoEntry } from './fixture.ts';

const task = {id: '10000', name: 'Task'};
const other: ApprovedFlow = {flow: 'other-flow', label: 'the other flow', jiraSite: 'https://example.atlassian.net', boardId: 'aaaaaaaaaaaaaaaaaaaaaaa1', boardShortLink: 'OtHeR123', projectId: '424242', projectKey: 'OTHER', issueType: task};
const lab = () => structuredClone(demoConfig(false, [demoEntry])) as SyncConfig;
/** The demo configuration moved to another board and project, as a second flow would look. */
function second(): SyncConfig {
  const config = lab();
  config.flow = other.flow;
  config.trello.boardId = other.boardId; config.trello.boardShortLink = other.boardShortLink;
  config.jira.projectId = other.projectId; config.jira.projectKey = other.projectKey;
  config.allowlist = {boardIds: [other.boardId], projectIds: [other.projectId]};
  return config;
}

test('FT7: the build carries no flow of its own, no default configuration and no fallback issue type', () => {
  for (const name of ['approvedFlows', 'defaultConfigFile', 'jiraSite']) assert.equal(name in configModule, false, name);
  validateConfig(lab(), [demoEntry]);
  validateConfig(second(), [demoEntry, other]);
  const untyped = structuredClone(other) as Partial<ApprovedFlow>;
  delete untyped.issueType;
  assert.throws(() => validateConfig(second(), [untyped as ApprovedFlow]), /not an approved flow/, 'An entry without an issue type is never a Task by default');
});

test('FT7: a configuration for another board and project is refused unless its flow is approved with exactly those ids', () => {
  assert.throws(() => validateConfig(second(), [demoEntry]), /not an approved flow \(approved: the demo flow\)/);
  validateConfig(second(), [demoEntry, other]);
  // A configuration that keeps the demo flow's name but names the other flow's containers is refused, and the reverse.
  const demoNamed = second(); demoNamed.flow = 'demo-flow';
  assert.throws(() => validateConfig(demoNamed, [demoEntry, other]), /not an approved flow/);
  const otherNamed = lab(); otherNamed.flow = other.flow;
  assert.throws(() => validateConfig(otherNamed, [demoEntry, other]), /not an approved flow/);
});

test('FT7: a configuration that mixes the ids of two approved flows, or allowlists more than its own containers, is refused', () => {
  const both = [demoEntry, other], labIds = demoEntry;
  const mixes: [string, (c: SyncConfig) => void, RegExp][] = [
    ['demo board id', c => { c.trello.boardId = labIds.boardId; c.allowlist.boardIds = [labIds.boardId]; }, /not an approved flow/],
    ['demo board short link', c => { c.trello.boardShortLink = labIds.boardShortLink; }, /not an approved flow/],
    ['demo project id', c => { c.jira.projectId = labIds.projectId; c.allowlist.projectIds = [labIds.projectId]; }, /not an approved flow/],
    ['demo project key', c => { c.jira.projectKey = labIds.projectKey; }, /not an approved flow/],
    ['demo board in the allowlist', c => { c.allowlist.boardIds = [labIds.boardId]; }, /not an approved flow/],
    ['both boards in the allowlist', c => { c.allowlist.boardIds = [other.boardId, labIds.boardId]; }, /not an approved flow/],
    ['both projects in the allowlist', c => { c.allowlist.projectIds = [other.projectId, labIds.projectId]; }, /not an approved flow/],
    ['another issue type', c => { c.jira.issueType = {id: '10001', name: 'Story'}; }, /not an approved flow/]
  ];
  for (const [name, mix, message] of mixes) {
    const config = second(); mix(config);
    assert.throws(() => validateConfig(config, both), message, name);
  }
  // Without a registry (standalone) the allowlist alone still refuses a second board or project.
  for (const [name, mix] of mixes.slice(4, 7)) {
    const config = second(); mix(config);
    assert.throws(() => validateConfig(config, undefined), /Invalid configuration/, name);
  }
  // An entry may name its own issue type; then exactly that one is accepted.
  const typed = second(); typed.jira.issueType = {id: '10001', name: 'Story'};
  validateConfig(typed, [demoEntry, {...other, issueType: {id: '10001', name: 'Story'}}]);
});

/** The CLI with one configuration and, when given, a registry of approved flows (JT_SYNC_APPROVED_FLOWS). */
function cli(t: TestContext, config: SyncConfig, approved?: ApprovedFlow[], ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-ft7-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify(config));
  const env = {...process.env};
  delete env.JT_SYNC_APPROVED_FLOWS;
  if (approved) {
    env.JT_SYNC_APPROVED_FLOWS = join(dir, 'approved-flows.json');
    writeFileSync(env.JT_SYNC_APPROVED_FLOWS, JSON.stringify({version: 1, flows: approved.map(entry => ({...entry, approvedBy: 'admin', approvedAt: '2026-11-30T12:00:00.000Z'}))}));
  }
  return (...command: string[]) => spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../cli.ts', import.meta.url)), ...command, '--config', file, ...args], {encoding: 'utf8', env});
}

test('FT7: check-config prints the flow, ids and paths without opening the state file, and names the refusal', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-ft7-state-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const config = lab();
  config.stateFile = join(dir, 'never-created.sqlite');
  config.jira.credentialsFile = '/etc/jt-sync-engine/flows/x/jira.env';
  const run = cli(t, config);
  const ok = run('check-config');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim().split('\n').length, 1, 'One JSON object on one line');
  assert.deepEqual(JSON.parse(ok.stdout), {flow: 'demo-flow', projectKey: 'DEMO', projectId: '20001', boardShortLink: 'AbCd1234', boardId: '000000000000000000000001',
    stateFile: config.stateFile, jiraCredentials: '/etc/jt-sync-engine/flows/x/jira.env', trelloCredentials: config.trello.credentialsFile, dryRun: false, soak: false});
  assert.equal(spawnSync('test', ['-e', config.stateFile]).status, 1, 'No state file was created');
  const refused = cli(t, second(), [demoEntry])('check-config');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /not an approved flow \(approved: the demo flow\)/);
  // Standalone (no registry): the second flow's own configuration is enough, its allowlist names its containers only.
  const standalone = cli(t, second())('check-config');
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.equal(JSON.parse(standalone.stdout).flow, 'other-flow');
});

test('FT7: a configuration never opens the state file of another flow', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-ft7-state-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const config = lab();
  config.stateFile = join(dir, 'state.sqlite');
  const store = new Store(config.stateFile);
  store.pause('*', 'global rows belong to every flow');
  assert.deepEqual(store.otherFlows('demo-flow'), []);
  store.setCursor('demo-flow', 'enabledAt', '2026-11-14T00:00:00Z');
  assert.deepEqual(store.otherFlows('demo-flow'), []);
  store.setCursor('other-flow', 'enabledAt', '2026-11-14T00:00:00Z');
  store.addPair('third-flow', 'bbbbbbbbbbbbbbbbbbbbbbbb', '777');
  assert.deepEqual(store.otherFlows('demo-flow'), ['other-flow', 'third-flow']);
  store.close();
  const run = cli(t, config);
  for (const command of [['status'], ['pause'], ['backup'], ['adopt-apply', '--plan', join(dir, 'plan.json')]]) {
    const result = run(...command);
    assert.equal(result.status, 1, command.join(' '));
    assert.match(result.stderr, /holds flow other-flow, third-flow, not demo-flow/, command.join(' '));
  }
  const reopened = new Store(config.stateFile);
  t.after(() => reopened.close());
  assert.equal(reopened.pauseReason('demo-flow'), '*: global rows belong to every flow', 'The refused pause wrote nothing');
});

test('FT7 review M1: configuration paths with control characters are refused by the validator', () => {
  for (const bad of ['/var/lib/x.sqlite\nflow=alpha', '/var/lib/x.sqlite\r', '/etc/x\u0000.env', '/etc/x\u007f.env', '/etc/x\t.env']) {
    assert.equal(safePath(bad), false, JSON.stringify(bad));
    for (const set of [(c: SyncConfig) => { c.stateFile = bad; }, (c: SyncConfig) => { c.jira.credentialsFile = bad; }, (c: SyncConfig) => { c.trello.credentialsFile = bad; }, (c: SyncConfig) => { c.soak = {stateFile: bad, allowBoardId: c.trello.boardId, allowProjectId: c.jira.projectId}; }]) {
      const config = lab(); set(config);
      assert.throws(() => validateConfig(config, [demoEntry]), /Invalid configuration/, JSON.stringify(bad));
    }
  }
  assert.equal(safePath('/var/lib/jt-sync-engine/demo-flow.sqlite'), true);
  assert.equal(safePath('~/state/x.sqlite'), true);
});

test('FT7 review M4: soak refuses an engine or soak state file that holds another flow before any soak work', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-ft7-soak-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const config = lab();
  config.stateFile = join(dir, 'engine.sqlite'); config.soak = {stateFile: join(dir, 'soak.sqlite'), allowBoardId: config.trello.boardId, allowProjectId: config.jira.projectId, runId: 'offline-review'};
  config.jira.credentialsFile = join(dir, 'missing-jira.env'); config.trello.credentialsFile = join(dir, 'missing-trello.env');
  const engine = new Store(config.stateFile); engine.pause('*', 'offline test'); engine.close();
  const soakState = new Store(config.soak!.stateFile); soakState.setCursor('other-flow', 'enabledAt', '2026-11-14'); soakState.close();
  const run = cli(t, config);
  for (const action of [['soak', 'step', '--create'], ['soak', 'report'], ['soak', 'init']]) {
    const refused = run(...action);
    assert.equal(refused.status, 1, action.join(' '));
    assert.match(refused.stderr, /soak\.sqlite holds flow other-flow, not demo-flow/, action.join(' '));
  }
  const check = new DatabaseSync(config.soak!.stateFile, {readOnly: true});
  assert.equal(check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'soak%'").get()?.n, 0, 'No soak table was created, so no soak work ran');
  check.close();
  // The engine state holding another flow is refused as well.
  const other = new Store(config.stateFile); other.setCursor('third-flow', 'enabledAt', '2026-11-14'); other.close();
  const both = run('soak', 'report');
  assert.equal(both.status, 1); assert.match(both.stderr, /engine\.sqlite holds flow third-flow, not demo-flow/);
});
