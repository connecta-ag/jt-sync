import type { SyncConfig } from '../config.ts';
import type { CycleContext } from '../engine.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { syncField } from '../field-sync.ts';
import { changedAt, initialBaseline, loadPair, perPair, rejectedHold, remember } from '../pair-records.ts';
import type { Pair } from '../store.ts';

const zoneOf = (config: SyncConfig) => config.due?.timeZone ?? 'UTC';
const wallOf = (config: SyncConfig) => config.due?.time ?? '17:00';

// Wall clock of an instant in a zone, read back as if it were UTC.
function wallClock(time: number, timeZone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'})
    .formatToParts(new Date(time)).map(part => [part.type, Number(part.value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/** The calendar date (YYYY-MM-DD) of a timestamp in the zone. */
export function zonedDate(timestamp: string, timeZone: string): string {
  return new Date(wallClock(Date.parse(timestamp), timeZone)).toISOString().slice(0, 10);
}

/** The instant of a wall time (HH:MM) on a date in the zone, correct on both sides of a daylight saving change. */
export function zonedTime(date: string, wall: string, timeZone: string): string {
  const [year, month, day] = date.split('-').map(Number), [hour, minute] = wall.split(':').map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target - (wallClock(target, timeZone) - target);
  guess = target - (wallClock(guess, timeZone) - guess);
  return new Date(guess).toISOString();
}

/** The compared value is a date on both sides; a time change on the card alone is no change. */
export const cardDate = (config: SyncConfig, card: Pick<TrelloCard, 'due'>): string | null => card.due ? zonedDate(card.due, zoneOf(config)) : null;

async function syncPair(c: CycleContext, pair: Pair): Promise<void> {
  const loaded = await loadPair(c, pair);
  if (!loaded) return;
  let {card, issue} = loaded;
  const stored = c.store.baseline(pair.id, 'due');
  if (stored?.heldReason) return;
  const equal = (a: string | null, b: string | null) => a === b;
  const t = cardDate(c.config, card), j = issue.fields.duedate ?? null;
  const base = stored ? {value: stored.value as string | null, jiraValue: stored.jiraValue as string | null} : initialBaseline(c, pair, t, j, equal);
  if (!base) {c.store.hold('jira', issue.id, 'due', 'No due date baseline and no known origin; reactivate the pair'); return;}
  await rejectedHold(c, pair, 'due', base.value, () => syncField({
    baseline: base.value, jiraBaseline: base.jiraValue, equal,
    trello: {value: t, updatedAt: changedAt(c, card)}, jira: {value: j, updatedAt: changedAt(c, issue)},
    async write(target, date) {
      if (target === 'jira') return (await c.runtime.jira!.setDueDate(issue.id, date, {pair: pair.id, oldValue: j, expected: j})).sent;
      const due = date === null ? null : zonedTime(date, wallOf(c.config), zoneOf(c.config));
      return (await c.runtime.trello!.setDue(card.id, due, {pair: pair.id, oldValue: card.due ?? null, expected: card.due ?? null})).sent;
    },
    async readBack(target) {
      if (target === 'jira') {issue = remember(c, await c.runtime.jira!.issue(issue.id)); return issue.fields.duedate ?? null;}
      card = remember(c, await c.runtime.trello!.card(card.id)); return cardDate(c.config, card);
    },
    store: value => c.store.setBaseline(pair.id, 'due', value)
  }));
}

export const dueHandler = perPair('due', syncPair);
