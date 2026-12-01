import assert from 'node:assert/strict';
import test from 'node:test';
import { cardTitle, humanTitle, validTitle } from '../title.ts';

test('Only the exact current key and configured separator are stripped', () => {
  assert.equal(humanTitle('DEMO-1 ⁃ human', 'DEMO-1'), 'human');
  for (const name of ['DEMO-2 ⁃ human', 'DEMO-1 - human', 'DEMO-1⁃human', 'human', 'DEMO-1']) assert.equal(humanTitle(name, 'DEMO-1'), name);
  assert.equal(humanTitle('DEMO-1 / custom', 'DEMO-1', ' / '), 'custom');
});
test('Prefixing preserves human whitespace and key-like text exactly', () => {
  const title = '  DEMO-2 ⁃ human  ';
  assert.equal(humanTitle(cardTitle(title, 'DEMO-1'), 'DEMO-1'), title);
  assert.equal(cardTitle('plain', 'DEMO-1'), 'DEMO-1 ⁃ plain');
});
test('Titles use Jira character limits without silently truncating human text', () => {
  assert.equal(validTitle('😀'.repeat(255)), true);
  assert.equal(validTitle('😀'.repeat(256)), false);
  assert.equal(validTitle('  '), false);
  assert.equal(validTitle('two\nlines'), false);
});
