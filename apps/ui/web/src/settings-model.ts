// Pure helpers of the settings editor: draft comparison, the write budget (the engine's own formula), list and
// status mapping edits, discovered-data merges and a small line diff for the raw JSON view.
import type { EditableFlowConfig, StatusDiscovery, UserDiscovery } from '../../server/api-types.ts';
import { intakeLimit, intakeWorstCase } from '../../../sync/intake.ts';

export type Draft = EditableFlowConfig;
export { intakeLimit };

/** Key-order independent JSON (as the server compares). */
export const canonical = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v) ?? 'null';

export function budget(d: Draft): { worst: number; total: number; ok: boolean } {
  const worst = intakeWorstCase(d), total = d.intakePerCycle * worst;
  return { worst, total, ok: total <= intakeLimit };
}

export const POLL_PRESETS = [30_000, 60_000, 120_000, 300_000] as const;

// ---- Lists and statuses ---------------------------------------------------------------------------
type ListMap = Draft['status']['lists'][number];
/** Turns one Jira status on or off for a Trello list; the last status off removes the list's mapping. */
export function toggleStatus(d: Draft, listId: string, statusId: string): void {
  const lists = d.status.lists, at = lists.findIndex(l => l.listId === listId);
  const name = d.trello.lists.find(l => l.id === listId)?.name ?? listId;
  if (at < 0) { lists.push({ listId, name, statusIds: [statusId], defaultStatusId: statusId }); return; }
  const row: ListMap = lists[at]!;
  if (row.statusIds.includes(statusId)) {
    row.statusIds = row.statusIds.filter(id => id !== statusId);
    if (!row.statusIds.length) lists.splice(at, 1);
    else if (row.defaultStatusId === statusId) row.defaultStatusId = row.statusIds[0]!;
  } else row.statusIds.push(statusId);
}

/** Applies live lists and statuses: names refreshed, mappings of gone or closed lists dropped, names of mapped ids kept. */
export function applyStatusDiscovery(d: Draft, found: StatusDiscovery): string[] {
  const notes: string[] = [];
  const known = new Set(d.trello.lists.map(l => l.id));
  const added = found.lists.filter(l => !known.has(l.id) && !l.closed);
  if (added.length) notes.push(`New Trello lists: ${added.map(l => l.name).join(', ')} (not mapped yet)`);
  d.trello.lists = found.lists.map(({ id, name, closed }) => ({ id, name, closed }));
  d.trello.listsResolvedAt = found.readAt;
  const open = new Map(found.lists.filter(l => !l.closed).map(l => [l.id, l.name]));
  const dropped = d.status.lists.filter(l => !open.has(l.listId));
  if (dropped.length) notes.push(`Mappings removed for closed or deleted lists: ${dropped.map(l => l.name).join(', ')}`);
  d.status.lists = d.status.lists.filter(l => open.has(l.listId)).map(l => ({ ...l, name: open.get(l.listId)! }));
  const used = new Set([...d.status.lists.flatMap(l => l.statusIds), d.status.doneStatusId]);
  const names = Object.fromEntries(found.statuses.map(s => [s.id, s.name]));
  for (const id of used) if (!names[id] && d.status.statusNames[id]) names[id] = d.status.statusNames[id]!;
  const newStatuses = found.statuses.filter(s => !d.status.statusNames[s.id]);
  if (newStatuses.length) notes.push(`New Jira statuses: ${newStatuses.map(s => s.name).join(', ')}`);
  const gone = [...used].filter(id => !found.statuses.some(s => s.id === id));
  if (gone.length) notes.push(`Mapped statuses no longer in the Jira workflow: ${gone.map(id => names[id] ?? id).join(', ')}`);
  d.status.statusNames = names;
  d.status.resolvedAt = found.readAt;
  if (!open.has(d.trello.defaultListId)) notes.push('The default intake list is closed or gone: choose another one');
  return notes;
}

// ---- People -------------------------------------------------------------------------------------
/** Adds newly discovered name matches (unconfirmed) that the draft does not have yet; returns their member ids. */
export function applyUserDiscovery(d: Draft, found: UserDiscovery): string[] {
  const have = new Set(d.users.map(u => u.trelloMemberId));
  const fresh = found.users.filter(u => u.isNew && !have.has(u.trelloMemberId));
  d.users.push(...fresh.map(({ trelloMemberId, jiraAccountId, displayName }) => ({ trelloMemberId, jiraAccountId, displayName, confirmed: false })));
  return fresh.map(u => u.trelloMemberId);
}

// ---- Task owner field ---------------------------------------------------------------------------
/**
 * Keeps the owner mapping valid against the people table after every edit: options of a person who is no longer a
 * confirmed row are dropped, and the whole field goes when that left none, or when no one is confirmed (people sync
 * off). A field chosen without any person yet stays (it is not written until the first option has one).
 */
export function pruneOwner(d: Draft): void {
  if (!d.owner) return;
  const confirmed = new Set(d.users.filter(u => u.confirmed).map(u => u.trelloMemberId));
  if (!confirmed.size) { delete d.owner; return; }
  const before = d.owner.options.length;
  d.owner.options = d.owner.options.filter(o => confirmed.has(o.trelloMemberId));
  if (before && !d.owner.options.length) delete d.owner;
}
/** The draft as it would be written: a field without a mapped option is no owner (for the unsaved-changes check). */
export function asWritten(d: Draft): Draft {
  if (!d.owner || d.owner.options.length) return d;
  const { owner: _none, ...rest } = d;
  return rest;
}
/** Sets the person of one owner option; '' leaves the option unmapped. */
export function setOwnerOption(d: Draft, optionId: string, trelloMemberId: string): void {
  if (!d.owner) return;
  // A person stands for one option only; an option keeps its place in the list (no change for the same choice).
  const options = d.owner.options.filter(o => o.optionId === optionId || !trelloMemberId || o.trelloMemberId !== trelloMemberId);
  const at = options.findIndex(o => o.optionId === optionId);
  if (!trelloMemberId) { if (at >= 0) options.splice(at, 1); }
  else if (at >= 0) options[at] = { optionId, trelloMemberId };
  else options.push({ optionId, trelloMemberId });
  d.owner.options = options;
}

// ---- Raw JSON diff ------------------------------------------------------------------------------
export interface DiffLine { kind: ' ' | '+' | '-' | '…'; text: string }
/** Line diff (LCS) with two lines of context around each change; unchanged stretches collapse to "…". */
export function lineDiff(before: string, after: string, context = 2): DiffLine[] {
  const a = before.split('\n'), b = after.split('\n'), n = a.length, m = b.length;
  if (n * m > 4_000_000) return [{ kind: '…', text: 'Too large for a line diff' }];
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const all: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { all.push({ kind: ' ', text: a[i]! }); i++; j++; }
    else if (i < n && (j >= m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) all.push({ kind: '-', text: a[i++]! });
    else all.push({ kind: '+', text: b[j++]! });
  }
  const keep = all.map((line, at) => line.kind !== ' ' || all.slice(Math.max(0, at - context), at + context + 1).some(l => l.kind !== ' '));
  const out: DiffLine[] = [];
  keep.forEach((k, at) => { if (k) out.push(all[at]!); else if (out.at(-1)?.kind !== '…') out.push({ kind: '…', text: '' }); });
  return out;
}

/** Section of an error path, for the per-section error lists. */
export type SectionId = 'general' | 'lists' | 'people' | 'labels' | 'fields';
export function sectionOf(path: string): SectionId {
  if (/^(status|trello)/.test(path)) return 'lists';
  if (path.startsWith('users')) return 'people';
  if (/^(labels|due)/.test(path)) return 'labels';
  if (/^(customFields|footerFields)/.test(path)) return 'fields';
  if (path.startsWith('owner')) return 'people';
  return 'general';
}
