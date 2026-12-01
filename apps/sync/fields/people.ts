import type { UserMapEntry } from '../config.ts';
import type { CycleContext } from '../engine.ts';
import type { TrelloMember } from '../clients/trello.ts';
import { loadPair, perPair, rejectedHold, remember } from '../pair-records.ts';
import type { Pair, Provider } from '../store.ts';

/** Last agreed state: the mapped members on the card in card order, and the assignee's account id. */
export interface PeopleState { members: string[]; assignee: string | null }
export type PeopleAction = {kind: 'add-member'; memberId: string} | {kind: 'assign'; accountId: string | null} | {kind: 'none'};

export function confirmedUsers(users: UserMapEntry[] = []) {
  const confirmed = users.filter(user => user.confirmed);
  return {byMember: new Map(confirmed.map(user => [user.trelloMemberId, user])), byAccount: new Map(confirmed.map(user => [user.jiraAccountId, user]))};
}
export const mappedMembers = (users: UserMapEntry[] | undefined, members: string[]) => members.filter(id => confirmedUsers(users).byMember.has(id));

/**
 * Jira has one assignee, a card several members. The assignee is always a member of the card and no member is ever removed.
 * Without a baseline (a new pair) the origin side counts as the side that changed.
 */
export function decidePeople(users: UserMapEntry[] | undefined, members: string[], assignee: string | null, base?: PeopleState, origin?: Provider): PeopleAction {
  const {byMember, byAccount} = confirmedUsers(users);
  const mapped = members.filter(id => byMember.has(id));
  const person = assignee === null ? undefined : byAccount.get(assignee);
  const jiraChanged = base ? assignee !== base.assignee : origin === 'jira';
  if (person && !members.includes(person.trelloMemberId)) {
    // The assignee's member left the card while Jira kept the assignee: the card decides.
    const left = base ? !jiraChanged && base.members.includes(person.trelloMemberId) : origin === 'trello';
    if (left) return {kind: 'assign', accountId: mapped.length ? byMember.get(mapped[0])!.jiraAccountId : null};
    // Only a change against the baseline acts; a stored difference (after reactivate) is kept.
    if (base && !jiraChanged) return {kind: 'none'};
    return {kind: 'add-member', memberId: person.trelloMemberId};
  }
  // A mapped member reached a card whose issue has no assignee. An unassign made in Jira is kept.
  if (assignee === null && mapped.length && !(base && jiraChanged) && (!base || mapped.some(id => !base.members.includes(id)))) {
    return {kind: 'assign', accountId: byMember.get(mapped[0])!.jiraAccountId};
  }
  return {kind: 'none'};
}

const boardMembers = new WeakMap<CycleContext, Promise<TrelloMember[]>>();
const membersOf = (c: CycleContext) => boardMembers.get(c) ?? boardMembers.set(c, c.runtime.trello!.members()).get(c)!;

async function syncPair(c: CycleContext, pair: Pair): Promise<void> {
  const loaded = await loadPair(c, pair);
  if (!loaded) return;
  let {card, issue} = loaded;
  const stored = c.store.baseline(pair.id, 'people');
  if (stored?.heldReason) return;
  const {byMember, byAccount} = confirmedUsers(c.config.users);
  // People without a confirmed mapping are ignored and listed once per person.
  const assignee = issue.fields.assignee ?? null, members = card.idMembers ?? [];
  if (assignee && !byAccount.has(assignee.accountId)) c.store.noteUnmapped(c.config.flow, 'person', 'jira', assignee.accountId, assignee.displayName);
  const strangers = members.filter(id => !byMember.has(id));
  if (strangers.length) for (const member of (await membersOf(c)).filter(member => strangers.includes(member.id))) c.store.noteUnmapped(c.config.flow, 'person', 'trello', member.id, member.fullName);
  const origin = c.store.intents(c.config.flow).find(intent => intent.pair_id === pair.id)?.origin_provider as Provider | undefined;
  const action = decidePeople(c.config.users, members, assignee?.accountId ?? null, stored?.value as PeopleState | undefined, origin);
  const state = (): PeopleState => ({members: mappedMembers(c.config.users, card.idMembers ?? []), assignee: issue.fields.assignee?.accountId ?? null});
  await rejectedHold(c, pair, 'people', state(), async () => {
    if (action.kind === 'add-member') {
      const current = [...members].sort();
      if (!(await c.runtime.trello!.addMember(card.id, action.memberId, {pair: pair.id, oldValue: current, expected: current})).sent) return;
      card = remember(c, await c.runtime.trello!.card(card.id));
      if (!card.idMembers?.includes(action.memberId)) return;
    } else if (action.kind === 'assign') {
      const current = assignee?.accountId ?? null;
      if (!(await c.runtime.jira!.setAssignee(issue.id, action.accountId, {pair: pair.id, oldValue: current, expected: current})).sent) return;
      issue = remember(c, await c.runtime.jira!.issue(issue.id));
      if ((issue.fields.assignee?.accountId ?? null) !== action.accountId) return;
    }
    // An unsent or unconfirmed write keeps the old baseline, so the change is seen again next cycle.
    c.store.setBaseline(pair.id, 'people', state());
  });
}

export const peopleHandler = perPair('people', syncPair);
