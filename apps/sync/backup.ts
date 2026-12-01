import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SyncConfig } from './config.ts';
import { GateRefusal } from './gate.ts';
import type { Store } from './store.ts';

/** A consistent copy next to the state, newest five kept; the copy is checked before it counts. */
export async function backupState(config: Pick<SyncConfig, 'flow' | 'stateFile'>, store: Store, dir = join(dirname(config.stateFile), 'backups'), now = new Date()): Promise<string> {
  mkdirSync(dir, {recursive: true, mode: 0o700});
  // An interrupted earlier backup leaves its own .partial file; one older than a day is removed.
  const stale = new RegExp(`^${config.flow}-\\d{8}T\\d{6}Z\\.sqlite\\.partial$`);
  for (const file of readdirSync(dir).filter(file => stale.test(file))) if (now.getTime() - statSync(join(dir, file)).mtimeMs > 86_400_000) rmSync(join(dir, file));
  const name = `${config.flow}-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')}.sqlite`, target = join(dir, name), partial = target + '.partial';
  await store.backup(partial);
  const check = new DatabaseSync(partial, {readOnly: true});
  try { if ((check.prepare('PRAGMA quick_check').get() as {quick_check: string}).quick_check !== 'ok') throw new GateRefusal('Backup copy failed its integrity check'); }
  finally { check.close(); }
  renameSync(partial, target);
  const pattern = new RegExp(`^${config.flow}-\\d{8}T\\d{6}Z\\.sqlite$`), copies = readdirSync(dir).filter(file => pattern.test(file)).sort().reverse();
  for (const old of copies.slice(5)) rmSync(join(dir, old));
  return `Backup ${target} (${statSync(target).size} bytes); ${Math.min(copies.length, 5)} kept, ${Math.max(0, copies.length - 5)} older removed`;
}
