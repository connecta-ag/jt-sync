import assert from 'node:assert/strict';
import test from 'node:test';
import { threeWay, syncField } from '../field-sync.ts';

const side = (value: string, updatedAt = '2026-11-13T12:00:00Z') => ({value, updatedAt});
test('Three-way unchanged and equal changes store without writes', () => {
  assert.deepEqual(threeWay('old', side('old'), side('old')), {kind: 'store', value: 'old'});
  assert.deepEqual(threeWay('old', side('new'), side('new')), {kind: 'store', value: 'new'});
});
test('Three-way one-sided changes write to the unchanged side', () => {
  assert.deepEqual(threeWay('old', side('card'), side('old')), {kind: 'write', target: 'jira', value: 'card'});
  assert.deepEqual(threeWay('old', side('old'), side('issue')), {kind: 'write', target: 'trello', value: 'issue'});
});
test('Three-way conflicts choose the later record, with a Trello tie break', () => {
  assert.deepEqual(threeWay('old', side('card', '2026-11-13T12:01:00Z'), side('issue')), {kind: 'write', target: 'jira', value: 'card'});
  assert.deepEqual(threeWay('old', side('card'), side('issue', '2026-11-13T12:01:00Z')), {kind: 'write', target: 'trello', value: 'issue'});
  assert.equal(threeWay('old', side('card'), side('issue')).kind, 'write');
  assert.throws(() => threeWay('old', side('card', 'invalid'), side('issue')), /unreadable/);
});
test('Generic sync logs the overwritten value through its writer, reads back and only then stores', async () => {
  const calls: unknown[] = [];
  await syncField({baseline: 'old', trello: side('new'), jira: side('old'),
    write: async (target, value, old) => {calls.push({target, value, old}); return true;},
    readBack: async target => {calls.push(target); return 'new';}, store: value => calls.push(value)});
  assert.deepEqual(calls, [{target: 'jira', value: 'new', old: 'old'}, 'jira', 'new']);
});
test('Generic sync does not store a dry run, rejection or concurrent read-back difference', async () => {
  for (const sent of [true, false]) {
    const stored: string[] = [];
    const result = await syncField({baseline: 'old', trello: side('new'), jira: side('old'),
      write: async () => sent, readBack: async () => 'concurrent', store: value => stored.push(value)});
    assert.equal(result.settled, false);
    assert.deepEqual(stored, []);
  }
});
