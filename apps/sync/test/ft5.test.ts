import assert from 'node:assert/strict';
import test from 'node:test';
import { compatibleCustomField, jiraFieldType, validateConfig, type CustomFieldMapping, type JiraFieldSchema, type SyncConfig } from '../config.ts';
import type { JiraField, JiraIssue } from '../clients/jira.ts';
import type { TrelloCustomField, TrelloCustomItem } from '../clients/trello.ts';
import { customDecision, customEditHold, customKey, customPayload, customValues, optionPairs, proposeFields } from '../fields/custom-fields.ts';
import { threeWay, syncField } from '../field-sync.ts';
import { cardId, fixture, issueId, json, demoConfig } from './fixture.ts';

const fieldId = 'f'.repeat(24), o1 = '1'.repeat(24), o2 = '2'.repeat(24), o3 = '3'.repeat(24);
const custom = (name: string) => `com.atlassian.jira.plugin.system.customfieldtypes:${name}`;
const mapping = (type: CustomFieldMapping['trelloType'], schema: JiraFieldSchema): CustomFieldMapping => ({trelloFieldId: fieldId, trelloType: type, jiraFieldId: 'customfield_12345', jiraSchema: schema, direction: 'both'});
const board: TrelloCustomField = {id: fieldId, idModel: demoConfig().trello.boardId, name: 'Example', type: 'list', options: [{id: o1, value: {text: 'High'}}, {id: o2, value: {text: 'Low'}}, {id: o3, value: {text: 'No match'}}]};
const field: JiraField = {id: 'customfield_12345', name: 'Example', schema: {type: 'option', custom: custom('select')}, allowedValues: [{id: '2', value: 'High'}, {id: '4', value: 'Low'}]};
const issue = (value: unknown, m: CustomFieldMapping) => ({fields: {[m.jiraFieldId]: value}} as Pick<JiraIssue, 'fields'>);
const berlin = {timeZone: 'Europe/Berlin', time: '17:00'};
const values = (m: CustomFieldMapping, value: TrelloCustomItem['value'] | null, jira: unknown, due: SyncConfig['due'] = berlin) => customValues(m, {...board, type: m.trelloType}, field,
  {customFieldItems: value === null ? [] : [{idCustomField: fieldId, value}]}, issue(jira, m), due);

test('FT5 type rules accept only supported Jira schemas, including explicit checkbox targets', () => {
  for (const [trello, schema] of [
    ['text', {type: 'string', custom: custom('textfield')}], ['number', {type: 'number'}], ['date', {type: 'date'}], ['date', {type: 'datetime'}],
    ['checkbox', {type: 'boolean'}], ['checkbox', field.schema], ['checkbox', {type: 'array', items: 'option', custom: custom('multicheckboxes')}],
    ['list', {type: 'priority', system: 'priority'}], ['list', field.schema]
  ] as [CustomFieldMapping['trelloType'], JiraFieldSchema][]) assert.equal(compatibleCustomField(trello, schema), true);
  for (const [trello, schema] of [
    ['text', {type: 'string', custom: custom('textarea')}], ['text', {type: 'string', system: 'description'}], ['text', {type: 'any'}],
    ['text', {type: 'number'}], ['number', {type: 'string'}], ['list', {type: 'issuetype'}], ['list', {type: 'array', items: 'option'}], ['checkbox', {type: 'option', custom: custom('radiobuttons')}]
  ] as [CustomFieldMapping['trelloType'], JiraFieldSchema][]) assert.equal(compatibleCustomField(trello, schema), false);
  assert.equal(jiraFieldType({type: 'string', custom: custom('textarea')}), undefined);
});

test('FT5 text stays plain text, numbers are finite values, empty and invalid differ', () => {
  const text = mapping('text', {type: 'string', custom: custom('textfield')}), number = mapping('number', {type: 'number'});
  assert.deepEqual(values(text, {text: '**plain** @name'}, '**plain** @name'), {trello: '**plain** @name', jira: '**plain** @name'});
  assert.equal(customPayload(text, board, field, 'jira', '**plain**'), '**plain**');
  assert.deepEqual(values(text, {text: ''}, null), {trello: null, jira: null});
  assert.equal(values(text, {text: 'text'}, {type: 'doc', content: []}).jira, undefined);
  assert.deepEqual(values(number, {number: '03.50'}, 3.5), {trello: 3.5, jira: 3.5});
  assert.deepEqual(values(number, {number: '0'}, 0), {trello: 0, jira: 0});
  assert.deepEqual(values(number, null, null), {trello: null, jira: null});
  for (const value of ['NaN', 'Infinity', ' ', 'no']) assert.equal(values(number, {number: value}, 1).trello, undefined);
  assert.equal(values(number, {number: '1'}, '1').jira, undefined);
  assert.deepEqual(customPayload(number, board, field, 'trello', 0), {value: {number: '0'}});
});

test('FT5 dates use the Berlin calendar date; date time keeps the instant; clears use the provider shape', () => {
  const date = mapping('date', {type: 'date'}), datetime = mapping('date', {type: 'datetime'});
  assert.deepEqual(values(date, {date: '2027-03-28T22:30:00Z'}, '2027-03-29'), {trello: '2027-03-29', jira: '2027-03-29'});
  assert.deepEqual(customPayload(date, board, field, 'trello', '2027-03-28', berlin), {value: {date: '2027-03-28T15:00:00.000Z'}});
  assert.deepEqual(customPayload(date, board, field, 'trello', '2026-11-27', berlin), {value: {date: '2026-11-27T16:00:00.000Z'}});
  assert.deepEqual(values(datetime, {date: '2026-11-27T15:15:00Z'}, '2026-11-27T16:15:00+01:00'), {trello: '2026-11-27T15:15:00.000Z', jira: '2026-11-27T15:15:00.000Z'});
  assert.deepEqual(customPayload(datetime, board, field, 'trello', '2026-11-27T15:15:00.000Z', berlin), {value: {date: '2026-11-27T15:15:00.000Z'}});
  assert.deepEqual(values(date, {date: 'bad'}, null), {trello: undefined, jira: null});
  assert.deepEqual(customPayload(date, board, field, 'trello', null), {value: ''});
  assert.equal(customPayload(date, board, field, 'jira', null), null);
});

test('Custom date fields follow due.timeZone and due.time: New York across both DST changes, UTC by default', () => {
  const date = mapping('date', {type: 'date'}), newYork = {timeZone: 'America/New_York', time: '09:30'};
  // 02:30 UTC on 9 March 2027 is still 8 March in New York (EST, UTC-5); in Berlin and UTC it is 9 March.
  assert.deepEqual(values(date, {date: '2027-03-09T02:30:00Z'}, '2027-03-08', newYork), {trello: '2027-03-08', jira: '2027-03-08'});
  assert.deepEqual(values(date, {date: '2027-03-09T02:30:00Z'}, '2027-03-09', {}), {trello: '2027-03-09', jira: '2027-03-09'});
  assert.deepEqual(values(date, {date: '2027-03-09T02:30:00Z'}, '2027-03-09'), {trello: '2027-03-09', jira: '2027-03-09'});
  // The Jira date becomes 09:30 New York wall time: EST before 14 March 2027, EDT after, EST again after 7 November.
  assert.deepEqual(customPayload(date, board, field, 'trello', '2027-03-13', newYork), {value: {date: '2027-03-13T14:30:00.000Z'}});
  assert.deepEqual(customPayload(date, board, field, 'trello', '2027-03-15', newYork), {value: {date: '2027-03-15T13:30:00.000Z'}});
  assert.deepEqual(customPayload(date, board, field, 'trello', '2027-11-08', newYork), {value: {date: '2027-11-08T14:30:00.000Z'}});
  // Without a due section: 17:00 UTC.
  assert.deepEqual(customPayload(date, board, field, 'trello', '2027-03-28'), {value: {date: '2027-03-28T17:00:00.000Z'}});
  assert.deepEqual(customPayload(date, board, field, 'trello', '2027-03-28', {timeZone: 'UTC'}), {value: {date: '2027-03-28T17:00:00.000Z'}});
});

test('FT5 dropdowns use exact option names, explicit ids or values, and refuse ambiguity', () => {
  const m = mapping('list', field.schema);
  assert.deepEqual([...optionPairs(m, board, field).keys()], [o1, o2]);
  assert.deepEqual(customValues(m, board, field, {customFieldItems: [{idCustomField: fieldId, idValue: o1}]}, issue({id: '2', value: 'High'}, m)), {trello: o1, jira: o1});
  assert.deepEqual(customPayload(m, board, field, 'jira', o2), {id: '4'});
  assert.deepEqual(customPayload(m, board, field, 'trello', o2), {idValue: o2});
  assert.deepEqual(customPayload(m, board, field, 'trello', null), {idValue: ''});
  assert.equal(optionPairs({...m, optionMap: undefined}, {...board, options: [{id: o1, value: {text: 'high'}}]}, field).size, 0, 'case sensitive');
  m.optionMap = {[o1]: '4', [o2]: 'High'};
  assert.equal(optionPairs(m, board, field).get(o1)?.id, '4');
  assert.equal(optionPairs(m, board, field).get(o2)?.id, '2');
  assert.equal(optionPairs(m, board, field).has(o3), false, 'unlisted option stays unmapped');
  assert.equal(optionPairs({...m, optionMap: undefined}, {...board, options: [{id: o1, value: {text: 'High'}}, {id: o2, value: {text: 'High'}}]}, {...field, allowedValues: [{id: '4', value: 'High'}, {id: '2', value: 'High'}]}).size, 0);
  assert.equal(optionPairs({...m, optionMap: {[o1]: '2', [o2]: 'High'}}, board, field).size, 0, 'Aliases for the same Jira option cannot map in reverse');
  const unmapped = customValues(m, board, field, {customFieldItems: [{idCustomField: fieldId, idValue: o3}]}, issue({id: 'missing'}, m));
  assert.deepEqual(unmapped, {trello: undefined, jira: undefined});
});

test('FT5 checkbox requires and uses its value map, including native boolean and one selected checkbox', () => {
  const m = {...mapping('checkbox', field.schema), valueMap: {true: '2', false: 'Low'}};
  assert.deepEqual(values(m, {checked: 'false'}, {id: '4'}), {trello: false, jira: false});
  assert.deepEqual(customPayload(m, board, field, 'jira', true), {id: '2'});
  assert.deepEqual(customPayload(m, board, field, 'trello', false), {value: {checked: 'false'}});
  assert.deepEqual(values(m, null, null), {trello: null, jira: null});
  assert.equal(values(m, {checked: 'true'}, {id: 'missing'}).jira, undefined);
  assert.equal(values(m, {checked: 'yes'}, null).trello, undefined);
  assert.throws(() => customPayload(m, board, {...field, allowedValues: []}, 'jira', true), /no counterpart/);
  const boolean = {...mapping('checkbox', {type: 'boolean'}), valueMap: {true: true, false: false}};
  assert.deepEqual(values(boolean, {checked: 'true'}, true), {trello: true, jira: true});
  assert.equal(customPayload(boolean, board, field, 'jira', false), false);
  const checkbox = {...m, jiraSchema: {type: 'array', items: 'option', custom: custom('multicheckboxes')}};
  assert.deepEqual(values(checkbox, {checked: 'true'}, [{id: '2'}]), {trello: true, jira: true});
  assert.equal(values(checkbox, {checked: 'true'}, [{id: '2'}, {id: '4'}]).jira, undefined);
  assert.deepEqual(customPayload(checkbox, board, field, 'jira', true), [{id: '2'}]);
  assert.deepEqual(customPayload(checkbox, board, field, 'jira', null), []);
});

test('FT5 one-way rule leaves destination edits alone until the next source change, then overwrites and reads back', async () => {
  for (const direction of ['trelloToJira', 'jiraToTrello'] as const) {
    const source = direction === 'trelloToJira' ? 'trello' : 'jira', target = source === 'trello' ? 'jira' : 'trello';
    const sides = {[source]: {value: 'base', updatedAt: '2026-11-13T10:00:00Z'}, [target]: {value: 'human destination', updatedAt: '2026-11-13T12:00:00Z'}};
    const calls: unknown[] = [];
    const run = () => syncField({baseline: 'base', direction, trello: sides.trello, jira: sides.jira,
      write: async (to, value, old) => {calls.push({to, value, old}); return true;}, readBack: async () => 'new source', store: value => calls.push(value)});
    await run();
    assert.deepEqual(calls, []);
    sides[source].value = 'new source';
    await run();
    assert.deepEqual(calls, [{to: target, value: 'new source', old: 'human destination'}, 'new source']);
    assert.equal(threeWay('base', sides.trello, sides.jira, undefined, 'base', direction).kind, 'write');
  }
});

test('FT5 configuration rejects unsafe types, rich text, duplicates, missing maps and invalid directions', () => {
  const base = mapping('text', {type: 'string', custom: custom('textfield')});
  const config = demoConfig();
  validateConfig({...config, customFields: [base]});
  for (const mappings of [null, {}, [base, base], [{...base, direction: 'other'}], [{...base, jiraFieldId: undefined}], [{...base, trelloFieldId: '../elsewhere'}], [{...base, jiraFieldId: 'security,summary'}],
    [{...base, jiraSchema: {type: 'string', custom: custom('textarea')}}], [mapping('list', {type: 'issuetype'})], [mapping('checkbox', {type: 'boolean'})],
    [{...mapping('checkbox', {type: 'boolean'}), valueMap: {true: true, false: true}}], [{...base, optionMap: {}}],
    [{...mapping('list', field.schema), optionMap: {[o1]: '2', [o2]: '2'}}]]) assert.throws(() => validateConfig({...config, customFields: mappings}), /custom field|Checkbox|Value map/);
});

test('FT5 read-only proposal uses unique name and type, and contains names and ids only', () => {
  const result = proposeFields([{...board, name: 'Prio'}, {...board, id: 'task-owner', name: 'Task owner'}, {...board, id: 'sp', name: 'Story Points'}],
    [{...field, id: 'priority', name: 'Priority', schema: {type: 'priority'}}, {...field, id: 'points', name: 'Story Points', schema: {type: 'number'}}]);
  assert.equal(result.mappings.length, 1);
  assert.equal(result.mappings[0].jira.name, 'Priority');
  assert.deepEqual(result.unmapped.map(f => f.name), ['Task owner', 'Story Points']);
  assert.doesNotMatch(JSON.stringify(result), /schema|trelloType|direction|email/);
});

test('FT5 named gate operations retain stale-plan, security, archive, pause, dry run, direction and 429 checks', async t => {
  let closed = false, security: unknown = null, code = 204;
  const m = demoConfig().customFields![0];
  const f = fixture(t, async (input, init) => {
    const url = new URL(String(input));
    if (init?.method !== 'GET') return code === 204 ? new Response(null, {status: 204}) : json({}, code, {'Retry-After': '1'});
    return url.pathname.startsWith('/rest/') ? json({id: issueId, fields: {project: {id: '20001'}, security, priority: {id: '4'}}})
      : json({id: cardId, idBoard: demoConfig().trello.boardId, closed, customFieldItems: [{idCustomField: m.trelloFieldId, idValue: o1}]});
  });
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  const j = {provider: 'jira' as const, action: 'custom-field' as const, issueId, fieldId: 'priority', value: {id: '2'}};
  const op = {provider: 'trello' as const, action: 'custom-field' as const, cardId, fieldId: m.trelloFieldId, value: {idValue: o2}};
  await assert.rejects(f.gate.execute({...j, value: null}), /Jira field cannot be empty/);
  const expected = {idCustomField: m.trelloFieldId, idValue: o1};
  await assert.rejects(f.gate.execute(j, {pair: pair.id, expected: {id: '2'}}), /Stale plan/);
  await assert.rejects(f.gate.execute(op, {pair: pair.id, expected: null}), /Stale plan/);
  await assert.rejects(f.gate.execute(j, {pair: pair.id}), /planned against/);
  security = {id: 'restricted'};
  await assert.rejects(f.gate.execute(op, {pair: pair.id, expected}), /security/);
  security = null; closed = true;
  await assert.rejects(f.gate.execute(j, {pair: pair.id, expected: {id: '4'}}), /Archived/);
  closed = false;
  f.store.pause('*', 'Unit pause');
  await assert.rejects(f.gate.execute(op, {pair: pair.id, expected}), /paused/);
  f.store.resume('*'); f.config.dryRun = true;
  assert.equal((await f.gate.execute(op, {pair: pair.id, expected})).sent, false);
  assert.equal(f.writes().length, 0);
  f.config.dryRun = false;
  f.config.customFields![0].direction = 'trelloToJira';
  await assert.rejects(f.gate.execute(op, {pair: pair.id, expected}), /direction/);
  f.config.customFields![0].direction = 'jiraToTrello';
  await assert.rejects(f.gate.execute(j, {pair: pair.id, expected: {id: '4'}}), /direction/);
  f.config.customFields![0].direction = 'both';
  code = 429;
  assert.deepEqual(await f.gate.execute(j, {pair: pair.id, expected: {id: '4'}}), {sent: false, reason: 'retry-later', status: 429});
  assert.equal(f.writes().length, 1, 'The gate never resends a 429');
  code = 204;
  await f.gate.execute(op, {pair: pair.id, expected});
  assert.equal(f.store.recentWrites()[0].field, customKey(m));
  assert.equal(f.store.recentWrites()[0].old_value, JSON.stringify(expected));
  assert.deepEqual(f.writes()[1], {method: 'PUT', path: `/1/cards/${cardId}/customField/${m.trelloFieldId}/item`, body: {idValue: o2}});
  f.store.suspend(pair.id, 'Suspended');
  await assert.rejects(f.gate.execute(op, {pair: pair.id, expected}), /suspended/);
});

test('FT5 non-clearable Jira field: clearing observes both sides, then either real source value syncs without reactivation', () => {
  const m = {...mapping('list', field.schema), jiraClearable: false};
  const side = (value: string | null, time = '2026-11-13T10:00:00Z') => ({value, updatedAt: time});
  const clear = customDecision(m, {value: o1, jiraValue: o1}, side(null), side(o1));
  assert.equal(clear.cannotClear, true);
  // The handler saves these two observed sides without an applied write. A side that is empty in the baseline too is
  // no clear: the handler keeps the hold of a refused clear itself and holds nothing for a card that never had a value.
  const observed = {value: null, jiraValue: o1};
  assert.deepEqual([customDecision(m, observed, side(null), side(o1)).cannotClear, customDecision(m, observed, side(null), side(o1)).decision], [false, {kind: 'keep'}]);
  assert.deepEqual(customDecision(m, observed, side(o2), side(o1)).decision, {kind: 'write', target: 'jira', value: o2});
  const reverse = customDecision(m, observed, side(null), side(o2));
  assert.equal(reverse.cannotClear, false);
  assert.deepEqual(reverse.decision, {kind: 'write', target: 'trello', value: o2});
  assert.equal(customDecision({...m, jiraClearable: true}, {value: o1, jiraValue: o1}, side(null), side(o1)).cannotClear, false);
  const unknown = customDecision(m, {value: o1, jiraValue: o1}, side(o1), {value: {unmapped: 'jira', raw: {id: 'missing'}}, updatedAt: '2026-11-13T11:00:00Z'});
  assert.equal(unknown.unmapped, true, 'A winning value with no counterpart must never write');
  assert.throws(() => validateConfig({...demoConfig(), customFields: [{...m, jiraClearable: 'no'}]}), /custom field/);
});

test('FT5 edit metadata holds an unavailable field or a changed type without needing a provider write', () => {
  const m = mapping('list', field.schema);
  assert.match(customEditHold(m, undefined)!, /not on the issue edit screen/);
  assert.match(customEditHold(m, {...field, operations: []})!, /cannot be set/);
  assert.match(customEditHold(m, {...field, schema: {type: 'number'}, operations: ['set']})!, /type changed/);
  assert.equal(customEditHold(m, {...field, operations: ['set']}), undefined);
});

test('FT5 one-option Jira checkbox maps explicit false to empty and treats an unset card checkbox as false', () => {
  const m: CustomFieldMapping = {...mapping('checkbox', {type: 'array', items: 'option', custom: custom('multicheckboxes')}), valueMap: {true: '2', false: null}};
  const onlyOne = {...field, allowedValues: [field.allowedValues![0]]};
  validateConfig({...demoConfig(), customFields: [m]});
  assert.deepEqual(customValues(m, {...board, type: 'checkbox'}, onlyOne, {customFieldItems: []}, issue([], m)), {trello: false, jira: false});
  assert.deepEqual(customValues(m, {...board, type: 'checkbox'}, onlyOne, {customFieldItems: [{idCustomField: fieldId, value: {checked: 'true'}}]}, issue([{id: '2'}], m)), {trello: true, jira: true});
  assert.deepEqual(customPayload(m, board, onlyOne, 'jira', true), [{id: '2'}]);
  assert.deepEqual(customPayload(m, board, onlyOne, 'jira', false), []);
  assert.deepEqual(customPayload(m, board, onlyOne, 'trello', false), {value: {checked: 'false'}});
});
