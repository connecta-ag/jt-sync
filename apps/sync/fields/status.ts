import type { SyncConfig } from '../config.ts';
import type { CycleContext } from '../engine.ts';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { syncField } from '../field-sync.ts';
import { changedAt, cardOf, initialBaseline, issueOf, loadPair, perPair, remember } from '../pair-records.ts';
import { ProviderError } from '../http.ts';
import type { Pair } from '../store.ts';

// The compared value is a mapped list id on both sides, so a status inside the card's group is equal.
export function listFor(config: SyncConfig, statusId: string, current?: string): string | undefined {
  const lists = config.status.lists;
  if (current && lists.find(list => list.listId === current)?.statusIds.includes(statusId)) return current;
  return lists.find(list => list.statusIds.includes(statusId))?.listId;
}
export function statusValues(config: SyncConfig, card: Pick<TrelloCard, 'idList'>, issue: {fields: {status: {id: string}}}): {trello?: string; jira?: string} {
  return {trello: config.status.lists.some(list => list.listId === card.idList) ? card.idList : undefined, jira: listFor(config, issue.fields.status.id, card.idList)};
}
export const defaultStatus = (config: SyncConfig, listId: string) => config.status.lists.find(list => list.listId === listId)?.defaultStatusId;
const listName = (config: SyncConfig, id: string) => config.trello.lists.find(list => list.id === id)?.name ?? id;
const statusName = (config: SyncConfig, id: string) => config.status.statusNames[id] ?? id;

/** Transitions only through Jira's transition API; undefined when no transition leads there. */
async function transitionTo(c: CycleContext, pair: Pair, issue: JiraIssue, statusId: string, archive = false, beforeSend?: () => void): Promise<boolean | undefined> {
  const transition = (await c.runtime.jira!.transitions(issue.id)).find(item => item.to.id === statusId);
  if (!transition) {c.store.hold('jira', issue.id, 'status', `No transition leads to status ${statusName(c.config, statusId)}`); return;}
  beforeSend?.();
  return (await c.runtime.jira!.transition(issue.id, transition.id, {pair: pair.id, oldValue: issue.fields.status.id, expected: issue.fields.status.id, archive})).sent;
}

/**
 * The HTTP status when the gate dispatched a status write after `last` and the provider definitely rejected it (4xx, not 429).
 * A failed scope or transition read, a lost answer or a 429 is not a rejection and keeps its own handling.
 */
function rejected(c: CycleContext, pair: Pair, last: number, error: unknown): number | undefined {
  if (!(error instanceof ProviderError && error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 429)) return;
  return c.store.writesAfter(last, pair.id).some(row => row.field === 'status' && row.outcome === 'rejected') ? error.status : undefined;
}
const rejectedReason = (what: string, status: number) => `Provider rejected the ${what} (HTTP ${status}); nothing is sent again until the pair is reactivated after checking both sides`;

async function syncPair(c: CycleContext, pair: Pair): Promise<void> {
  const loaded = await loadPair(c, pair);
  if (!loaded) return;
  let {card, issue} = loaded;
  c.store.clearHold('trello', card.id, 'status');
  c.store.clearHold('jira', issue.id, 'status');
  const values = statusValues(c.config, card, issue);
  if (!values.trello) {c.store.hold('trello', card.id, 'status', `Unmapped list ${listName(c.config, card.idList)}`); return;}
  if (!values.jira) {c.store.hold('jira', issue.id, 'status', `Unmapped status ${statusName(c.config, issue.fields.status.id)}`); return;}
  const stored = c.store.baseline(pair.id, 'status');
  if (stored?.heldReason) return;
  const equal = (a: string, b: string) => a === b;
  const base = stored ? {value: stored.value as string, jiraValue: stored.jiraValue as string} : initialBaseline(c, pair, values.trello, values.jira, equal);
  if (!base) {c.store.hold('jira', issue.id, 'status', 'No status baseline and no known origin; reactivate the pair'); return;}
  await syncField({
    baseline: base.value, jiraBaseline: base.jiraValue, equal,
    trello: {value: values.trello, updatedAt: changedAt(c, card)}, jira: {value: values.jira, updatedAt: changedAt(c, issue)},
    async write(target, listId) {
      const last = c.store.latestWriteId();
      try {
        if (target === 'trello') return (await c.runtime.trello!.move(card.id, listId, {pair: pair.id, oldValue: card.idList, expected: card.idList})).sent;
        return await transitionTo(c, pair, issue, defaultStatus(c.config, listId)!) ?? false;
      } catch (error) {
        const status = rejected(c, pair, last, error);
        if (status === undefined) throw error;
        // A persistent hold of this pair's status, shown in the status output; reactivate lifts it.
        c.store.holdBaseline(pair.id, 'status', base.value, rejectedReason('status write', status));
        return false;
      }
    },
    async readBack(target) {
      if (target === 'trello') card = remember(c, await c.runtime.trello!.card(card.id));
      else issue = remember(c, await c.runtime.jira!.issue(issue.id));
      return (target === 'trello' ? statusValues(c.config, card, issue).trello : statusValues(c.config, card, issue).jira) ?? '';
    },
    store: value => c.store.setBaseline(pair.id, 'status', value)
  });
}

// Archiving a card sets the issue to Done once, then no field of the pair is written again.
async function archivePair(c: CycleContext, pair: Pair): Promise<void> {
  if (c.store.suspension(pair.id)) return;
  const card = await cardOf(c, pair.card_id);
  if (!card.closed) return;
  const issue = await issueOf(c, pair.issue_id);
  if (issue.fields.security !== null || issue.fields.project.id !== c.config.jira.projectId) return; // loadPair records the hold.
  const done = c.config.status.doneStatusId, attempt = `archiveAttempt:${pair.id}`;
  if (c.store.cursor<boolean>(c.config.flow, attempt)) {
    // An earlier Done transition may have been applied. Never send a second one.
    if (issue.fields.status.id !== done) c.store.hold('jira', issue.id, 'status', 'archive: Done not confirmed');
  } else if (issue.fields.status.id !== done) {
    if (c.store.baseline(pair.id, 'status')?.heldReason) return; // A held status is not written, Done included, until reactivate.
    const last = c.store.latestWriteId();
    let sent: boolean | undefined;
    try { sent = await transitionTo(c, pair, issue, done, true, () => c.store.setCursor(c.config.flow, attempt, true)); }
    catch (error) {
      // A definite rejection is not retried every cycle: the status is held and shown until reactivate.
      const status = rejected(c, pair, last, error);
      if (status === undefined) throw error;
      c.store.holdBaseline(pair.id, 'status', c.store.baseline(pair.id, 'status')?.value ?? null, rejectedReason('archive Done transition', status));
      return;
    } finally {
      // Not dispatched, or definitely rejected: the attempt did not happen and may be made again after reactivate.
      if (!c.store.writesAfter(last, pair.id).some(row => row.outcome === 'applied' || row.outcome === 'unknown')) c.store.setCursor(c.config.flow, attempt, false);
    }
    if (!sent) return;
  }
  c.store.clearHold('trello', card.id, '*');
  c.store.suspend(pair.id, 'Card archived: issue set to Done, pair suspended');
}

export const statusHandler = perPair('status', syncPair);
export const archiveHandler = perPair('archive', archivePair);
