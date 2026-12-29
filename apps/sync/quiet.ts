import type { CycleContext } from './engine.ts';
import type { WriteResult } from './gate.ts';
import { ProviderError } from './http.ts';

// Whether Jira accepts notifyUsers=false from this account, decided once per runtime as adopt-apply does per run.
const quietEdits = new WeakMap<object, 'on' | 'off'>();

/** A Jira write without notification mails; a refused quiet write (not applied) is sent again as a normal one. */
export async function jiraQuietly<T>(c: CycleContext, write: (quiet: boolean) => Promise<WriteResult<T>>): Promise<WriteResult<T>> {
  if (quietEdits.get(c.runtime) === 'off') return write(false);
  try {
    const result = await write(true);
    if (result.sent) quietEdits.set(c.runtime, 'on');
    return result;
  } catch (error) {
    if (quietEdits.has(c.runtime) || !(error instanceof ProviderError && (error.status === 400 || error.status === 403))) throw error;
    // A value Jira rejects either way throws again here and is held by the caller; quiet support stays undecided.
    const result = await write(false);
    if (result.sent) quietEdits.set(c.runtime, 'off');
    return result;
  }
}
