// A host-shaped fixture for the UI server: /etc/jt-sync-engine and /var/lib/jt-sync-engine in a temporary directory,
// seeded from apps/sync/test/demo-flow.json through the engine's own Store. Used by the tests and by `pnpm ui:dev`.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApprovedFlowRegistryEntry, SyncConfig } from '../../sync/config.ts';
import { Store } from '../../sync/store.ts';

export const TEST_JIRA_SITE = 'https://example.atlassian.net';
export const TEST_ORIGIN = 'https://jt-sync.example.com';
export const secretOldValue = 'OLD-VALUE-must-never-leave-the-server';

const demoTemplate = JSON.parse(readFileSync(fileURLToPath(new URL('../../sync/test/demo-flow.json', import.meta.url)), 'utf8')) as SyncConfig;
const iso = (ms: number) => new Date(ms).toISOString();

interface FlowSpec {
  flow: string; label: string; projectKey: string; projectId: string;
  boardId: string; boardShortLink: string;
  customFields?: SyncConfig['customFields']; footerFields?: SyncConfig['footerFields'];
  users?: SyncConfig['users'];
}

const SPECS: FlowSpec[] = [
  {
    flow: 'demo', label: 'Demo Board', projectKey: 'DEMO', projectId: '20001',
    boardId: '000000000000000000000001', boardShortLink: 'DeMo1234',
    customFields: demoTemplate.customFields, footerFields: demoTemplate.footerFields
  },
  {
    flow: 'mobile-app', label: 'Mobile App', projectKey: 'MOB', projectId: '20002',
    boardId: '000000000000000000000002', boardShortLink: 'MoBl1234',
    customFields: [], footerFields: [],
    users: [
      { trelloMemberId: '0000000000000000000000c1', jiraAccountId: '712020:00000000-0000-4000-8000-0000000000c1', displayName: 'Alice Example', confirmed: false },
      { trelloMemberId: '0000000000000000000000c2', jiraAccountId: '712020:00000000-0000-4000-8000-0000000000c2', displayName: 'Bob Example', confirmed: false }
    ]
  },
  {
    flow: 'ops', label: 'Operations', projectKey: 'OPS', projectId: '20003',
    boardId: '000000000000000000000003', boardShortLink: 'OpEr1234',
    customFields: [], footerFields: []
  },
  {
    flow: 'staging', label: 'Staging', projectKey: 'STG', projectId: '20004',
    boardId: '000000000000000000000004', boardShortLink: 'StAg1234',
    customFields: [], footerFields: [],
    users: [
      { trelloMemberId: '0000000000000000000000d1', jiraAccountId: '712020:00000000-0000-4000-8000-0000000000d1', displayName: 'Alice Example', confirmed: true },
      { trelloMemberId: '0000000000000000000000d2', jiraAccountId: '712020:00000000-0000-4000-8000-0000000000d2', displayName: 'Bob Example', confirmed: true },
      { trelloMemberId: '0000000000000000000000d3', jiraAccountId: '712020:00000000-0000-4000-8000-0000000000d3', displayName: 'Sync Bot', confirmed: false }
    ]
  }
];

function buildConfig(spec: FlowSpec, index: number): SyncConfig {
  const cfg = structuredClone(demoTemplate);
  const prefix = `0000000000000000000${index + 1}00`;
  const lists = [
    { id: `${prefix}a1`, name: 'Backlog', closed: false },
    { id: `${prefix}a2`, name: 'To Do', closed: false },
    { id: `${prefix}a3`, name: 'In Progress', closed: false },
    { id: `${prefix}a4`, name: 'Blocked', closed: false },
    { id: `${prefix}a5`, name: 'In Review', closed: false },
    { id: `${prefix}a6`, name: 'Done', closed: false }
  ];
  cfg.flow = spec.flow;
  cfg.jira = {
    site: TEST_JIRA_SITE,
    projectKey: spec.projectKey,
    projectId: spec.projectId,
    issueType: { id: '10000', name: 'Task' },
    credentialsFile: `/etc/jt-sync-engine/flows/${spec.flow}/jira.env`
  };
  cfg.trello = {
    boardShortLink: spec.boardShortLink,
    boardId: spec.boardId,
    lists,
    listsResolvedAt: '2026-01-05T11:01:09.095Z',
    defaultListId: lists[0]!.id,
    credentialsFile: `/etc/jt-sync-engine/flows/${spec.flow}/trello.env`
  };
  cfg.status = {
    resolvedAt: '2026-01-05T15:30:00.000Z',
    doneStatusId: '10001',
    statusNames: {
      '10100': 'Backlog',
      '10101': 'Selected for Development',
      '10000': 'To Do',
      '3': 'In Progress',
      '10506': 'Doing',
      '10103': 'Blocked',
      '10102': 'In Review',
      '10001': 'Done'
    },
    lists: [
      { listId: lists[0]!.id, name: 'Backlog', statusIds: ['10100'], defaultStatusId: '10100' },
      { listId: lists[1]!.id, name: 'To Do', statusIds: ['10000', '10101'], defaultStatusId: '10000' },
      { listId: lists[2]!.id, name: 'In Progress', statusIds: ['3', '10506'], defaultStatusId: '3' },
      { listId: lists[3]!.id, name: 'Blocked', statusIds: ['10103'], defaultStatusId: '10103' },
      { listId: lists[4]!.id, name: 'In Review', statusIds: ['10102'], defaultStatusId: '10102' },
      { listId: lists[5]!.id, name: 'Done', statusIds: ['10001'], defaultStatusId: '10001' }
    ]
  };
  cfg.allowlist = { boardIds: [spec.boardId], projectIds: [spec.projectId] };
  cfg.stateFile = `/var/lib/jt-sync-engine/${spec.flow}.sqlite`;
  cfg.due = { timeZone: 'UTC', time: '17:00' };
  cfg.customFields = spec.customFields ? structuredClone(spec.customFields) : [];
  cfg.footerFields = spec.footerFields ? structuredClone(spec.footerFields) : [];
  if (spec.users) cfg.users = structuredClone(spec.users);
  return cfg;
}

export const SEED_FLOWS: { label: string; config: SyncConfig }[] = SPECS.map((spec, i) => ({ label: spec.label, config: buildConfig(spec, i) }));

export interface Seeded { etcDir: string; stateDir: string; now: number }

/**
 * demo: healthy, 3 pairs (one suspended, one with a held field), writes, counters with a 429, intake, unmapped.
 * mobile-app: paused. ops: last cycle 5 minutes ago (stale at a 30 s poll interval). staging: configured, never started.
 * Ignored on purpose: root config.json, flows/soak, flows/new, flows/Bad_Name, flows/notes.txt, soak.sqlite, orphan.sqlite, backups/.
 */
export function seedFixture(root: string, now = Date.now()): Seeded {
  const etcDir = join(root, 'etc'), stateDir = join(root, 'state');
  for (const dir of [etcDir, stateDir, join(etcDir, 'flows', 'soak'), join(etcDir, 'flows', 'new'), join(etcDir, 'flows', 'Bad_Name'), join(stateDir, 'backups')]) {
    mkdirSync(dir, { recursive: true });
  }
  const approvedEntries: ApprovedFlowRegistryEntry[] = SEED_FLOWS.map(({ label, config }) => ({
    flow: config.flow, label, jiraSite: config.jira.site,
    boardId: config.trello.boardId, boardShortLink: config.trello.boardShortLink,
    projectId: config.jira.projectId, projectKey: config.jira.projectKey,
    issueType: { ...config.jira.issueType },
    approvedBy: 'admin', approvedAt: iso(now - 86_400_000)
  }));
  writeFileSync(join(etcDir, 'approved-flows.json'), JSON.stringify({ version: 1, flows: approvedEntries }, null, 2) + '\n');
  const instanceFile = join(etcDir, 'instance.json');
  writeFileSync(instanceFile, JSON.stringify({ jiraSite: TEST_JIRA_SITE, publicUrl: TEST_ORIGIN }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(instanceFile, 0o600);

  for (const { config } of SEED_FLOWS) {
    mkdirSync(join(etcDir, 'flows', config.flow), { recursive: true });
    writeFileSync(join(etcDir, 'flows', config.flow, 'config.json'), JSON.stringify(config, null, 2) + '\n');
  }
  // Ignored legacy/reserved paths: root config.json, soak, new, notes.txt.
  writeFileSync(join(etcDir, 'config.json'), JSON.stringify(SEED_FLOWS[0]!.config));
  writeFileSync(join(etcDir, 'flows', 'soak', 'config.json'), JSON.stringify(SEED_FLOWS[0]!.config));
  writeFileSync(join(etcDir, 'flows', 'new', 'config.json'), JSON.stringify(SEED_FLOWS[0]!.config));
  writeFileSync(join(etcDir, 'flows', 'notes.txt'), 'not a flow');
  writeFileSync(join(etcDir, 'flows', 'demo', 'jira.env'), 'JIRA_EMAIL=never-read@example.invalid\nJIRA_API_TOKEN=never-read-token-0123456789\n', { mode: 0o600 });
  chmodSync(join(etcDir, 'flows', 'demo', 'jira.env'), 0o600);
  const day = iso(now).slice(0, 10);

  const demo = new Store(join(stateDir, 'demo.sqlite'));
  const ids = ['aaaaaaaaaaaaaaaaaaaaaaa1', 'aaaaaaaaaaaaaaaaaaaaaaa2', 'aaaaaaaaaaaaaaaaaaaaaaa3'];
  const pairs = ids.map((card, index) => demo.addPair('demo', card, String(20001 + index), now - 86_400_000 + index));
  pairs.forEach((pair, index) => {
    demo.setPairDetails(pair.id, `DEMO-${101 + index}`, `https://trello.com/c/Short${index}xy/${101 + index}-card`);
    demo.setBaseline(pair.id, 'title', ['Quarterly report', 'Fix login flow', 'Archived idea'][index]);
  });
  demo.holdBaseline(pairs[1]!.id, 'description', 'x', 'Unsupported rich text: table');
  demo.suspend(pairs[2]!.id, 'Card archived', now - 3_600_000);
  demo.hold('trello', 'bbbbbbbbbbbbbbbbbbbbbbb9', 'create', 'Copy rule: a second card with the same title');
  const writes: [number, string, 'jira' | 'trello', 'applied' | 'rejected' | 'deferred', number | null][] = [
    [pairs[0]!.id, 'title', 'jira', 'applied', 200], [pairs[0]!.id, 'status', 'trello', 'applied', 200],
    [pairs[1]!.id, 'description', 'jira', 'rejected', 400], [pairs[1]!.id, 'due', 'trello', 'deferred', null]
  ];
  writes.forEach(([pair, field, provider, outcome, status], index) =>
    demo.logWrite({ time: now - 60_000 + index, flow: 'demo', cycle: 'cycle-1', pair, field, oldValue: secretOldValue, newValue: 'new', status, outcome, provider }));
  demo.addRequestCounters([
    { provider: 'jira', day, requestsSent: 120, rateLimited: 0, failedConnections: 0, timeouts: 1, serverErrors: 0, readRetries: 2, tokenRemainingMin: null, tokenMax: null },
    { provider: 'trello', day, requestsSent: 300, rateLimited: 2, failedConnections: 0, timeouts: 0, serverErrors: 1, readRetries: 0, tokenRemainingMin: null, tokenMax: null },
    { provider: 'jira', day: '2020-01-01', requestsSent: 999, rateLimited: 9, failedConnections: 0, timeouts: 0, serverErrors: 0, readRetries: 0, tokenRemainingMin: null, tokenMax: null }
  ]);
  demo.setCursor('demo', 'enabledAt', iso(now - 7 * 86_400_000));
  demo.setCursor('demo', 'completedCycles', 1234);
  demo.setCursor('demo', 'lastCycle', { id: 'cycle-1', startedAt: iso(now - 12_000), finishedAt: iso(now - 10_000), status: 'complete' });
  demo.setCursor('demo', 'intakeView', {
    waiting: [{ provider: 'jira', id: '20009', title: 'Waiting issue' }],
    held: [{ provider: 'trello', id: 'bbbbbbbbbbbbbbbbbbbbbbb9', title: 'Duplicate card', reason: 'Copy rule: a second card with the same title' }]
  });
  demo.noteUnmapped('demo', 'person', 'trello', 'cccccccccccccccccccccccc', 'Ada Example');
  demo.noteUnmapped('demo', 'label', 'jira', 'needs-review', 'needs-review');
  demo.createIntent('demo', 'trello', 'bbbbbbbbbbbbbbbbbbbbbbb9', 'jira', now - 30_000);
  demo.close();

  const mobile = new Store(join(stateDir, 'mobile-app.sqlite'));
  mobile.pause('mobile-app', 'Maintenance window; owner pause');
  mobile.setCursor('mobile-app', 'completedCycles', 12);
  mobile.setCursor('mobile-app', 'lastCycle', { id: 'c', startedAt: iso(now - 20_000), finishedAt: iso(now - 19_000), status: 'complete' });
  mobile.close();

  const ops = new Store(join(stateDir, 'ops.sqlite'));
  const op = ops.addPair('ops', 'dddddddddddddddddddddddd', '30001', now - 1000);
  ops.setPairDetails(op.id, 'OPS-1', 'https://trello.com/c/Op1abcde/1-ops');
  ops.setCursor('ops', 'completedCycles', 77);
  ops.setCursor('ops', 'lastCycle', { id: 'o', startedAt: iso(now - 301_000), finishedAt: iso(now - 300_000), status: 'complete' });
  ops.close();

  // Never flows: soak state, an unrelated file and backups.
  for (const file of [join(stateDir, 'soak.sqlite'), join(stateDir, 'orphan.sqlite'), join(stateDir, 'backups', 'demo-20261130T000000Z.sqlite')]) {
    new Store(file).close();
  }
  return { etcDir, stateDir, now };
}
