import assert from 'node:assert/strict';
import test from 'node:test';
import { decideCreate } from '../create-once.ts';

test('A first create is allowed only after a search found no counterpart', () => {
  assert.equal(decideCreate('pending', 0), 'create');
  assert.equal(decideCreate('pending', 1), 'adopt');
});
test('Submitted, unknown and restarted intents never create blindly', () => {
  for (const status of ['submitted', 'unknown', 'complete', 'held']) {
    assert.equal(decideCreate(status, 0), 'wait');
    assert.equal(decideCreate(status, 1), 'adopt');
  }
});
test('Ambiguous matching counterparts hold instead of guessing or creating', () => {
  assert.equal(decideCreate('pending', 2), 'hold');
  assert.equal(decideCreate('unknown', 3), 'hold');
});
