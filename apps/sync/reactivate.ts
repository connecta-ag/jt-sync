import type { SyncConfig } from './config.ts';
import type { JiraIssue } from './clients/jira.ts';
import type { TrelloCard } from './clients/trello.ts';
import { cardBody, issueBody } from './fields/description.ts';
import { footerOptions } from './footer.ts';
import { statusValues } from './fields/status.ts';
import { requireClients, type Runtime } from './runtime.ts';
import { adoptionSuspension, archivedSuspension, GateRefusal } from './gate.ts';
import type { Store } from './store.ts';
import { humanTitle } from './title.ts';
import { customKey, customValues } from './fields/custom-fields.ts';
import { cardDate } from './fields/due.ts';
import { labelMap, labelValues } from './fields/labels.ts';
import { mappedMembers, ownerMember, ownerOption } from './fields/people.ts';

/** The current value of each field on both sides; a field that cannot be read keeps its old baseline. */
export function currentValues(config: SyncConfig, card: TrelloCard, issue: JiraIssue): Record<string, {trello: unknown; jira: unknown}> {
  const values: Record<string, {trello: unknown; jira: unknown}> = {title: {trello: humanTitle(card.name, issue.key, config.titleSeparator), jira: issue.fields.summary}};
  try { values.description = {trello: cardBody(card.desc, footerOptions(config)).blocks, jira: issueBody(issue.fields.description, footerOptions(config)).blocks}; } catch { /* footer damaged: stays held */ }
  const status = statusValues(config, card, issue);
  if (status.trello && status.jira) values.status = {trello: status.trello, jira: status.jira};
  return values;
}

// Reads both records and stores them as baseline. Sends no write; the next change on either side syncs again.
export async function reactivatePair(config: SyncConfig, store: Store, runtime: Runtime, pairId: number): Promise<string[]> {
  const pair = store.pair(pairId);
  if (!pair || pair.flow !== config.flow) throw new Error('Unknown pair');
  // An incomplete adoption still carries Unito footers: releasing it would make the engine add a second footer.
  const suspension = store.suspension(pair.id);
  if (suspension === adoptionSuspension || suspension === archivedSuspension || store.holdReason('trello', pair.card_id, 'adoption')) {
    throw new GateRefusal(`Pair ${pair.id} is an adoption that is not complete; run adopt-apply to complete it (reactivate does not release it)`);
  }
  const {jira, trello} = requireClients(runtime);
  const card = await trello.card(pair.card_id), issue = await jira.issue(pair.issue_id);
  const values = currentValues(config, card, issue);
  // FT3 fields: people is one agreed state; labels and due date keep each side as its own baseline.
  const people = {members: mappedMembers(config.users, card.idMembers ?? []), assignee: issue.fields.assignee?.accountId ?? null,
    ...(config.owner ? {owner: ownerMember(config.users, config.owner, ownerOption(card, config.owner))} : {})};
  const labels = labelValues(labelMap(config, await trello.labels()), card, issue, !!config.labels?.createMissingBoardLabels);
  Object.assign(values, {people: {trello: people, jira: people}, labels: {trello: labels.trello, jira: labels.jira}, due: {trello: cardDate(config, card), jira: issue.fields.duedate ?? null}});
  if (config.customFields?.length) {
    const board = await trello.customFields(), fields = await jira.availableFields(), editable = await jira.editableFields(issue.id);
    for (const mapping of config.customFields) {
      const t = board.find(f => f.id === mapping.trelloFieldId), j = fields.find(f => f.id === mapping.jiraFieldId) ?? editable[mapping.jiraFieldId];
      if (!t || !j) continue;
      const current = customValues(mapping, t, j, card, issue, config.due);
      if (current.trello === undefined || current.jira === undefined) continue;
      values[customKey(mapping)] = {trello: current.trello, jira: current.jira};
      store.clearHold('trello', card.id, customKey(mapping)); store.clearHold('jira', issue.id, customKey(mapping));
    }
  }
  store.reactivate(pair.id, values);
  store.setCursor(config.flow, `archiveAttempt:${pair.id}`, false); // A later archive sets Done again.
  for (const field of ['description', 'status', 'footer', 'title', 'people', 'labels', 'due', '*']) { store.clearHold('trello', card.id, field); store.clearHold('jira', issue.id, field); }
  return Object.keys(values);
}
