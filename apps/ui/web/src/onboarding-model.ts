// Pure helpers of the onboarding wizard (VS4): flow name suggestion and checks, unmapped lists and statuses.
import type { Draft } from './settings-model.ts';

/** As validFlowName on the server; "new" is the wizard's own address. */
export const RESERVED_FLOWS = ['soak', 'shared', 'new'];
export function suggestFlowName(projectKey: string): string {
  return projectKey.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
}
/** Null when usable, else the reason; `taken` are the flows that exist already. */
export function flowNameProblem(name: string, taken: string[]): string | null {
  if (!name) return 'Choose a flow name';
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) return 'Lower-case letters, digits and dashes, at most 32 characters, starting with a letter or digit';
  if (RESERVED_FLOWS.includes(name)) return `${name} is reserved`;
  if (taken.includes(name)) return `A flow named ${name} exists already`;
  return null;
}
/** Open Trello lists without a Jira status and Jira statuses without a list, by name. */
export function unmapped(d: Draft): { lists: string[]; statuses: string[] } {
  const mappedLists = new Set(d.status.lists.map(l => l.listId)), mappedStatuses = new Set(d.status.lists.flatMap(l => l.statusIds));
  return {
    lists: d.trello.lists.filter(l => !l.closed && !mappedLists.has(l.id)).map(l => l.name),
    statuses: Object.entries(d.status.statusNames).filter(([id]) => !mappedStatuses.has(id)).map(([, name]) => name)
  };
}
