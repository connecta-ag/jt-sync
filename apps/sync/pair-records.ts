import type { CycleContext, FieldHandler } from './engine.ts';
import { GateRefusal } from './gate.ts';
import { ProviderError } from './http.ts';
import type { JiraIssue } from './clients/jira.ts';
import type { CardCreation, TrelloCard } from './clients/trello.ts';
import { canonicalUrl, type FooterOptions, type Link } from './footer.ts';
import { hash, type Pair, type Provider } from './store.ts';

export const cardLink = (card: Pick<TrelloCard, 'id' | 'url'>, opts: FooterOptions = {}): Link => ({provider: 'trello', id: card.id, url: canonicalUrl(card.url, opts)});
export const issueLink = (c: CycleContext, issue: Pick<JiraIssue, 'id' | 'key'>): Link => ({provider: 'jira', id: issue.id, url: c.runtime.jira!.url(issue.key)});

/** The card's creation action, read once and kept. For provenance, an entry stored before its type was read is read again once. */
export async function cardCreation(c: CycleContext, card: Pick<TrelloCard, 'id'>, provenance = false): Promise<CardCreation | undefined> {
  const name = `creation:${card.id}`;
  let creation = c.store.cursor<CardCreation>(c.config.flow, name);
  // A creation read without its creator is read again later instead of keeping the gap.
  if (!creation || provenance && !creation.memberId) {
    creation = await c.runtime.trello!.creation(card.id) ?? creation;
    if (creation) c.store.setCursor(c.config.flow, name, {type: null, sourceId: null, memberId: null, ...creation});
  }
  return creation;
}

// A conflict is decided with the change times of the first read in the cycle. The engine's own
// writes move these times, so a read-back may update values but never the time of a record.
const startTimes = new WeakMap<CycleContext, Map<string, string>>();
const trustedIssues = new WeakMap<CycleContext, Set<string>>();
function trusted(c: CycleContext): Set<string> {
  let ids = trustedIssues.get(c);
  if (!ids) trustedIssues.set(c, ids = new Set());
  return ids;
}
// Search and direct JSON can order object keys differently; only values matter.
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sorted(item)]));
  return value;
}
interface ConfirmedRead {write: number; updated: string; hash: string}
export function changedAt(c: CycleContext, record: TrelloCard | JiraIssue): string {
  let times = startTimes.get(c);
  if (!times) startTimes.set(c, times = new Map());
  if (!times.has(record.id)) times.set(record.id, 'fields' in record ? (record as JiraIssue).fields.updated : (record as TrelloCard).dateLastActivity);
  return times.get(record.id)!;
}

// Field handlers share the records read once per cycle and replace them after each read-back.
export function remember<T extends TrelloCard | JiraIssue>(c: CycleContext, record: T): T {
  const map: Map<string, TrelloCard | JiraIssue> = 'fields' in record ? c.issueMap : c.cardMap;
  changedAt(c, map.get(record.id) ?? record);
  map.set(record.id, record);
  if ('fields' in record) {
    const issue = record as JiraIssue, write = c.store.lastSuccessfulJiraWrite(issue.id);
    trusted(c).add(issue.id);
    if (write) c.store.setCursor(c.config.flow, `jiraReadback:${issue.id}`, {write: write.id, updated: issue.fields.updated, hash: hash(sorted(issue.fields))} satisfies ConfirmedRead);
  }
  return record;
}
export async function cardOf(c: CycleContext, id: string): Promise<TrelloCard> { return c.cardMap.get(id) ?? remember(c, await c.runtime.trello!.card(id)); }
export async function issueOf(c: CycleContext, id: string): Promise<JiraIssue> {
  const cached = c.issueMap.get(id);
  if (!cached) return remember(c, await c.runtime.jira!.issue(id));
  if (!trusted(c).has(id)) {
    const write = c.store.lastSuccessfulJiraWrite(id);
    const confirmed = c.store.cursor<ConfirmedRead>(c.config.flow, `jiraReadback:${id}`);
    const stale = write && (!Number.isFinite(Date.parse(cached.fields.updated)) || Date.parse(cached.fields.updated) < write.time
      || (confirmed?.write === write.id && cached.fields.updated === confirmed.updated && hash(sorted(cached.fields)) !== confirmed.hash));
    if (stale) {
      const fresh = await c.runtime.jira!.issue(id);
      // A rejected search snapshot must not supply the cycle's conflict time.
      c.issueMap.delete(id); startTimes.get(c)?.delete(id);
      return remember(c, fresh);
    }
    trusted(c).add(id);
  }
  return cached;
}

/** Both records of an active pair, or undefined with the reason recorded in the status. */
const unreadable = new WeakMap<CycleContext, Set<number>>();
export const unreadableStatuses = [401, 403, 404];
export async function loadPair(c: CycleContext, pair: Pair): Promise<{card: TrelloCard; issue: JiraIssue} | undefined> {
  if (c.store.suspension(pair.id) || unreadable.get(c)?.has(pair.id)) return;
  let card: TrelloCard, issue: JiraIssue;
  let reading: 'trello' | 'jira' = 'trello';
  try { card = await cardOf(c, pair.card_id); reading = 'jira'; issue = await issueOf(c, pair.issue_id); }
  catch (error) {
    if (!(error instanceof ProviderError && unreadableStatuses.includes(error.status ?? 0))) throw error;
    // Moved to a board or project out of reach, or deleted: held and shown, read once per cycle, never written.
    if (!unreadable.has(c)) unreadable.set(c, new Set());
    unreadable.get(c)!.add(pair.id);
    c.store.hold(reading, reading === 'trello' ? pair.card_id : pair.issue_id, '*', `Pair record not readable (HTTP ${error.status}): moved out of reach or deleted; nothing is written`);
    return;
  }
  c.store.clearHold('trello', card.id, '*'); // An earlier unreadable hold; the checks below set the current one.
  changedAt(c, card); changedAt(c, issue);
  if (card.idBoard !== c.config.trello.boardId || issue.fields.project.id !== c.config.jira.projectId) {c.store.hold('jira', issue.id, '*', 'Pair moved outside the configured board or project'); return;}
  if (issue.fields.security !== null) {c.store.hold('jira', issue.id, '*', 'Jira security level present or unreadable'); return;}
  c.store.clearHold('jira', issue.id, '*');
  if (card.closed) {c.store.hold('trello', card.id, '*', 'Archived card: waiting for the Done transition'); return;}
  c.store.clearHold('trello', card.id, '*');
  c.store.setPairDetails(pair.id, issue.key, cardLink(card).url);
  return {card, issue};
}

/**
 * Fairness under the soft write limit: the pair whose write was deferred first in the previous cycle starts this one,
 * then the order wraps around, so a busy part of the board cannot starve the rest.
 */
export function servingOrder(c: Pick<CycleContext, 'store' | 'config'>): Pair[] {
  const pairs = c.store.pairs(c.config.flow), start = c.store.cursor<number | null>(c.config.flow, 'pairStart');
  if (!start) return pairs;
  return [...pairs.filter(pair => pair.id >= start), ...pairs.filter(pair => pair.id < start)];
}

/** Runs one field for every pair; a refused or failed write affects only that pair. */
export const perPair = (field: string, sync: (c: CycleContext, pair: Pair) => Promise<void>): FieldHandler => ({
  field,
  async run(c) {
    for (const pair of servingOrder(c)) {
      c.signal?.throwIfAborted();
      if (c.runtime.gate?.deferring) {c.runtime.gate.unserved(pair.id, field); return;}
      if (c.store.pauseReason(c.config.flow)) return;
      try { await sync(c, pair); }
      catch (error) { if (!(error instanceof GateRefusal || error instanceof ProviderError)) throw error; }
    }
  }
});

/** Without a stored baseline the origin of the pair wins once; otherwise both sides must agree. */
export function initialBaseline<T>(c: CycleContext, pair: Pair, trello: T, jira: T, equal: (a: T, b: T) => boolean): {value: T; jiraValue: T} | undefined {
  if (equal(trello, jira)) return {value: trello, jiraValue: trello};
  const origin: Provider | undefined = c.store.intents(c.config.flow).find(intent => intent.pair_id === pair.id)?.origin_provider as Provider | undefined;
  if (!origin) return;
  const destination = origin === 'trello' ? jira : trello;
  return {value: destination, jiraValue: destination};
}

/** A 4xx answer (not 429) holds the field of this pair until reactivate instead of retrying into the loop breaker. */
export async function rejectedHold<T>(c: CycleContext, pair: Pair, field: string, value: unknown, run: () => Promise<T>): Promise<T | undefined> {
  try { return await run(); }
  catch (error) {
    if (!(error instanceof ProviderError && error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 429)) throw error;
    c.store.holdBaseline(pair.id, field, value, `Provider rejected the ${field} write (HTTP ${error.status}); reactivate the pair after checking both sides`);
  }
}
