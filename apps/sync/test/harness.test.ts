import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanupFailure } from '../e2e/harness.ts';

test('Cleanup failures are redacted before entering an assertion payload', () => {
  const failures = [cleanupFailure({provider: 'trello', id: 'unit', url: 'https://trello.com/c/unit?key=unit-key&token=unit-token', name: 'unit', cleaned: false})];
  assert.doesNotMatch(JSON.stringify(failures), /key=|token=|unit-key|unit-token/);
  assert.match(failures[0], /redacted/);
});
