import type { SyncConfig } from '../config.ts';
import type { CycleContext } from '../engine.ts';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard, TrelloLabel } from '../clients/trello.ts';
import { threeWay } from '../field-sync.ts';
import { changedAt, initialBaseline, loadPair, perPair, rejectedHold, remember } from '../pair-records.ts';
import type { Pair } from '../store.ts';

/** Jira labels cannot contain spaces: every run of white space becomes one underscore. */
export const ruleLabel = (name: string) => name.replace(/\s+/g, '_');
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
export const sameSet = (a: string[], b: string[]) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** jiraOf: board label id to Jira label. boardOf: Jira label to the one board label it adds. ambiguous: several board labels, none preferred. */
export interface LabelMap { jiraOf: Map<string, string>; boardOf: Map<string, string>; ambiguous: Set<string> }
export function labelMap(config: SyncConfig, board: TrelloLabel[]): LabelMap {
  const explicit = config.labels?.map ?? [], jiraOf = new Map<string, string>(), candidates = new Map<string, TrelloLabel[]>();
  for (const label of board) {
    if (!label.name) continue; // Labels without a name are ignored.
    const jira = explicit.find(entry => entry.trello === label.name)?.jira ?? ruleLabel(label.name);
    if (jira.length > 255) continue;
    jiraOf.set(label.id, jira);
    candidates.set(jira, [...candidates.get(jira) ?? [], label]);
  }
  const boardOf = new Map<string, string>(), ambiguous = new Set<string>();
  for (const [jira, labels] of candidates) {
    const preferred = labels.filter(label => explicit.some(entry => entry.jira === jira && entry.trello === label.name));
    const choice = preferred.length ? preferred : labels;
    if (choice.length === 1) boardOf.set(jira, choice[0].id); else ambiguous.add(jira);
  }
  return {jiraOf, boardOf, ambiguous};
}

/** Both sides as Jira label names, limited to labels the engine can map; the rest is listed, never touched. */
export function labelValues(map: LabelMap, card: Pick<TrelloCard, 'labels'>, issue: {fields: Pick<JiraIssue['fields'], 'labels'>}, createMissing = false): {trello: string[]; jira: string[]; unmapped: string[]} {
  const known = (label: string) => !map.ambiguous.has(label) && (map.boardOf.has(label) || createMissing);
  const onCard = (card.labels ?? []).map(label => map.jiraOf.get(label.id)).filter((label): label is string => label !== undefined);
  const onIssue = issue.fields.labels ?? [];
  return {trello: sorted(onCard.filter(known)), jira: sorted(onIssue.filter(known)), unmapped: sorted([...onIssue, ...onCard].filter(label => !known(label)))};
}

/** Set semantics: each label is its own three-way decision against the stored baseline. */
export function mergeLabels(trello: string[], jira: string[], base: string[], jiraBase: string[], times: {trello: string; jira: string}): {trello: string[]; jira: string[]} {
  const t = new Set(trello), j = new Set(jira), bt = new Set(base), bj = new Set(jiraBase);
  for (const label of sorted([...trello, ...jira, ...base, ...jiraBase])) {
    const decision = threeWay(bt.has(label), {value: t.has(label), updatedAt: times.trello}, {value: j.has(label), updatedAt: times.jira}, undefined, bj.has(label));
    if (decision.kind !== 'write') continue;
    const side = decision.target === 'jira' ? j : t;
    if (decision.value) side.add(label); else side.delete(label);
  }
  return {trello: sorted(t), jira: sorted(j)};
}

const boardLabels = new WeakMap<CycleContext, Promise<TrelloLabel[]>>();
const labelsOf = (c: CycleContext) => boardLabels.get(c) ?? boardLabels.set(c, c.runtime.trello!.labels()).get(c)!;

async function syncPair(c: CycleContext, pair: Pair): Promise<void> {
  const jira = c.runtime.jira!, trello = c.runtime.trello!;
  const loaded = await loadPair(c, pair);
  if (!loaded) return;
  let {card, issue} = loaded;
  const stored = c.store.baseline(pair.id, 'labels');
  if (stored?.heldReason) return;
  const board = await labelsOf(c), create = !!c.config.labels?.createMissingBoardLabels;
  let map = labelMap(c.config, board);
  const values = labelValues(map, card, issue, create);
  for (const label of values.unmapped) c.store.noteUnmapped(c.config.flow, 'label', 'jira', label, label);
  const base = stored ? {value: stored.value as string[], jiraValue: stored.jiraValue as string[]} : initialBaseline(c, pair, values.trello, values.jira, sameSet);
  if (!base) {c.store.hold('jira', issue.id, 'labels', 'No label baseline and no known origin; reactivate the pair'); return;}
  const target = mergeLabels(values.trello, values.jira, base.value, base.jiraValue, {trello: changedAt(c, card), jira: changedAt(c, issue)});
  const minus = (a: string[], b: string[]) => a.filter(label => !b.includes(label));
  await rejectedHold(c, pair, 'labels', base.value, async () => {
    const [addJira, removeJira, addCard, removeCard] = [minus(target.jira, values.jira), minus(values.jira, target.jira), minus(target.trello, values.trello), minus(values.trello, target.trello)];
    if (addJira.length || removeJira.length) {
      const current = sorted(issue.fields.labels ?? []);
      if (!(await jira.updateLabels(issue.id, addJira, removeJira, {pair: pair.id, oldValue: current, expected: current})).sent) return;
      issue = remember(c, await jira.issue(issue.id));
    }
    let ids = sorted((card.labels ?? []).map(label => label.id));
    for (const label of (card.labels ?? []).filter(label => removeCard.includes(map.jiraOf.get(label.id)!))) {
      if (!(await trello.removeLabel(card.id, label.id, {pair: pair.id, oldValue: ids, expected: ids})).sent) return;
      ids = ids.filter(id => id !== label.id);
    }
    for (const name of addCard) {
      let id = map.boardOf.get(name);
      if (!id) {
        // Only with createMissingBoardLabels: a board label named exactly like the Jira label, without colour.
        const created = await trello.createLabel(name, {pair: pair.id, expected: undefined});
        if (!created.sent) return;
        board.push(created.value);
        id = created.value.id;
      }
      if (!(await trello.addLabel(card.id, id, {pair: pair.id, oldValue: ids, expected: ids})).sent) return;
      ids = sorted([...ids, id]);
    }
    if (addCard.length || removeCard.length) card = remember(c, await trello.card(card.id));
    map = labelMap(c.config, board);
    const after = labelValues(map, card, issue, create);
    // A read-back that differs is decided again next cycle against the old baseline.
    if (sameSet(after.trello, target.trello) && sameSet(after.jira, target.jira)) c.store.setBaseline(pair.id, 'labels', after.trello, null, after.jira);
  });
}

export const labelsHandler = perPair('labels', syncPair);
