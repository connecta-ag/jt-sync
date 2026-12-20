// Behavioural tests of the web app's pure modules (no browser, no DOM): the settings editor model, the onboarding
// model, route matching and formatting. Drafts start from the seeded staging flow, built as the server builds them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { intakeWorstCase } from '../../sync/intake.ts';
import type { StatusDiscovery, UserDiscovery } from '../server/api-types.ts';
import { editableOf } from '../server/config-edit.ts';
import { fmtDuration, fmtNumber, relative } from '../web/src/format.ts';
import { flowNameProblem, RESERVED_FLOWS, suggestFlowName, unmapped } from '../web/src/onboarding-model.ts';
import { matchRoute, onLinkClick } from '../web/src/router.ts';
import { applyStatusDiscovery, applyUserDiscovery, budget, canonical, intakeLimit, lineDiff, sectionOf, toggleStatus, type Draft } from '../web/src/settings-model.ts';
import { SEED_FLOWS } from './seed.ts';

const draft = (): Draft => editableOf(SEED_FLOWS.find(entry => entry.config.flow === 'staging')!.config);

// ---- settings-model ---------------------------------------------------------------------------------
test('canonical: key order and undefined members do not make a draft dirty, any value change does', () => {
  assert.equal(canonical({ b: 1, a: [1, { d: null, c: 'x' }] }), canonical({ a: [1, { c: 'x', d: null }], b: 1 }));
  assert.equal(canonical({ a: 1, gone: undefined }), canonical({ a: 1 }));
  assert.notEqual(canonical([1, 2]), canonical([2, 1]), 'array order is a change');
  assert.equal(canonical(undefined), 'null');
  const installed = draft(), edited = structuredClone(installed);
  assert.equal(canonical(edited), canonical(installed));
  edited.pollIntervalMs = 60_000;
  assert.notEqual(canonical(edited), canonical(installed));
});

test('budget: intake per cycle × the engine worst case, refused above the intake limit', () => {
  const d = draft(), worst = intakeWorstCase(d);
  assert.deepEqual(budget(d), { worst, total: d.intakePerCycle * worst, ok: d.intakePerCycle * worst <= intakeLimit });
  d.intakePerCycle = Math.floor(intakeLimit / worst);
  assert.equal(budget(d).ok, true);
  d.intakePerCycle += 1;
  assert.equal(budget(d).ok, false);
  d.customFields.push(...SEED_FLOWS[0]!.config.customFields!);
  assert.ok(budget(d).worst > worst, 'custom field mappings raise the worst case');
});

test('toggleStatus: maps an unmapped list, moves the default, and drops a list without statuses', () => {
  const d = draft(), [backlog, todo] = d.trello.lists;
  d.status.lists = d.status.lists.filter(l => l.listId !== backlog!.id);
  toggleStatus(d, backlog!.id, '10100');
  assert.deepEqual(d.status.lists.at(-1), { listId: backlog!.id, name: 'Backlog', statusIds: ['10100'], defaultStatusId: '10100' });
  const row = () => d.status.lists.find(l => l.listId === todo!.id);
  assert.deepEqual([row()!.statusIds, row()!.defaultStatusId], [['10000', '10101'], '10000']);
  toggleStatus(d, todo!.id, '10000');
  assert.deepEqual([row()!.statusIds, row()!.defaultStatusId], [['10101'], '10101'], 'the default moves to the remaining status');
  toggleStatus(d, todo!.id, '3');
  assert.deepEqual(row()!.statusIds, ['10101', '3']);
  toggleStatus(d, todo!.id, '10101');
  toggleStatus(d, todo!.id, '3');
  assert.equal(row(), undefined, 'the last status off removes the mapping');
  toggleStatus(d, 'unknown-list', '3');
  assert.equal(d.status.lists.at(-1)!.name, 'unknown-list', 'an unknown list id names itself');
});

test('applyStatusDiscovery: refreshes names, drops closed lists, and reports new and gone lists and statuses', () => {
  const d = draft(), [backlog, todo] = d.trello.lists;
  const found: StatusDiscovery = {
    readAt: '2026-02-01T00:00:00.000Z',
    lists: [{ id: backlog!.id, name: 'Icebox', closed: true }, { id: todo!.id, name: 'Next', closed: false }, { id: 'new-list', name: 'QA', closed: false },
      ...d.trello.lists.slice(2)],
    statuses: Object.entries(d.status.statusNames).filter(([id]) => id !== '10103').map(([id, name]) => ({ id, name, category: 'new' }))
      .concat({ id: '10200', name: 'Waiting', category: 'indeterminate' })
  };
  const notes = applyStatusDiscovery(d, found);
  assert.deepEqual(notes, [
    'New Trello lists: QA (not mapped yet)', 'Mappings removed for closed or deleted lists: Backlog', 'New Jira statuses: Waiting',
    'Mapped statuses no longer in the Jira workflow: Blocked', 'The default intake list is closed or gone: choose another one'
  ]);
  assert.equal(d.trello.listsResolvedAt, found.readAt);
  assert.equal(d.status.resolvedAt, found.readAt);
  assert.equal(d.status.lists.some(l => l.listId === backlog!.id), false);
  assert.equal(d.status.lists.find(l => l.listId === todo!.id)!.name, 'Next');
  assert.equal(d.status.statusNames['10103'], 'Blocked', 'a mapped status keeps its last known name');
  assert.equal(d.status.statusNames['10200'], 'Waiting');
  assert.deepEqual(applyStatusDiscovery(draft(), { readAt: 'x', lists: draft().trello.lists, statuses: Object.entries(draft().status.statusNames).map(([id, name]) => ({ id, name, category: 'new' })) }), []);
});

test('applyUserDiscovery: adds only new matches, unconfirmed, once', () => {
  const d = draft(), before = d.users.length;
  const known = d.users[0]!;
  const found = { users: [{ ...known, isNew: false, onBoard: true }, { ...known, isNew: true, onBoard: true },
    { trelloMemberId: 'm-new', jiraAccountId: 'a-new', displayName: 'New Teammate', confirmed: true, isNew: true, onBoard: true }] } as UserDiscovery;
  assert.deepEqual(applyUserDiscovery(d, found), ['m-new']);
  assert.equal(d.users.length, before + 1);
  assert.deepEqual(d.users.at(-1), { trelloMemberId: 'm-new', jiraAccountId: 'a-new', displayName: 'New Teammate', confirmed: false });
  assert.deepEqual(applyUserDiscovery(d, found), [], 'a second run adds nothing');
});

test('lineDiff: changes with two lines of context, collapsed stretches, and a size guard', () => {
  const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n'), after = before.replace('e', 'E');
  assert.deepEqual(lineDiff(before, after), [
    { kind: '…', text: '' }, { kind: ' ', text: 'c' }, { kind: ' ', text: 'd' }, { kind: '-', text: 'e' }, { kind: '+', text: 'E' },
    { kind: ' ', text: 'f' }, { kind: ' ', text: 'g' }, { kind: '…', text: '' }
  ]);
  assert.deepEqual(lineDiff(before, before), [{ kind: '…', text: '' }]);
  assert.deepEqual(lineDiff('', 'x'), [{ kind: '-', text: '' }, { kind: '+', text: 'x' }]);
  const big = 'x\n'.repeat(2001);
  assert.deepEqual(lineDiff(big, big), [{ kind: '…', text: 'Too large for a line diff' }]);
});

test('sectionOf: error paths land in their settings section', () => {
  const cases: [string, string][] = [['status.lists[0]', 'lists'], ['trello.defaultListId', 'lists'], ['users[2].jiraAccountId', 'people'], ['labels.map', 'labels'],
    ['due.time', 'labels'], ['customFields[0]', 'fields'], ['footerFields', 'fields'], ['pollIntervalMs', 'general'], ['', 'general']];
  for (const [path, section] of cases) assert.equal(sectionOf(path), section, path);
});

// ---- onboarding-model -------------------------------------------------------------------------------
test('suggestFlowName: lower-case, dashes for other characters, trimmed, at most 32 characters', () => {
  assert.equal(suggestFlowName('ACME'), 'acme');
  assert.equal(suggestFlowName('_My Proj_2_'), 'my-proj-2');
  assert.equal(suggestFlowName('A'.repeat(40)), 'a'.repeat(32));
  assert.equal(suggestFlowName('___'), '');
});

test('flowNameProblem: empty, malformed, reserved and taken names are refused with a reason', () => {
  assert.equal(flowNameProblem('', []), 'Choose a flow name');
  for (const bad of ['Bad_Name', '-lead', 'a'.repeat(33), 'with space']) assert.match(flowNameProblem(bad, [])!, /^Lower-case letters/, bad);
  for (const reserved of RESERVED_FLOWS) assert.equal(flowNameProblem(reserved, []), `${reserved} is reserved`);
  assert.equal(flowNameProblem('demo', ['demo']), 'A flow named demo exists already');
  for (const ok of ['acme', 'mobile-app', '1st', 'a'.repeat(32)]) assert.equal(flowNameProblem(ok, ['demo']), null, ok);
});

test('unmapped: open lists without a status and statuses without a list, by name', () => {
  const d = draft();
  assert.deepEqual(unmapped(d), { lists: [], statuses: [] });
  d.trello.lists.push({ id: 'qa', name: 'QA', closed: false }, { id: 'old', name: 'Old ideas', closed: true });
  d.status.statusNames['10200'] = 'Waiting for customer';
  assert.deepEqual(unmapped(d), { lists: ['QA'], statuses: ['Waiting for customer'] });
});

// ---- router -----------------------------------------------------------------------------------------
test('matchRoute: every page, optional trailing slash, flow names, and a not-found fallback', () => {
  const cases: [string, ReturnType<typeof matchRoute>][] = [
    ['/', { name: 'overview' }], ['', { name: 'overview' }], ['/flows/new', { name: 'new-flow' }], ['/flows/new/', { name: 'new-flow' }],
    ['/credentials', { name: 'credentials' }], ['/alerts/', { name: 'alerts' }], ['/setup', { name: 'setup' }],
    ['/flows/demo', { name: 'flow', flow: 'demo' }], ['/flows/mobile-app/', { name: 'flow', flow: 'mobile-app' }],
    ['/flows/demo/settings', { name: 'settings', flow: 'demo' }], ['/flows/demo/settings/', { name: 'settings', flow: 'demo' }],
    [`/flows/${'a'.repeat(32)}`, { name: 'flow', flow: 'a'.repeat(32) }],
    [`/flows/${'a'.repeat(33)}`, { name: 'not-found' }], ['/flows/Demo', { name: 'not-found' }], ['/flows/demo/writes', { name: 'not-found' }],
    ['/flows', { name: 'not-found' }], ['/flows/', { name: 'not-found' }], ['/nope', { name: 'not-found' }], ['/credentials/x', { name: 'not-found' }]
  ];
  for (const [path, route] of cases) assert.deepEqual(matchRoute(path), route, path);
});

test('onLinkClick: modified, non-primary and handled clicks keep the browser behaviour', () => {
  for (const modifier of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { defaultPrevented: true }]) {
    let prevented = false;
    const event = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, ...modifier, preventDefault: () => { prevented = true; } };
    onLinkClick(event as unknown as Parameters<typeof onLinkClick>[0], '/alerts');
    assert.equal(prevented, false, JSON.stringify(modifier));
  }
});

// ---- format -----------------------------------------------------------------------------------------
test('relative: missing and invalid times, just now, past and future units', () => {
  const now = Date.parse('2026-06-01T12:00:00.000Z');
  assert.equal(relative(null, now), 'never');
  assert.equal(relative(undefined, now), 'never');
  assert.equal(relative('not a date', now), 'unknown');
  assert.equal(relative(now - 4_999, now), 'just now');
  assert.equal(relative(now + 4_999, now), 'just now');
  assert.equal(relative(now - 12_000, now), '12 s ago');
  assert.equal(relative(new Date(now - 4 * 60_000).toISOString(), now), '4 min ago');
  assert.equal(relative(now - 3 * 3_600_000, now), '3 h ago');
  assert.equal(relative(now - 2 * 86_400_000, now), '2 d ago');
  assert.equal(relative(now + 4 * 60_000, now), 'in 4 min');
  assert.equal(relative(now - 59_000, now), '59 s ago');
  assert.equal(relative(now - 60_000, now), '1 min ago');
});

test('fmtDuration and fmtNumber: whole minutes, whole seconds, else milliseconds; grouped numbers', () => {
  assert.deepEqual([60_000, 300_000, 30_000, 1_000, 1_500, 0].map(fmtDuration), ['1 min', '5 min', '30 s', '1 s', '1500 ms', '0 min']);
  assert.equal(fmtNumber(1_234_567), '1,234,567');
  assert.equal(fmtNumber(0), '0');
});
