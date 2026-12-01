import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync, symlinkSync } from 'node:fs';
import test from 'node:test';
import { Store } from '../store.ts';
import { cardId, fixture, issueId } from './fixture.ts';

test('State file lock excludes another Store and another process', t => {
  const f = fixture(t);
  const second = new Store(f.config.stateFile);
  try { assert.throws(() => second.acquireLock(), /lock unavailable/); }
  finally { second.close(); }
  const script = `import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync(process.argv[1]); try {db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); process.exitCode=1;} catch {console.log('locked');} finally {db.close();}`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.config.stateFile + '.lock'], {encoding: 'utf8'});
  assert.equal(child.status, 0);
  assert.equal(child.stdout.trim(), 'locked');
  assert.equal(statSync(f.config.stateFile).mode & 0o777, 0o600);
  assert.equal(statSync(f.config.stateFile + '.lock').mode & 0o777, 0o600);
});

test('A symlink alias of the state file shares the same process lock', t => {
  const f = fixture(t);
  const alias = f.directory + '/alias.sqlite';
  symlinkSync(f.config.stateFile, alias);
  const second = new Store(alias);
  try { assert.throws(() => second.acquireLock(), /lock unavailable/); }
  finally { second.close(); }
});

test('An exiting process releases the kernel lock without stale lock recovery', t => {
  const f = fixture(t);
  const filename = f.directory + '/crash.sqlite';
  const script = `import {Store} from ${JSON.stringify(new URL('../store.ts', import.meta.url).href)}; const s=new Store(process.argv[1]); s.acquireLock(); process.exit(0);`;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, filename], {encoding: 'utf8'});
  assert.equal(child.status, 0);
  const after = new Store(filename);
  try { assert.doesNotThrow(() => after.acquireLock()); }
  finally { after.close(); }
});

test('Pair card ids and issue ids are independently unique', t => {
  const f = fixture(t);
  f.store.addPair(f.config.flow, cardId, issueId);
  assert.throws(() => f.store.addPair(f.config.flow, cardId, 'another'), /UNIQUE/);
  assert.throws(() => f.store.addPair(f.config.flow, 'another', issueId), /UNIQUE/);
  assert.equal(f.store.pairs(f.config.flow).length, 1);
});

test('Create intents are unique per origin and survive reopen', t => {
  const f = fixture(t);
  const intent = f.store.createIntent(f.config.flow, 'trello', cardId, 'jira');
  assert.throws(() => f.store.createIntent(f.config.flow, 'trello', cardId, 'jira'), /UNIQUE/);
  f.store.setIntentStatus(intent, 'unknown');
  const second = new Store(f.config.stateFile);
  try { assert.deepEqual(second.intents(f.config.flow), f.store.intents(f.config.flow)); }
  finally { second.close(); }
});

test('Baselines, holds, comment links and cursors persist independently', t => {
  const f = fixture(t);
  const pair = f.store.addPair(f.config.flow, cardId, issueId);
  f.store.setBaseline(pair.id, 'description', {jira: 'a', trello: 'b'}, 'Rich content held');
  f.store.setCursor(f.config.flow, 'comments', {id: 'one'});
  f.store.linkComment(pair.id, 'jira', 'comment-one', 'comment-two');
  assert.throws(() => f.store.linkComment(pair.id, 'jira', 'comment-one', 'comment-three'), /UNIQUE/);
  assert.deepEqual(f.store.baseline(pair.id, 'description'), {value: {jira: 'a', trello: 'b'}, jiraValue: {jira: 'a', trello: 'b'}, heldReason: 'Rich content held'});
  assert.equal(f.store.heldFields().length, 1);
  assert.equal(f.store.commentLinks(pair.id).length, 1);
  assert.deepEqual(f.store.cursor(f.config.flow, 'comments'), {id: 'one'});
  f.store.setBaseline(pair.id, 'description', 'resolved');
  assert.equal(f.store.heldFields().length, 0);
});
