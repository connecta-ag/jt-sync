import type { OwnerField, UserMapEntry } from '../config.ts';
import type { CycleContext } from '../engine.ts';
import type { TrelloCard, TrelloMember } from '../clients/trello.ts';
import { loadPair, perPair, rejectedHold, remember } from '../pair-records.ts';
import { jiraQuietly } from '../quiet.ts';
import { customItem } from './custom-fields.ts';
import type { Pair, Provider } from '../store.ts';

/**
 * Last agreed state: the mapped members on the card in card order, and the assignee's account id. With an owner field
 * also the owner's Trello member id (null: no value or an unmapped option); a baseline without that key was stored
 * before the owner rule and counts as never seen by it.
 */
export interface PeopleState { members: string[]; assignee: string | null; owner?: string | null }
/**
 * `step`: a member added before the owner rule's write on the other side; the baseline is stored after that write.
 * `backfill`: an owner rule write for a pair whose baseline has no owner key, limited per cycle.
 */
export type PeopleAction = {kind: 'add-member'; memberId: string; step?: true; backfill?: true} | {kind: 'assign'; accountId: string | null; backfill?: true}
  | {kind: 'set-owner'; optionId: string; backfill?: true} | {kind: 'hold'; reason: string} | {kind: 'none'};
/** The card's owner value: the option id, null without a value; a value that is not an option counts as an unmapped option. */
export interface OwnerInput { field: OwnerField; optionId: string | null }
/** Owner rule writes for pairs never seen by it, per cycle and flow: switching the rule on cannot fill the gate's 40 writes. */
export const ownerBackfillPerCycle = 10;
export const ownerConflict = 'Owner field and Jira assignee both changed to different people; check both sides and reactivate the pair';

export function confirmedUsers(users: UserMapEntry[] = []) {
  const confirmed = users.filter(user => user.confirmed);
  return {byMember: new Map(confirmed.map(user => [user.trelloMemberId, user])), byAccount: new Map(confirmed.map(user => [user.jiraAccountId, user]))};
}
export const mappedMembers = (users: UserMapEntry[] | undefined, members: string[]) => members.filter(id => confirmedUsers(users).byMember.has(id));
/** The card's owner option id: null without a value, '' for a value that is no option. */
export function ownerOption(card: Pick<TrelloCard, 'customFieldItems'>, field: OwnerField): string | null {
  const item = card.customFieldItems?.find(item => item.idCustomField === field.trelloFieldId);
  return !item ? null : item.idValue ? item.idValue : item.value && Object.keys(item.value).length ? '' : null;
}
/** The confirmed person an owner option names, by Trello member id; null for no value or an unmapped option. */
export function ownerMember(users: UserMapEntry[] | undefined, field: OwnerField, optionId: string | null): string | null {
  const option = optionId ? field.options.find(option => option.optionId === optionId) : undefined;
  return option && confirmedUsers(users).byMember.has(option.trelloMemberId) ? option.trelloMemberId : null;
}

/**
 * The owner rule (only with an owner field). Undefined: the owner has nothing to do and the member rule decides.
 * 1. The owner leads at first sight and when it changes on the card: its person is assigned.
 * 2. A Jira reassignment with the owner unchanged sets the owner option of the new assignee (if it has one).
 * 3. Both changed to different people: held. 4. An empty owner is filled from the assignee at first sight or on a
 * Jira change, never cleared; an unassign never clears it. An unmapped option is never acted on.
 * The assignee is a card member first: a missing member is added, the other side follows next cycle.
 */
function decideOwner(users: UserMapEntry[] | undefined, members: string[], assignee: string | null, base: PeopleState | undefined, origin: Provider | undefined, owner: OwnerInput): PeopleAction | undefined {
  const {byMember, byAccount} = confirmedUsers(users);
  const lead = byMember.get(ownerMember(users, owner.field, owner.optionId) ?? '');
  const person = assignee === null ? undefined : byAccount.get(assignee);
  const seen = !!base && Object.hasOwn(base, 'owner');
  const jiraChanged = base ? assignee !== base.assignee : origin === 'jira';
  // A new pair (no baseline) is bounded by the intake budget instead.
  const flag = base && !seen ? {backfill: true as const} : {};
  const step = (target: UserMapEntry, action: PeopleAction): PeopleAction => members.includes(target.trelloMemberId) ? action : {kind: 'add-member', memberId: target.trelloMemberId, step: true, ...flag};
  if (lead && (!seen || lead.trelloMemberId !== base!.owner)) {
    if (assignee === lead.jiraAccountId) return;
    if (seen && jiraChanged) return {kind: 'hold', reason: ownerConflict};
    return step(lead, {kind: 'assign', accountId: lead.jiraAccountId, ...flag});
  }
  if (!person) return;
  const option = owner.field.options.find(option => option.trelloMemberId === person.trelloMemberId)?.optionId;
  if (!option || option === owner.optionId) return;
  if (lead ? jiraChanged : owner.optionId === null && (!seen || jiraChanged)) return step(person, {kind: 'set-owner', optionId: option, ...flag});
}

/**
 * Jira has one assignee, a card several members. The assignee is always a member of the card and no member is ever removed.
 * Without a baseline (a new pair) the origin side counts as the side that changed.
 * With an owner field the owner rule decides first, and where the member rule picks the first mapped member it picks the owner.
 */
export function decidePeople(users: UserMapEntry[] | undefined, members: string[], assignee: string | null, base?: PeopleState, origin?: Provider, owner?: OwnerInput): PeopleAction {
  const {byMember, byAccount} = confirmedUsers(users);
  if (owner) { const action = decideOwner(users, members, assignee, base, origin, owner); if (action) return action; }
  const lead = owner ? byMember.get(ownerMember(users, owner.field, owner.optionId) ?? '') : undefined;
  const mapped = members.filter(id => byMember.has(id));
  const pick = (): PeopleAction => {
    if (lead && !members.includes(lead.trelloMemberId)) return {kind: 'add-member', memberId: lead.trelloMemberId, step: true};
    const accountId = lead ? lead.jiraAccountId : mapped.length ? byMember.get(mapped[0])!.jiraAccountId : null;
    return accountId === assignee ? {kind: 'none'} : {kind: 'assign', accountId};
  };
  const person = assignee === null ? undefined : byAccount.get(assignee);
  const jiraChanged = base ? assignee !== base.assignee : origin === 'jira';
  if (person && !members.includes(person.trelloMemberId)) {
    // The assignee's member left the card while Jira kept the assignee: the card decides.
    const left = base ? !jiraChanged && base.members.includes(person.trelloMemberId) : origin === 'trello';
    // The owner still names the assignee: kept, the member is not added back.
    if (left) return lead === person ? {kind: 'none'} : pick();
    // Only a change against the baseline acts; a stored difference (after reactivate) is kept.
    if (base && !jiraChanged) return {kind: 'none'};
    return {kind: 'add-member', memberId: person.trelloMemberId};
  }
  // A mapped member reached a card whose issue has no assignee. An unassign made in Jira is kept.
  if (assignee === null && mapped.length && !(base && jiraChanged) && (!base || mapped.some(id => !base.members.includes(id)))) return pick();
  return {kind: 'none'};
}

/**
 * The engine's people writes for one pair from a starting baseline until nothing is left to do, as the handler makes
 * them (one per cycle): adoption counts and checks its seeded baselines with it. Members are all card member ids.
 */
export function simulatePeople(users: UserMapEntry[] | undefined, owner: OwnerField | undefined, start: {members: string[]; assignee: string | null; optionId: string | null}, base: PeopleState): {writes: Exclude<PeopleAction, {kind: 'none' | 'hold'}>[]; held?: string} {
  let {members, assignee, optionId} = start;
  const writes: Exclude<PeopleAction, {kind: 'none' | 'hold'}>[] = [];
  for (let i = 0; i < 6; i++) {
    const action = decidePeople(users, members, assignee, base, undefined, owner ? {field: owner, optionId} : undefined);
    if (action.kind === 'none') return {writes};
    if (action.kind === 'hold') return {writes, held: action.reason};
    writes.push(action);
    if (action.kind === 'add-member') members = [...members, action.memberId];
    else if (action.kind === 'assign') assignee = action.accountId;
    else optionId = action.optionId;
    if (!(action.kind === 'add-member' && action.step)) base = {members: mappedMembers(users, members), assignee, ...(owner ? {owner: ownerMember(users, owner, optionId)} : {})};
  }
  throw new Error('People decision does not settle');
}

// Cross-cycle member cache supplies display names for noteUnmapped() only; it never authorizes writes.
// WriteGate always reads the board's current members fresh before sending an add-member mutation.
// refreshedInCycle caps forced refreshes (for former or unknown card members) to at most one per cycle.
const boardMembers = new WeakMap<object, {until: number; value: Promise<TrelloMember[]>}>();
const refreshedInCycle = new WeakSet<CycleContext>();
function membersOf(c: CycleContext, refresh = false): Promise<TrelloMember[]> {
  let cached = boardMembers.get(c.runtime);
  const needsFetch = !cached || cached.until <= Date.now() || (refresh && !refreshedInCycle.has(c));
  if (needsFetch) {
    refreshedInCycle.add(c);
    const entry = {until: Date.now() + 600_000, value: c.runtime.trello!.members()};
    entry.value = entry.value.catch(error => {if (boardMembers.get(c.runtime) === entry) boardMembers.delete(c.runtime); throw error;});
    boardMembers.set(c.runtime, cached = entry);
  }
  return cached!.value;
}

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
  if (strangers.length) {
    let known = await membersOf(c);
    if (strangers.some(id => !known.some(member => member.id === id))) known = await membersOf(c, true);
    for (const member of known.filter(member => strangers.includes(member.id))) c.store.noteUnmapped(c.config.flow, 'person', 'trello', member.id, member.fullName);
  }
  const origin = c.store.intents(c.config.flow).find(intent => intent.pair_id === pair.id)?.origin_provider as Provider | undefined;
  const owner = c.config.owner, base = stored?.value as PeopleState | undefined;
  const optionId = owner ? ownerOption(card, owner) : null;
  // An unmapped owner option is listed once and never acted on.
  if (owner && optionId !== null && !ownerMember(c.config.users, owner, optionId)) c.store.noteUnmapped(c.config.flow, 'owner', 'trello', optionId || '(not an option)', optionId || '(not an option)');
  const action = decidePeople(c.config.users, members, assignee?.accountId ?? null, base, origin, owner ? {field: owner, optionId} : undefined);
  const state = (): PeopleState => ({members: mappedMembers(c.config.users, card.idMembers ?? []), assignee: issue.fields.assignee?.accountId ?? null,
    ...(owner ? {owner: ownerMember(c.config.users, owner, ownerOption(card, owner))} : {})});
  if (action.kind === 'hold') { c.store.holdBaseline(pair.id, 'people', state(), action.reason); return; }
  if (action.kind !== 'none' && 'backfill' in action) {
    // Switching the owner rule on: at most ownerBackfillPerCycle such writes per cycle, the rest waits.
    if ((c.ownerBackfills ?? 0) >= ownerBackfillPerCycle) return;
    c.ownerBackfills = (c.ownerBackfills ?? 0) + 1;
  }
  await rejectedHold(c, pair, 'people', state(), async () => {
    if (action.kind === 'add-member') {
      const current = [...members].sort();
      if (!(await c.runtime.trello!.addMember(card.id, action.memberId, {pair: pair.id, oldValue: current, expected: current})).sent) return;
      card = remember(c, await c.runtime.trello!.card(card.id));
      if (!card.idMembers?.includes(action.memberId)) return;
      // The owner rule's write on the other side follows next cycle against the same baseline.
      if (action.step) return;
    } else if (action.kind === 'assign') {
      const current = assignee?.accountId ?? null;
      // Nobody needs a mail about being assigned to a finished issue (an adopted board aligns hundreds of them).
      const context = {pair: pair.id, oldValue: current, expected: current}, finished = issue.fields.status.statusCategory?.key === 'done';
      const write = (quiet: boolean) => c.runtime.jira!.setAssignee(issue.id, action.accountId, quiet ? {...context, quiet} : context);
      if (!(await (finished ? jiraQuietly(c, write) : write(false))).sent) return;
      issue = remember(c, await c.runtime.jira!.issue(issue.id));
      if ((issue.fields.assignee?.accountId ?? null) !== action.accountId) return;
    } else if (action.kind === 'set-owner') {
      const current = customItem(card, owner!.trelloFieldId);
      if (!(await c.runtime.trello!.setCustomField(card.id, owner!.trelloFieldId, {idValue: action.optionId}, {pair: pair.id, oldValue: current, expected: current})).sent) return;
      card = remember(c, await c.runtime.trello!.card(card.id));
      if (ownerOption(card, owner!) !== action.optionId) return;
    }
    // An unsent or unconfirmed write keeps the old baseline, so the change is seen again next cycle.
    c.store.setBaseline(pair.id, 'people', state());
  });
}

export const peopleHandler = perPair('people', syncPair);
