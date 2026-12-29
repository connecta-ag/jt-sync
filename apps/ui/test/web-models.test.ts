// Behavioural tests of the web app's pure modules (no browser, no DOM): the settings editor model, the onboarding
// model, route matching and formatting. Drafts start from the seeded staging flow, built as the server builds them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { intakeWorstCase } from '../../sync/intake.ts';
import type { DiscoveredTrelloField, FlowDetail, ProposeResponse, StatusDiscovery, UserDiscovery } from '../server/api-types.ts';
import { editableOf } from '../server/config-edit.ts';
import { doneNotice, mappingNotices, mappingWarnings, matchOwnerOptions, namesPerson, ownerNotice, ownerPeople, proposeOwner } from '../server/mapping-rules.ts';
import { jobRefreshDelays, POLL_MS, signInAgain } from '../web/src/api.ts';
import { fmtDuration, fmtNumber, plural, relative } from '../web/src/format.ts';
import { deferredNote, durationHint, flowNameProblem, parseAdoptionOutcome, quietCompleteAdoption, RESERVED_FLOWS, suggestFlowName, wizardNotices } from '../web/src/onboarding-model.ts';
import { matchRoute, onLinkClick } from '../web/src/router.ts';
import { applyStatusDiscovery, applyUserDiscovery, asWritten, budget, canonical, intakeLimit, lineDiff, pruneOwner, sectionOf, setOwnerOption, toggleStatus, type Draft } from '../web/src/settings-model.ts';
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
    ['due.time', 'labels'], ['customFields[0]', 'fields'], ['footerFields', 'fields'], ['owner', 'people'], ['owner.options.1', 'people'], ['pollIntervalMs', 'general'], ['', 'general']];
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

test('mappingNotices and wizardNotices: notices track draft edits and disappear when fixed', () => {
  const d = draft();
  assert.deepEqual(mappingNotices(d), { lists: [], statuses: [], done: null });
  assert.deepEqual(mappingWarnings(d), []);
  d.trello.lists.push({ id: 'qa', name: 'QA', closed: false }, { id: 'old', name: 'Old ideas', closed: true });
  d.status.statusNames['10200'] = 'Waiting for customer';
  assert.deepEqual(mappingNotices(d), { lists: ['QA'], statuses: ['Waiting for customer'], done: null });
  const doneList = d.status.lists.find(l => l.statusIds.includes(d.status.doneStatusId))!;
  const doneId = d.status.doneStatusId, doneName = d.status.statusNames[doneId]!;
  toggleStatus(d, doneList.listId, doneId);
  assert.deepEqual(mappingNotices(d).done, { name: doneName });
  assert.equal(mappingWarnings(d).at(-1), `No Trello list shows the Done status “${doneName}”: map it to a list, or choose another Done status, on the Lists & statuses tab`);
  toggleStatus(d, doneList.listId, doneId);
  toggleStatus(d, 'qa', '10200');
  assert.deepEqual(mappingNotices(d), { lists: [], statuses: [], done: null });
  d.status.doneStatusId = '';
  assert.equal(doneNotice(mappingNotices(d).done!), 'No Done status is chosen: choose one on the Lists & statuses tab');

  const proposed = draft();
  proposed.status.lists = proposed.status.lists.filter(l => l.listId !== doneList.listId);
  const proposal: Pick<ProposeResponse, 'draft' | 'warnings' | 'fieldDiscovery'> = { draft: proposed, fieldDiscovery: { trello: [] } as unknown as ProposeResponse['fieldDiscovery'],
    warnings: [...mappingWarnings(proposed), '2 custom field matches found'] };
  const before = wizardNotices(proposed, proposal);
  assert.deepEqual([before.done, before.other], [{ name: doneName }, ['2 custom field matches found']]);
  const fixed = structuredClone(proposed);
  toggleStatus(fixed, doneList.listId, doneId);
  assert.deepEqual([wizardNotices(fixed, proposal).done, wizardNotices(fixed, proposal).other], [null, ['2 custom field matches found']]);
});

const owners: DiscoveredTrelloField = { id: 'f'.repeat(24), name: 'Task Owner ', type: 'list', options: [
  { id: 'o1', name: 'A. Smith' }, { id: 'o2', name: 'B. Jones' }, { id: 'o3', name: 'C. Weber' }, { id: 'o4', name: 'O. Groß' }, { id: 'o5', name: 'External' }, { id: 'o6', name: 'E. Müller' }] };
const team = [
  { trelloMemberId: 'm-as', jiraAccountId: 'a-as', displayName: 'Alice Smith', confirmed: true },
  { trelloMemberId: 'm-bj', jiraAccountId: 'a-bj', displayName: 'Bob Jones', confirmed: true },
  { trelloMemberId: 'm-cw', jiraAccountId: 'a-cw', displayName: 'Weber Clara', confirmed: true },
  { trelloMemberId: 'm-og', jiraAccountId: 'a-og', displayName: 'Otto Groß', confirmed: true },
  { trelloMemberId: 'm-em', jiraAccountId: 'a-em', displayName: 'Eva Müller', confirmed: true },
  { trelloMemberId: 'm-em2', jiraAccountId: 'a-em2', displayName: 'Erik Mueller', confirmed: true },
  { trelloMemberId: 'm-x', jiraAccountId: 'a-x', displayName: 'Xaver Smith', confirmed: false }
];

test('namesPerson, matchOwnerOptions, proposeOwner, ownerNotice: synthetic initial and surname matching', () => {
  const yes: [string, string][] = [['A. Smith', 'Alice Smith'], ['B. Jones', 'Bob Jones'], ['C. Weber', 'Weber Clara'], ['O. Groß', 'Otto Groß'],
    ['O. Gross', 'Otto Groß'], ['Smith, A.', 'Alice Smith'], ['A.Smith', 'Alice Smith'], ['Alice Smith', 'alice smith'], ['Smith', 'Alice Smith'], ['E. Muller', 'Eva Müller']];
  for (const [option, person] of yes) assert.equal(namesPerson(option, person), true, `${option} ↔ ${person}`);
  const no: [string, string][] = [['A. Smith', 'Xaver Smith'], ['A. S.', 'Alice Smith'], ['External', 'Alice Smith'], ['B. Jones', 'Bob'], ['C. Weber', 'Weber'], ['', 'Alice Smith']];
  for (const [option, person] of no) assert.equal(namesPerson(option, person), false, `${option} ↔ ${person}`);
  assert.deepEqual(matchOwnerOptions(owners.options, ownerPeople(team)), [
    { optionId: 'o1', trelloMemberId: 'm-as' }, { optionId: 'o2', trelloMemberId: 'm-bj' }, { optionId: 'o3', trelloMemberId: 'm-cw' },
    { optionId: 'o4', trelloMemberId: 'm-og' }, { optionId: 'o6', trelloMemberId: 'm-em' }]);
  const twoEvas = [...team, { trelloMemberId: 'm-em3', jiraAccountId: 'a-em3', displayName: 'Elena Müller', confirmed: true }];
  assert.ok(!matchOwnerOptions(owners.options, ownerPeople(twoEvas)).some(o => o.optionId === 'o6'));
  assert.deepEqual(matchOwnerOptions([{ id: 'a', name: 'Smith' }, { id: 'b', name: 'A. Smith' }], ownerPeople(team)), []);
  assert.equal(proposeOwner([owners], team)?.trelloFieldId, owners.id);
  assert.equal(proposeOwner([{ ...owners, name: 'Owner' }], team), undefined);
  assert.equal(proposeOwner([{ ...owners, type: 'text' }], team), undefined);
  assert.deepEqual(proposeOwner([owners], team.map(u => ({ ...u, confirmed: false })))?.options, []);
  assert.match(ownerNotice({ trelloFieldId: owners.id, options: [{ optionId: 'o1', trelloMemberId: 'm-as' }] }, [owners])!, /^Task owner field: 1 of 6 options have a person/);
  assert.equal(ownerNotice(undefined, [owners]), null);
});

test('pruneOwner, setOwnerOption and asWritten keep owner mapping valid against people table', () => {
  const d = draft();
  d.users = structuredClone(team);
  d.owner = { trelloFieldId: owners.id, options: [] };
  pruneOwner(d);
  assert.deepEqual(d.owner, { trelloFieldId: owners.id, options: [] });
  assert.equal(asWritten(d).owner, undefined);
  setOwnerOption(d, 'o1', 'm-as'); setOwnerOption(d, 'o2', 'm-bj');
  setOwnerOption(d, 'o3', 'm-as');
  assert.deepEqual(d.owner.options, [{ optionId: 'o2', trelloMemberId: 'm-bj' }, { optionId: 'o3', trelloMemberId: 'm-as' }]);
  setOwnerOption(d, 'o3', '');
  assert.deepEqual(d.owner.options, [{ optionId: 'o2', trelloMemberId: 'm-bj' }]);
  assert.equal(asWritten(d), d);
  setOwnerOption(d, 'o1', 'm-as');
  d.users.find(u => u.trelloMemberId === 'm-bj')!.confirmed = false;
  pruneOwner(d);
  assert.deepEqual(d.owner?.options, [{ optionId: 'o1', trelloMemberId: 'm-as' }]);
  d.users = d.users.filter(u => u.trelloMemberId !== 'm-as');
  pruneOwner(d);
  assert.equal(d.owner, undefined);
  d.owner = { trelloFieldId: owners.id, options: [] };
  d.users.forEach(u => { u.confirmed = false; });
  pruneOwner(d);
  assert.equal(d.owner, undefined);
});

test('quietCompleteAdoption, signInAgain, plural, parseAdoptionOutcome, deferredNote, durationHint, jobRefreshDelays', () => {
  const detail = (patch: Partial<{ completeAdoption: boolean; adoptionWaiting: number; draft: boolean }> = {}) =>
    ({ completeAdoption: patch.completeAdoption ?? true, adoptionWaiting: patch.adoptionWaiting ?? 0, summary: { draft: patch.draft ?? false } } as Pick<FlowDetail, 'completeAdoption' | 'adoptionWaiting'> & { summary: Pick<FlowDetail['summary'], 'draft'> });
  assert.equal(quietCompleteAdoption(detail(), false), true);
  assert.equal(quietCompleteAdoption(detail(), true), false);
  assert.equal(quietCompleteAdoption(detail({ completeAdoption: false }), false), false);
  assert.equal(quietCompleteAdoption(detail({ draft: true }), false), false);
  assert.equal(quietCompleteAdoption(detail({ adoptionWaiting: 3 }), false), false);

  const kept = new Map<string, string>(), visits: string[] = [];
  const store = {getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }};
  const go = (to: string) => { visits.push(to); };
  assert.equal(signInAgain(1_000_000, store, go, '/flows/demo/settings?section=lists'), true);
  assert.deepEqual(visits, ['/oauth2/start?rd=%2Fflows%2Fdemo%2Fsettings%3Fsection%3Dlists']);
  assert.equal(signInAgain(1_030_000, store, go, '/'), false);
  assert.equal(signInAgain(1_061_000, store, go, '/'), true);
  const broken = {getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }};
  assert.equal(signInAgain(1, broken, go, '/'), true);

  assert.deepEqual([0, 1, 2, 1_234].map(n => plural(n, 'pair')), ['0 pairs', '1 pair', '2 pairs', '1,234 pairs']);
  assert.deepEqual([1, 3].map(n => plural(n, 'status', 'statuses')), ['1 status', '3 statuses']);

  const line = 'Pairs: 45 adopted, 944 already adopted, 0 stored suspended (archived card), 0 deferred to the next run, 0 skipped, 1 held.';
  assert.deepEqual(parseAdoptionOutcome(['adoption plan verified', line, 'starting flow demo']), {adopted: 45, alreadyAdopted: 944, suspended: 0, deferred: 0, skipped: 0, held: 1});
  assert.equal(parseAdoptionOutcome(['Pairs: 12 would be adopted, 0 already adopted, 1 would be stored suspended (archived card), 0 deferred to the next run, 0 skipped, 0 held.']), null);
  assert.equal(deferredNote(parseAdoptionOutcome(['Pairs: 40 adopted, 0 already adopted, 2 stored suspended (archived card), 3 deferred to the next run, 0 skipped, 0 held.'])), '3 pairs wait for a second run.');
  assert.equal(deferredNote(parseAdoptionOutcome(['Pairs: 9 adopted, 0 already adopted, 0 stored suspended (archived card), 1 deferred to the next run, 0 skipped, 0 held.'])), '1 pair waits for a second run.');
  assert.equal(deferredNote(parseAdoptionOutcome(['Pairs: 9 adopted, 0 already adopted, 0 stored suspended (archived card), 0 deferred to the next run, 0 skipped, 0 held.'])), null);
  assert.deepEqual([0, 5, 48, 144, 150, -3].map(durationHint), ['about a minute', 'about a minute', 'about 3 minutes', 'about 8 minutes', 'about 9 minutes', 'about a minute']);
  assert.deepEqual([jobRefreshDelays(undefined), jobRefreshDelays('running'), jobRefreshDelays('succeeded'), jobRefreshDelays('failed')], [[], [], [0, POLL_MS], [0, POLL_MS]]);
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
