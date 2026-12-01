// The approved flows registry of a managed host (JT_SYNC_APPROVED_FLOWS or /etc/jt-sync-engine/approved-flows.json)
// and standalone mode without one. Every id here is made up.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConfigError, configuredApprovedFlows, loadApprovedFlows, loadConfig, parseApprovedFlows, validateConfig, type SyncConfig } from '../config.ts';
import { demoConfig, demoConfigFile, demoEntry } from './fixture.ts';

const entry = {flow: 'acme', label: 'ACME Board', jiraSite: 'https://example.atlassian.net', boardId: 'abcdefabcdefabcdefabcdef', boardShortLink: 'AcMe1234', projectId: '13001', projectKey: 'ACME',
  issueType: {id: '10000', name: 'Task'}, approvedBy: 'admin', approvedAt: '2026-11-30T12:00:00.000Z'};
const registry = (...flows: unknown[]) => JSON.stringify({version: 1, flows});

function file(t: test.TestContext, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-registry-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'approved-flows.json');
  writeFileSync(path, content);
  return path;
}
/** The demo configuration renamed to the registry entry's flow, board and project. */
function acme(): SyncConfig {
  const c = structuredClone(demoConfig(false, [demoEntry]));
  c.flow = 'acme';
  Object.assign(c.jira, {projectKey: 'ACME', projectId: '13001'});
  Object.assign(c.trello, {boardId: entry.boardId, boardShortLink: entry.boardShortLink});
  c.allowlist = {boardIds: [entry.boardId], projectIds: ['13001']};
  return c;
}
function withRegistryEnv(t: test.TestContext, value: string | undefined): void {
  const before = process.env.JT_SYNC_APPROVED_FLOWS;
  t.after(() => { if (before === undefined) delete process.env.JT_SYNC_APPROVED_FLOWS; else process.env.JT_SYNC_APPROVED_FLOWS = before; });
  if (value === undefined) delete process.env.JT_SYNC_APPROVED_FLOWS; else process.env.JT_SYNC_APPROVED_FLOWS = value;
}

test('Registry: a missing file approves nothing; entries are read in order and frozen', t => {
  assert.deepEqual(loadApprovedFlows(join(tmpdir(), 'jt-sync-no-such-dir', 'approved-flows.json')), []);
  const flows = loadApprovedFlows(file(t, registry(entry, {...entry, flow: 'beta-2', label: 'Beta', boardId: 'abcdefabcdefabcdefabcde0', boardShortLink: 'Beta1234', projectId: '13002', projectKey: 'BETA', issueType: {id: '10001', name: 'Story'}})));
  assert.deepEqual(flows.map(item => item.flow), ['acme', 'beta-2']);
  assert.ok(Object.isFrozen(flows) && Object.isFrozen(flows.at(-1)));
  assert.deepEqual(flows.at(-1)!.issueType, {id: '10001', name: 'Story'});
});

test('Registry: validateConfig and loadConfig enforce an explicit list and the JT_SYNC_APPROVED_FLOWS file', t => {
  const path = file(t, registry(entry));
  assert.throws(() => validateConfig(acme(), []), /not an approved flow \(approved: none\)/);
  validateConfig(acme(), loadApprovedFlows(path));
  // An issue type other than the approved one is not the approved flow.
  assert.throws(() => validateConfig({...acme(), jira: {...acme().jira, issueType: {id: '10001', name: 'Story'}}}, loadApprovedFlows(path)), /not an approved flow/);
  // The default list comes from JT_SYNC_APPROVED_FLOWS (as the host scripts set it).
  withRegistryEnv(t, path);
  validateConfig(acme());
  const config = file(t, JSON.stringify(acme()));
  assert.equal(loadConfig(config).flow, 'acme');
  // The demo flow is not in this registry: refused although its configuration alone is valid.
  assert.throws(() => demoConfig(), /not an approved flow \(approved: ACME Board\)/);
  // A registry configured but missing approves nothing.
  process.env.JT_SYNC_APPROVED_FLOWS = join(tmpdir(), 'jt-sync-no-such-dir', 'approved-flows.json');
  assert.throws(() => loadConfig(config), /approved: none/);
  // A malformed registry refuses every configuration: never silently skipped.
  process.env.JT_SYNC_APPROVED_FLOWS = path;
  writeFileSync(path, '{"version": 1, "flows": [');
  assert.throws(() => loadConfig(config), (error: unknown) => error instanceof ConfigError && /not JSON/.test(error.message));
});

test('Standalone mode: without a registry the configuration alone decides, the allowlist still holds', t => {
  withRegistryEnv(t, undefined);
  // The default host file does not exist on a developer machine or CI runner.
  if (configuredApprovedFlows() !== undefined) return t.skip('a host registry exists at the default path');
  assert.equal(loadConfig(demoConfigFile).flow, 'demo-flow');
  validateConfig(acme());
  const wide = acme();
  wide.allowlist.boardIds.push('abcdefabcdefabcdefabcde9');
  assert.throws(() => validateConfig(wide), /^Error: Invalid configuration$|Invalid configuration/);
  const other = acme();
  other.allowlist.projectIds = ['20001'];
  assert.throws(() => validateConfig(other), /Invalid configuration/);
  const missingType = acme() as unknown as {jira: Record<string, unknown>};
  delete missingType.jira.issueType;
  assert.throws(() => validateConfig(missingType), /Invalid configuration/);
});

test('Registry: malformed files and entries are refused', () => {
  const bad: [string, RegExp][] = [
    ['not json', /not JSON/],
    ['[]', /expected \{"version": 1/],
    [JSON.stringify({version: 2, flows: []}), /expected/],
    [JSON.stringify({version: 1, flows: [], extra: 1}), /expected/],
    [JSON.stringify({version: 1, flows: {}}), /expected/],
    ...([
      {...entry, flow: 'soak'}, {...entry, flow: 'shared'}, {...entry, flow: 'new'}, {...entry, flow: 'Bad'}, {...entry, flow: '-x'}, {...entry, flow: 'a'.repeat(33)},
      {...entry, label: ''}, {...entry, label: '  '}, {...entry, label: 'Line\nbreak'}, {...entry, label: 'x'.repeat(81)},
      {...entry, boardId: 'ABCDEFabcdefabcdefabcdef'}, {...entry, boardId: 'abc'}, {...entry, boardShortLink: 'short'}, {...entry, boardShortLink: 'AcMe12/4'},
      {...entry, projectId: 'x13001'}, {...entry, projectId: 13001}, {...entry, projectKey: 'acme'}, {...entry, projectKey: '1ACME'},
      {...entry, issueType: {id: 'x', name: 'Task'}}, {...entry, issueType: {id: '10000', name: ''}}, {...entry, issueType: {id: '10000', name: 'Task', extra: 1}},
      (({issueType: _, ...rest}) => rest)(entry),
      {...entry, approvedBy: ''}, {...entry, approvedBy: 'a b'}, {...entry, approvedAt: 'yesterday'}, {...entry, approvedAt: '2026-11-30 12:00:00'},
      {...entry, extra: true}, (({approvedBy: _, ...rest}) => rest)(entry), null, 'acme'
    ].map((item): [string, RegExp] => [registry(item), /entry 1 is malformed/]))
  ];
  for (const [text, message] of bad) assert.throws(() => parseApprovedFlows(text), (error: unknown) => error instanceof ConfigError && message.test(error.message), text);
  // The former lab name is an ordinary flow name now.
  assert.equal(parseApprovedFlows(registry({...entry, flow: 'demo-flow'}))[0]!.flow, 'demo-flow');
  // Duplicates within the file, for every identity field.
  const other = {...entry, flow: 'other', boardId: 'abcdefabcdefabcdefabcde1', boardShortLink: 'Other123', projectId: '13009', projectKey: 'OTHER'};
  for (const [key, value] of [['flow', 'acme'], ['boardId', entry.boardId], ['boardShortLink', entry.boardShortLink], ['projectId', entry.projectId], ['projectKey', entry.projectKey]] as const) {
    assert.throws(() => parseApprovedFlows(registry(entry, {...other, [key]: value})), new RegExp(`${key} of flow (acme|other) is already approved`), key);
  }
  assert.equal(parseApprovedFlows(registry()).length, 0);
});
