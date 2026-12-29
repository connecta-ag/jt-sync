// Pure rules shared by the onboarding proposal (server) and the web app (the wizard's notices, the settings editor):
// the mapping notices of lists and statuses, and the name matcher of the Task owner field. Type imports only, no
// Node module: the web bundle includes this file.
import type { DiscoveredTrelloField, EditableFlowConfig, FieldOption, OwnerField, UserMapEntry } from './api-types.ts';

// ---- Lists and statuses ---------------------------------------------------------------------------
type Mapping = Pick<EditableFlowConfig, 'trello' | 'status'>;
export interface MappingNotices {
  /** Open Trello lists without a Jira status. */
  lists: string[];
  /** Jira statuses without a Trello list. */
  statuses: string[];
  /** Set when no list shows the chosen Done status; name is empty when no Done status is chosen. */
  done: { name: string } | null;
}
/** What is not mapped in this draft, by name; each entry goes away when its cause is fixed. */
export function mappingNotices(d: Mapping): MappingNotices {
  const mappedLists = new Set(d.status.lists.map(l => l.listId)), mappedStatuses = new Set(d.status.lists.flatMap(l => l.statusIds));
  const done = d.status.doneStatusId;
  return {
    lists: d.trello.lists.filter(l => !l.closed && !mappedLists.has(l.id)).map(l => l.name),
    statuses: Object.entries(d.status.statusNames).filter(([id]) => !mappedStatuses.has(id)).map(([, name]) => name),
    done: done && mappedStatuses.has(done) ? null : { name: done ? d.status.statusNames[done] ?? done : '' }
  };
}
export const doneNotice = (done: { name: string }) => done.name
  ? `No Trello list shows the Done status “${done.name}”: map it to a list, or choose another Done status, on the Lists & statuses tab`
  : 'No Done status is chosen: choose one on the Lists & statuses tab';
/** The same notices as sentences (the proposal's warnings). */
export function mappingWarnings(d: Mapping): string[] {
  const n = mappingNotices(d);
  return [
    ...n.lists.map(name => `Trello list “${name}” has no Jira status: its cards are not synced until you map it`),
    ...n.statuses.map(name => `Jira status “${name}” has no Trello list: issues in it are not synced until you map it`),
    ...(n.done ? [doneNotice(n.done)] : [])
  ];
}

// ---- Task owner field -----------------------------------------------------------------------------
/** The conventional board dropdown name for the responsible person (compared case-insensitively). */
export const TASK_OWNER_NAME = 'task owner';
const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ß/g, 'ss');
const words = (text: string) => fold(text).split(/[\s.,;]+/).filter(Boolean);

/**
 * True when a dropdown option names this person: every whole word of the option is a word of the name, and every
 * initial (a single letter) starts one of the remaining words. Case, accents, ß/ss and word order do not matter
 * ("A. Smith" names "Alice Smith", "B. Jones" names "Jones Bob"). An option of initials only names no one.
 */
export function namesPerson(option: string, person: string): boolean {
  const o = words(option), rest = words(person);
  const whole = o.filter(w => w.length > 1), initials = o.filter(w => w.length === 1);
  if (!whole.length) return false;
  for (const w of whole) { const at = rest.indexOf(w); if (at < 0) return false; rest.splice(at, 1); }
  for (const c of initials) { const at = rest.findIndex(w => w.startsWith(c)); if (at < 0) return false; rest.splice(at, 1); }
  return true;
}

export type OwnerPerson = Pick<UserMapEntry, 'trelloMemberId' | 'displayName'>;
/** The confirmed people of a user map, once per Trello member: the only ones an owner option may name. */
export const ownerPeople = (users: readonly UserMapEntry[]): OwnerPerson[] =>
  users.filter((u, i) => u.confirmed && u.trelloMemberId && users.findIndex(x => x.confirmed && x.trelloMemberId === u.trelloMemberId) === i)
    .map(({ trelloMemberId, displayName }) => ({ trelloMemberId, displayName }));

/**
 * Each option to the one person it names. An option that names no one or several people stays unmapped, and so do
 * options that name the same person (a person stands for one option only).
 */
export function matchOwnerOptions(options: readonly FieldOption[], people: readonly OwnerPerson[]): OwnerField['options'] {
  const hits = options.flatMap(option => {
    const named = people.filter(p => namesPerson(option.name, p.displayName));
    return named.length === 1 ? [{ optionId: option.id, trelloMemberId: named[0]!.trelloMemberId }] : [];
  });
  return hits.filter(hit => hits.filter(other => other.trelloMemberId === hit.trelloMemberId).length === 1);
}

/** The board's dropdown named "Task owner", if any. */
export const taskOwnerField = (fields: readonly DiscoveredTrelloField[]) => fields.find(f => f.type === 'list' && f.name.trim().toLowerCase() === TASK_OWNER_NAME);

/**
 * The proposal for a flow without an owner field: the board's "Task owner" dropdown with each option matched to a
 * confirmed person. Undefined when the board has no such field; options may be empty (nothing matched).
 */
export function proposeOwner(fields: readonly DiscoveredTrelloField[], users: readonly UserMapEntry[]): OwnerField | undefined {
  const field = taskOwnerField(fields);
  if (!field) return undefined;
  return { trelloFieldId: field.id, options: matchOwnerOptions(field.options, ownerPeople(users)) };
}

/** Said while options of the chosen owner field have no person (the wizard's notice; null when all are mapped or none is chosen). */
export function ownerNotice(owner: OwnerField | undefined, fields: readonly DiscoveredTrelloField[]): string | null {
  const total = owner ? fields.find(f => f.id === owner.trelloFieldId)?.options.length ?? 0 : 0;
  if (!owner || owner.options.length >= total) return null;
  return owner.options.length
    ? `Task owner field: ${owner.options.length} of ${total} options have a person; choose people for the others on the People tab if they should lead the Jira assignee`
    : `Task owner field: none of its ${total} options matched a confirmed person by name; choose people on the People tab, or the field stays off`;
}
