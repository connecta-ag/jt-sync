import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig, validateConfig } from '../config.ts';
import { readCredentials } from '../credentials.ts';
import { logValue } from '../redact.ts';
import { demoConfig } from './fixture.ts';

test('Configuration accepts exactly one board and one project and resolves outside state paths', () => {
  const config = demoConfig(true);
  assert.equal(config.dryRun, true);
  assert.ok(config.stateFile.startsWith('/'));
  assert.ok(config.trello.lists.length > 0);
  config.allowlist.projectIds.push('999');
  assert.throws(() => validateConfig(config, undefined), /Invalid configuration/);
  const other = demoConfig();
  other.allowlist.boardIds = ['abcdefabcdefabcdefabcdef'];
  assert.throws(() => validateConfig(other, undefined), /Invalid configuration/);
});

test('Credentials are loaded without shell evaluation and require mode 600 or 640', t => {
  const directory = mkdtempSync(join(tmpdir(), 'jt-sync-credentials-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const filename = join(directory, 'unit.env');
  writeFileSync(filename, 'export UNIT_NAME="unit"\nUNIT_TOKEN=\'$(no-shell-execution)\'\nIGNORED=other\n', {mode: 0o600});
  assert.deepEqual(readCredentials(filename, ['UNIT_NAME', 'UNIT_TOKEN'] as const), {UNIT_NAME: 'unit', UNIT_TOKEN: '$(no-shell-execution)'});
  chmodSync(filename, 0o640); // Host: root owns the file, the service reads it through its group.
  assert.equal(readCredentials(filename, ['UNIT_NAME'] as const).UNIT_NAME, 'unit');
  for (const mode of [0o644, 0o660, 0o604]) {
    chmodSync(filename, mode);
    assert.throws(() => readCredentials(filename, ['UNIT_NAME']), /mode 600 or 640/);
  }
  assert.throws(() => readCredentials(filename + '.missing', ['UNIT_NAME']), /Credentials missing/);
});

test('Stored overwritten values redact URL queries and credential properties', () => {
  assert.deepEqual(logValue({url: 'https://api.trello.com/1/cards?key=unit&token=unit', Authorization: 'Basic unit', nested: ['Authorization: Basic unit']}), {
    url: 'https://api.trello.com/1/cards?[redacted]', Authorization: '[redacted]', nested: ['Authorization: [redacted]']
  });
});
