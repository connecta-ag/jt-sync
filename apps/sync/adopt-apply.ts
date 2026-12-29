import { readFileSync } from 'node:fs';
import { loadAdoptConfig, loadConfig, type AdoptConfig, type SyncConfig } from './config.ts';
import { readOnlyClients } from './adopt-read.ts';
import { createRuntime, requireClients } from './runtime.ts';
import type { JiraField, JiraIssue } from './clients/jira.ts';
import type { TrelloCard, TrelloCustomField, TrelloLabel } from './clients/trello.ts';
import { JiraClient } from './clients/jira.ts';
import { TrelloClient } from './clients/trello.ts';
import { appendAdf, appendMarkdown, canonicalUrl, footerOptions, parseAdf, parseMarkdown, type Adf, type AttachmentLink, type FooterOptions, type Link } from './footer.ts';
import { adfBody, FooterError, markdownBody } from './footer.ts';
import { ownsCard, ownsIssue, rawCardBody, rawIssueBody, stable } from './adopt-footer.ts';
import { classify } from './adopt.ts';
import { readAdoptionInput, type AdoptionInput } from './adopt-read.ts';
import { cardBody, descriptionHold, issueBody, mediaEquivalent, sameBlocks, type Body } from './fields/description.ts';
import { statusValues } from './fields/status.ts';
import { confirmedUsers, mappedMembers, ownerMember, ownerOption, simulatePeople, type PeopleState } from './fields/people.ts';
import { labelMap, labelValues, sameSet } from './fields/labels.ts';
import { cardDate } from './fields/due.ts';
import { customKey, customValues, type CustomValue } from './fields/custom-fields.ts';
import { footerFieldLines } from './footer-fields.ts';
import { attachmentLinks } from './attachments.ts';
import { cardTitle, humanTitle, validTitle } from './title.ts';
import { adoptionSuspension, archivedSuspension, GateRefusal, writesPerCycle, type WriteGate } from './gate.ts';
export { archivedSuspension } from './gate.ts';
import { ProviderError, settleAll } from './http.ts';
import { Store } from './store.ts';
import { cardFooters, evidenceText, foreignPrefix, issueFooters, titleKey, type AdoptionPlan } from './adopt.ts';
import type { Block } from './markdown.ts';

export type AdoptRule = 'trelloLeads' | 'lastChanged';
export type ArchivedMode = 'suspended' | 'skip';
/** The application's defaults (owner decision of 14 November 2026); per flow in adoption.rule and adoption.archived; the command line overrides both. */
export const defaultRule: AdoptRule = 'trelloLeads', defaultArchived: ArchivedMode = 'suspended';
const ruleNames = {'trello-leads': 'trelloLeads', 'last-change-wins': 'lastChanged'} as const;
export function adoptionOptions(config: Pick<SyncConfig, 'adoption'>, cli: {rule?: string; archived?: string}): {rule: AdoptRule; archived: ArchivedMode} {
  const rule = cli.rule ?? config.adoption?.rule, archived = cli.archived ?? config.adoption?.archived;
  if (rule !== undefined && !(rule in ruleNames)) throw new GateRefusal('--rule is trello-leads or last-change-wins');
  if (archived !== undefined && archived !== 'suspended' && archived !== 'skip') throw new GateRefusal('--archived is suspended or skip');
  return {rule: rule === undefined ? defaultRule : ruleNames[rule as keyof typeof ruleNames], archived: (archived as ArchivedMode | undefined) ?? defaultArchived};
}
/** Writes the engine may make for released pairs in its first cycle: below the loop breaker's 50, with room for outside events. */
export const releaseBudget = 40;
/** Writes of one field of one pair: below the loop breaker's ten in ten minutes (adoption itself writes the footer twice). */
export const fieldWriteLimit = 8;
/** adopt-apply's own footer writes: a new gate cycle after this many pairs (two writes each). */
export const footerPairsPerCycle = 20;

// ---------------------------------------------------------------------------------------------
// Footer separation. The tolerant reader finds the Unito block; a separation counts only when the
// canonical body without it equals the canonical description minus exactly that block.
// ---------------------------------------------------------------------------------------------
export type Separation<T> = {ok: true; body: T; footer: 'engine' | 'unito-last' | 'unito-inline' | 'none'} | {ok: false; reason: string};
const plain = (block: Block) => block.type === 'paragraph' || block.type === 'heading' ? block.content.map(span => span.text).join('') : '';

/** Accepts the body when the only removed content is the footer paragraph and, for a trailing footer, one rule directly above it. */
export function sameBodyWithout(original: Block[], body: Block[], marker: string, trailing: boolean): boolean {
  const index = original.flatMap((block, i) => plain(block).startsWith(marker) ? [i] : []);
  if (index.length !== 1) return false;
  const expected = [...original.slice(0, index[0]), ...original.slice(index[0] + 1)];
  if (sameBlocks(body, expected)) return true;
  return trailing && index[0] === original.length - 1 && expected.at(-1)?.type === 'rule' && sameBlocks(body, expected.slice(0, -1));
}

export function separateCard(desc: string, opts: FooterOptions = {}): Separation<string> {
  const raw = rawCardBody(desc, opts);
  if ('reason' in raw) return {ok: false, reason: raw.reason};
  if (raw.footer === 'none' || raw.footer === 'engine') return {ok: true, body: raw.body, footer: raw.footer};
  try {
    if (!sameBodyWithout(cardBody(desc, opts).blocks, cardBody(raw.body, opts).blocks, '┆Card is synchronized', raw.footer === 'unito-last')) return {ok: false, reason: 'Removing the Unito footer would change the card body'};
  } catch { return {ok: false, reason: 'The card description cannot be read by the converter'}; }
  return {ok: true, body: raw.body, footer: raw.footer};
}

export function separateIssue(description: Adf | null, opts: FooterOptions = {}): Separation<Adf> {
  const raw = rawIssueBody(description, opts);
  if ('reason' in raw) return {ok: false, reason: raw.reason};
  if (raw.footer === 'none' || raw.footer === 'engine') return {ok: true, body: raw.body, footer: raw.footer};
  try {
    if (!sameBodyWithout(issueBody(description, opts).blocks, issueBody(raw.body, opts).blocks, '┆Issue is synchronized', raw.footer === 'unito-last')) return {ok: false, reason: 'Removing the Unito footer would change the issue body'};
  } catch { return {ok: false, reason: 'The issue description cannot be read by the converter'}; }
  return {ok: true, body: raw.body, footer: raw.footer};
}

export const issueLinkOf = (site: string, issue: Pick<JiraIssue, 'id' | 'key'>): Link => ({provider: 'jira', id: issue.id, url: `${site}/browse/${issue.key}`});
export const cardLinkOf = (card: Pick<TrelloCard, 'id' | 'url'>, opts: FooterOptions = {}): Link => ({provider: 'trello', id: card.id, url: canonicalUrl(card.url, opts)});

/** The engine's own footers for both records, as its title and attachment handlers would write them. */
export function adoptedFooters(config: SyncConfig, definitions: TrelloCustomField[], card: TrelloCard, issue: JiraIssue, cardSide: string, issueSide: Adf): {desc: string; description: Adf; onCard: AttachmentLink[]; onIssue: AttachmentLink[]} {
  const jiraUrl = `${config.jira.site}/browse/${issue.key}`, fo = footerOptions(config);
  const onCard = [...footerFieldLines(config, definitions, card), ...attachmentLinks((card.attachments ?? []).map(file => ({name: file.name, url: file.url})), jiraUrl, fo)];
  const onIssue = attachmentLinks((issue.fields.attachment ?? []).map(file => ({name: file.filename, url: `${config.jira.site}/rest/api/3/attachment/content/${encodeURIComponent(file.id)}`})), card.url, fo);
  return {desc: appendMarkdown(cardSide, issueLinkOf(config.jira.site, issue), onIssue, fo), description: appendAdf(issueSide, cardLinkOf(card, fo), onCard, fo), onCard, onIssue};
}

// ---------------------------------------------------------------------------------------------
// Starting values. Equal fields store the common value. A differing field stores the losing side's
// value on both sides, so the engine's ordinary three way rule writes the winner in its next cycle.
// ---------------------------------------------------------------------------------------------
export interface Difference { field: string; target: 'jira' | 'trello' | null; writes: number; note?: string }
export interface Start {
  newer: 'trello' | 'jira'; values: Record<string, {trello: unknown; jira: unknown}>; differences: Difference[]; equal: string[]; expectedWrites: number; maxFieldWrites: number;
  /** The engine's first cycle would write something the adoption must not start: the pair is held with this reason. */
  refuse?: string;
}
export interface Definitions { board: TrelloCustomField[]; jira: JiraField[]; labels: TrelloLabel[] }

export function newerSide(card: Pick<TrelloCard, 'dateLastActivity'>, issue: {fields: {updated: string}}): 'trello' | 'jira' {
  return Date.parse(card.dateLastActivity) >= Date.parse(issue.fields.updated) ? 'trello' : 'jira';
}

export function startingValues(config: SyncConfig, defs: Definitions, card: TrelloCard, issue: JiraIssue, bodies: {trello: Body; jira: Body}, rule: AdoptRule, newer: 'trello' | 'jira' = newerSide(card, issue)): Start {
  const winner = rule === 'trelloLeads' ? 'trello' : newer, target = winner === 'trello' ? 'jira' as const : 'trello' as const;
  const values: Start['values'] = {}, differences: Difference[] = [], equal: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  function field<T>(name: string, t: T, j: T, eq: (a: T, b: T) => boolean = same, writes = 1, note?: string): void {
    if (eq(t, j)) { values[name] = {trello: t, jira: t}; equal.push(name); return; }
    const loser = winner === 'trello' ? j : t;
    values[name] = {trello: loser, jira: loser};
    differences.push({field: name, target: writes ? target : null, writes, ...(note ? {note} : {})});
  }
  // ct is the engine's reading of the card title: it strips the pair's own key only.
  const sep = config.titleSeparator, ct = humanTitle(card.name, issue.key, sep), jt = issue.fields.summary;
  const foreign = foreignPrefix(card.name, issue.key, sep);
  let refuse: string | undefined;
  if (foreign && !validTitle(ct)) {
    // The engine reads the whole card title, foreign key included: longer than 255 characters, it would hold the title for good.
    values.title = {trello: ct, jira: ct};
    refuse = `the card title starts with ${foreign.key}, the key of another issue, and with it the title is longer than 255 characters: the engine would hold it. Remove ${foreign.key} from the card title and run adopt-apply again`;
    differences.push({field: 'title', target: null, writes: 0, note: 'held: the card title carries the key of another issue'});
  } else if (foreign && foreign.human === jt) {
    // Rule (d), titles equal after the foreign key: seeded with the engine's reading on both sides, its three way rule
    // sees only the summary differ and writes the card title once, with the pair's key in place of the foreign one.
    values.title = {trello: ct, jira: ct}; equal.push('title');
    differences.push({field: 'title', target: 'trello', writes: 1, note: `key prefix restored (the title carried ${foreign.key})`});
  } else if (foreign && (winner === 'trello' || titleKey(jt, sep))) {
    // The engine can only send the whole card title to Jira, foreign key included, and a summary that starts with a
    // key itself (Unito may have copied the card title) would reach the card behind the pair's key: a doubled prefix.
    values.title = {trello: ct, jira: ct};
    refuse = `the card title starts with ${foreign.key}, the key of another issue, and the title after it differs from the issue summary: the engine would carry ${foreign.key} into the Jira summary or double the key on the card. Remove ${foreign.key} from the card title and run adopt-apply again`;
    differences.push({field: 'title', target: null, writes: 0, note: 'held: the card title carries the key of another issue'});
  } else {
    // With a foreign key and a plain Jira summary winning, the engine writes the summary to the card under the pair's key.
    field('title', ct, jt);
    // The title handler restores the key prefix once the title is settled on the card's value.
    if ((winner === 'trello' || ct === jt) && card.name !== cardTitle(ct, issue.key, sep)) differences.push({field: 'title', target: 'trello', writes: 1, note: 'key prefix restored'});
  }

  if (!sameBlocks(bodies.trello.blocks, bodies.jira.blocks) && mediaEquivalent(bodies.trello, bodies.jira)) {
    // The same picture at the same place on both sides: equal, with one starting value per side, as the engine stores it.
    values.description = {trello: bodies.trello.blocks, jira: bodies.jira.blocks}; equal.push('description');
  } else {
    const hold = descriptionHold({kind: 'write', target, value: winner === 'trello' ? bodies.trello.blocks : bodies.jira.blocks}, bodies.trello, bodies.jira);
    field('description', bodies.trello.blocks, bodies.jira.blocks, sameBlocks, hold ? 0 : 1, hold ? 'held: the engine refuses this write' : undefined);
  }

  const status = statusValues(config, card, issue);
  if (status.trello && status.jira) field('status', status.trello, status.jira);
  else differences.push({field: 'status', target: null, writes: 0, note: status.trello ? 'Jira status has no list: held by the engine' : 'list has no status: held by the engine'});

  // People: one agreed state. The base is chosen so that decidePeople acts for the winner, or keeps.
  const {byAccount} = confirmedUsers(config.users), members = mappedMembers(config.users, card.idMembers ?? []);
  const assignee = issue.fields.assignee?.accountId ?? null, person = assignee === null ? undefined : byAccount.get(assignee);
  const current: PeopleState = {members, assignee};
  let people: {base: PeopleState; difference?: Difference};
  if (assignee !== null && !person || person && members.includes(person.trelloMemberId) || assignee === null && !members.length) people = {base: current};
  else if (person) {
    // The assignee is not on the card. Trello wins: the member "left", the engine reassigns. Jira wins: the member is added.
    people = {base: winner === 'trello' ? {members: [...members, person.trelloMemberId], assignee} : {members, assignee: null}, difference: {field: 'people', target, writes: 1}};
  } else {
    // No assignee, mapped members on the card. Trello wins: the first member is assigned. Jira wins: the engine never removes a member.
    people = {base: winner === 'trello' ? {members: [], assignee: null} : current,
      difference: {field: 'people', target: winner === 'trello' ? 'jira' : null, writes: winner === 'trello' ? 1 : 0, ...(winner === 'trello' ? {} : {note: 'kept: the engine never removes a card member'})}};
  }
  if (!config.owner) {
    values.people = {trello: people.base, jira: people.base};
    if (people.difference) differences.push(people.difference); else equal.push('people');
  } else {
    // With an owner field the seeded owner decides what the owner rule does; every seed carries the owner key (no backfill).
    const owner = config.owner, optionId = ownerOption(card, owner), lead = ownerMember(config.users, owner, optionId);
    const leadAccount = lead === null ? null : confirmedUsers(config.users).byMember.get(lead)!.jiraAccountId;
    const option = person && owner.options.find(o => o.trelloMemberId === person.trelloMemberId)?.optionId;
    let base: PeopleState;
    // Jira wins: the owner follows the assignee's option (rule 2, or rule 4 on an empty owner) through a seeded Jira change.
    if (winner === 'jira' && option && option !== optionId && (lead !== null || optionId === null)) base = {members: people.base.members, assignee: null, owner: lead};
    // Trello wins: an owner that differs from the assignee is assigned (rule 1) through a seeded owner change.
    else base = {...people.base, owner: winner === 'trello' && lead !== null && assignee !== leadAccount ? null : lead};
    const run = simulatePeople(config.users, owner, {members: card.idMembers ?? [], assignee, optionId}, base);
    values.people = {trello: base, jira: base};
    if (run.held) differences.push({field: 'people', target: null, writes: 0, note: `held: ${run.held}`});
    else if (run.writes.length) for (const write of run.writes) differences.push({field: 'people', target: write.kind === 'assign' ? 'jira' : 'trello', writes: 1, note: write.kind === 'set-owner' ? 'owner option set' : write.kind === 'add-member' ? 'card member added' : 'assignee set'});
    else if (!people.difference && (lead === null || assignee === leadAccount)) equal.push('people');
    else differences.push({field: 'people', target: null, writes: 0, note: 'kept: the engine does not act on this difference'});
  }

  const labels = labelValues(labelMap(config, defs.labels), card, issue, !!config.labels?.createMissingBoardLabels);
  const labelWrites = target === 'jira' ? 1 : labels.jira.filter(l => !labels.trello.includes(l)).length + labels.trello.filter(l => !labels.jira.includes(l)).length;
  field('labels', labels.trello, labels.jira, sameSet, labelWrites);

  field('due', cardDate(config, card), issue.fields.duedate ?? null);

  for (const mapping of config.customFields ?? []) {
    const board = defs.board.find(f => f.id === mapping.trelloFieldId), jira = defs.jira.find(f => f.id === mapping.jiraFieldId), key = customKey(mapping);
    if (!board || !jira) { differences.push({field: key, target: null, writes: 0, note: 'field definition missing: held by the engine'}); continue; }
    const v = customValues(mapping, board, jira, card, issue, config.due);
    if (v.trello === undefined || v.jira === undefined) { differences.push({field: key, target: null, writes: 0, note: 'value without counterpart: held by the engine'}); continue; }
    const raw = issue.fields[mapping.jiraFieldId] as {id?: string} | null | undefined, defaultValue = !!jira.defaultValue?.id && raw?.id === jira.defaultValue.id;
    if (mapping.jiraClearable === false && v.trello === null && v.jira !== null && (winner === 'trello' || defaultValue)) {
      // As the engine's empty start: an empty card and a Jira value that cannot be cleared (or is the default) are both kept.
      values[key] = {trello: v.trello, jira: v.jira};
      differences.push({field: key, target: null, writes: 0, note: 'kept: the Jira value cannot be cleared or is the default'});
      continue;
    }
    const direction = mapping.direction;
    if (direction !== 'both' && (direction === 'trelloToJira' ? target !== 'jira' : target !== 'trello') && !same(v.trello, v.jira)) {
      values[key] = {trello: v.trello, jira: v.jira};
      differences.push({field: key, target: null, writes: 0, note: 'kept: the mapping does not write in this direction'});
      continue;
    }
    field<CustomValue>(key, v.trello, v.jira);
  }
  const perField = new Map<string, number>();
  for (const d of differences) perField.set(d.field, (perField.get(d.field) ?? 0) + d.writes);
  return {newer, values, differences, equal, expectedWrites: differences.reduce((n, d) => n + d.writes, 0), maxFieldWrites: Math.max(0, ...perField.values()), ...(refuse ? {refuse} : {})};
}

// ---------------------------------------------------------------------------------------------
// Pairing evidence on the fresh read: the planner's rules, decided again before anything is written
// ---------------------------------------------------------------------------------------------
export type Evidence = {kind: 'mutual' | 'repairable' | 'manual'; evidence: string} | {reason: string};
/**
 * The relationship on the exact snapshots a write is built from: mutual, repairable (b) mutual with a footer that is
 * not last, repairable (d) mutual with a foreign key in front of the card title, repairable (a) only the issue links a
 * card without footer whose title carries its key, repairable (c) the card's one legacy footer names the issue the
 * fresh classification proved stale (`staleFooter`) while its title carries this issue's key and this issue links it,
 * or a manual pair with its evidence. Any other footer, and any engine-owned footer or ownership fragment, that names
 * another record is a contradiction, never overwritten.
 */
export function pairEvidence(card: Pick<TrelloCard, 'id' | 'shortLink' | 'name' | 'desc'>, issue: Pick<JiraIssue, 'id' | 'key'> & {fields: {description: Adf | null}}, separator: string, manual = false, opts: FooterOptions = {}, staleFooter?: string): Evidence {
  const cardSide = cardFooters(card.desc, opts), issueSide = issueFooters(issue.fields.description, opts);
  if (parseMarkdown(card.desc, opts).some(link => link.owned && link.id !== issue.id)) return {reason: 'the card footer names another issue in its ownership fragment'};
  if (parseAdf(issue.fields.description, opts).some(link => link.owned && link.id !== card.id)) return {reason: 'the issue footer names another card in its ownership fragment'};
  // Rule (c) holds only for the very link the fresh classification proved stale, in a footer without any ownership fragment.
  const stale = staleFooter !== undefined && staleFooter !== issue.key && cardSide.length === 1 && !cardSide[0].owned && cardSide[0].target === staleFooter && titleKey(card.name, separator) === issue.key;
  const otherIssue = stale ? undefined : cardSide.find(f => f.target !== issue.key), otherCard = issueSide.find(f => ![card.shortLink, card.id].includes(f.target));
  if (otherIssue) return {reason: `the card footer now links ${otherIssue.target}`};
  if (otherCard) return {reason: `the issue footer now links card ${otherCard.target}`};
  if (cardSide.length > 1 || issueSide.length > 1) return {reason: 'several footer blocks'};
  const notLast = [cardSide.length === 1 && !cardSide[0].last && 'the card footer', issueSide.length === 1 && !issueSide[0].last && 'the issue footer'].filter(Boolean);
  const moved = notLast.length ? `${notLast.join(' and ')} ${notLast.length > 1 ? 'are' : 'is'} not the last block` : '';
  if (stale) return issueSide.length === 1 ? {kind: 'repairable', evidence: evidenceText.stale(staleFooter, issue.key) + (moved ? `; ${moved}` : '')} : {reason: 'the issue footer no longer links the card'};
  if (cardSide.length === 1 && issueSide.length === 1) {
    const foreign = foreignPrefix(card.name, issue.key, separator);
    const repairs = [moved, foreign && evidenceText.foreign(foreign.key, issue.key)].filter(Boolean);
    return repairs.length ? {kind: 'repairable', evidence: `both link each other, but ${repairs.join('; ')}`} : {kind: 'mutual', evidence: 'both link each other'};
  }
  if (!cardSide.length && issueSide.length === 1 && titleKey(card.name, separator) === issue.key) return {kind: 'repairable', evidence: `only the issue links: the card has no footer, its title carries ${issue.key}, and no other record claims either`};
  if (manual) {
    const evidence = manualEvidence(card, issue, separator, opts);
    return evidence.ok ? {kind: 'manual', evidence: `manual pair (adoption.manualPairs): ${evidence.evidence}`} : {reason: `manual pair without evidence: ${evidence.reason}`};
  }
  return {reason: 'the pairing evidence is gone'};
}

// ---------------------------------------------------------------------------------------------
// Manual pairs and the release budget
// ---------------------------------------------------------------------------------------------
export function manualEvidence(card: Pick<TrelloCard, 'id' | 'shortLink' | 'name' | 'desc'>, issue: Pick<JiraIssue, 'key'> & {fields: {description: Adf | null}}, separator: string, opts: FooterOptions = {}): {ok: true; evidence: string} | {ok: false; reason: string} {
  const prefixed = card.name.startsWith(issue.key + separator);
  const issueLinksCard = issueFooters(issue.fields.description, opts).some(f => f.target === card.shortLink || f.target === card.id);
  const cardLinksIssue = cardFooters(card.desc, opts).some(f => f.target === issue.key);
  if (cardLinksIssue) return {ok: true, evidence: 'the card footer links the issue'};
  if (prefixed && issueLinksCard) return {ok: true, evidence: 'the card title carries the issue key and the issue footer links the card'};
  return {ok: false, reason: prefixed ? 'the issue footer does not link the card' : 'the card title does not carry the issue key and the card footer does not link the issue'};
}

/** Pairs without engine writes are always released; the others while their writes fit the budget, in order. */
export function releasePlan(items: {expectedWrites: number; maxFieldWrites: number}[], budget = releaseBudget, fieldLimit = fieldWriteLimit): ('release' | 'defer' | 'refuse')[] {
  let used = 0;
  return items.map(item => {
    if (item.maxFieldWrites > fieldLimit || item.expectedWrites > budget) return 'refuse';
    if (!item.expectedWrites) return 'release';
    if (used + item.expectedWrites > budget) return 'defer';
    used += item.expectedWrites;
    return 'release';
  });
}

// ---------------------------------------------------------------------------------------------
// The runner. It accepts only what it can prove; everything else stays suspended or untouched and is listed.
// ---------------------------------------------------------------------------------------------
/**
 * adopt-apply's own footer writes: a new gate cycle before more than this many dispatched attempts, refused ones
 * included. One below the gate's soft limit on purpose: a cycle that reaches the limit counts as capped, and five
 * capped cycles in a row pause the flow, which stopped an adoption of more than 100 pairs after 200 footer writes.
 */
export const footerAttemptsPerCycle = writesPerCycle - 1;
export interface ApplyOptions {
  rule: AdoptRule; archived: ArchivedMode; dryRun: boolean; limit?: number; log?: (line: string) => void;
  /** Without a store (dry run) nothing is stored and no write is sent. */
  store?: Store; gate?: WriteGate; jira: JiraClient; trello: TrelloClient;
  /** The fresh full read of board and project, classified by the planner's own rules. */
  read: () => Promise<AdoptionInput>;
  clockOffsets?: () => {jira?: number; trello?: number};
}
export interface PairRef { card: string; issue: string; cardUrl: string; issueUrl: string }
export interface ApplyResult {
  adopted: PairRef[]; alreadyAdopted: PairRef[]; suspended: PairRef[]; deferred: (PairRef & {reason: string})[];
  skipped: (PairRef & {reason: string})[]; held: (PairRef & {reason: string})[];
  /** Every pair adopted (or, in a dry run, to be adopted) by a repair rule or as a manual pair, with its evidence. */
  repaired: (PairRef & {evidence: string})[];
  fields: Record<string, {equal: number; toJira: number; toTrello: number; notWritten: number}>;
  footers: {trello: number; jira: number; quietJira: number; attachmentLines: number};
  expectedEngineWrites: number; quietRefused: number; quiet: 'unknown' | 'on' | 'off'; attempts: number;
}
interface Candidate { cardId: string; issueId?: string; issueKey: string; manual: boolean }
const adoptedClasses = new Set(['mutual', 'repairable']);

export function candidatesOf(config: SyncConfig, plan: AdoptionPlan): Candidate[] {
  const issueIds = new Map(plan.records.issues.map(record => [record.ref, record.id]));
  const mutual = plan.records.cards.filter(record => adoptedClasses.has(record.class)).map(record => {
    const key = record.pairWith ?? record.links[0];
    return {cardId: record.id, issueKey: key, issueId: issueIds.get(key), manual: false};
  });
  const manual = (config.adoption?.manualPairs ?? []).filter(m => !mutual.some(c => c.cardId === m.cardId)).map(m => ({cardId: m.cardId, issueKey: m.issueKey, issueId: issueIds.get(m.issueKey), manual: true}));
  return [...mutual, ...manual];
}

export function readPlan(file: string): AdoptionPlan { return JSON.parse(readFileSync(file, 'utf8')) as AdoptionPlan; }

export async function applyAdoption(config: SyncConfig, plan: AdoptionPlan, options: ApplyOptions): Promise<ApplyResult> {
  const log = options.log ?? (() => {}), {store, gate, jira, trello} = options, flow = config.flow;
  let planSite = '';
  try { planSite = new URL(plan.project.url).origin; } catch { /* refused below */ }
  if (planSite !== config.jira.site || plan.board.id !== config.trello.boardId || plan.project.id !== config.jira.projectId) throw new GateRefusal('The plan was made for another Jira site, board or project');
  if (!options.dryRun && (!store || !gate)) throw new GateRefusal('adopt-apply writes only with a state file and a write gate');
  if (!options.dryRun && config.dryRun) throw new GateRefusal('The configuration is a dry run; use --dry-run');
  if (!options.dryRun && store) {
    const storedSite = store.cursor<string>(flow, 'jiraSite');
    if (storedSite && storedSite !== config.jira.site) throw new GateRefusal(`State file belongs to Jira site ${storedSite}, not ${config.jira.site}`);
    store.setCursor(flow, 'jiraSite', config.jira.site);
  }
  const result: ApplyResult = {adopted: [], alreadyAdopted: [], suspended: [], deferred: [], skipped: [], held: [], repaired: [], fields: {},
    footers: {trello: 0, jira: 0, quietJira: 0, attachmentLines: 0}, expectedEngineWrites: 0, quietRefused: 0, quiet: 'unknown', attempts: 0};
  const candidates = candidatesOf(config, plan);
  log(`reading the board and the project fresh for ${candidates.length} candidate pairs`);
  const input = await options.read();
  if (input.board.id !== config.trello.boardId || input.project.id !== config.jira.projectId) throw new GateRefusal('The fresh read is of another board or project');
  const fo = footerOptions(config), fresh = classify(input, fo);
  const freshPair = new Map(fresh.pairs.map(pair => [pair.card.id, pair]));
  const freshCard = new Map(input.cards.map(card => [card.id, card])), freshIssue = new Map(input.issues.map(issue => [issue.key, issue]));
  const needsDefinitions = !!config.customFields?.length || !!config.footerFields?.length;
  const defs: Definitions = {labels: await trello.labels(), board: needsDefinitions ? await trello.customFields() : [], jira: config.customFields?.length ? await jira.availableFields() : []};
  const ref = (c: Candidate): PairRef => {
    const card = freshCard.get(c.cardId);
    return {card: card?.shortLink ?? c.cardId, issue: c.issueKey, cardUrl: card ? `https://trello.com/c/${card.shortLink}` : '', issueUrl: `${config.jira.site}/browse/${c.issueKey}`};
  };
  const hold = (r: PairRef, cardId: string, reason: string) => { if (!options.dryRun) store!.hold('trello', cardId, 'adoption', reason); result.held.push({...r, reason}); };

  // 1. The fresh classification decides which candidates may go on; the plan only proposes.
  const work: {c: Candidate; issueId: string; pairId?: number; resume: boolean; staleFooter?: string}[] = [];
  let processed = 0;
  for (const c of candidates) {
    const r = ref(c), card = freshCard.get(c.cardId), issue = freshIssue.get(c.issueKey);
    if (!card || !issue) { result.skipped.push({...r, reason: 'gone from the board or project in the fresh read'}); continue; }
    if (issue.security) { result.skipped.push({...r, reason: 'security level: skipped by rule 8'}); continue; }
    const stored = store?.pairs(flow).find(pair => pair.card_id === card.id || pair.issue_id === issue.id);
    if (stored && (stored.card_id !== card.id || stored.issue_id !== issue.id)) { result.skipped.push({...r, reason: 'already paired with another record'}); continue; }
    const suspension = stored ? store!.suspension(stored.id) : undefined;
    const reopened = suspension === archivedSuspension && !card.closed;
    if (stored && suspension !== adoptionSuspension && !reopened) { result.alreadyAdopted.push(r); continue; }
    const intent = store?.intents(flow).find(i => i.status !== 'complete' && (i.origin_id === card.id || i.origin_id === issue.id));
    if (intent) { result.skipped.push({...r, reason: `unresolved create intent (${intent.status}) for this ${intent.origin_provider === 'trello' ? 'card' : 'issue'}: resolve it first`}); continue; }
    const pair = freshPair.get(card.id), record = fresh.cards.find(rec => rec.id === card.id)!;
    if (!c.manual && pair?.issue.id !== issue.id) {
      result.skipped.push({...r, reason: record.class === 'ambiguous' ? `now ambiguous: ${record.detail}` : `changed since the plan: ${record.class}, ${record.detail}`}); continue;
    }
    if (c.manual && (record.class === 'ambiguous' || fresh.issues.find(rec => rec.id === issue.id)?.class === 'ambiguous')) { result.skipped.push({...r, reason: 'manual pair whose records are now ambiguous'}); continue; }
    if (card.closed && !stored) {
      if (options.archived === 'skip') { result.skipped.push({...r, reason: 'archived card (--archived skip)'}); continue; }
      if (c.manual) {
        const evidence = pairEvidence(card, {id: issue.id, key: issue.key, fields: {description: (issue.fields.description as Adf | null) ?? null}}, config.titleSeparator, true, fo);
        if ('reason' in evidence) { result.skipped.push({...r, reason: `archived manual pair lacks evidence: ${evidence.reason}`}); continue; }
      }
      if (options.limit !== undefined && processed >= options.limit) { result.deferred.push({...r, reason: '--limit reached'}); continue; }
      processed++;
      if (!options.dryRun) store!.importPair(flow, card.id, issue.id, issue.key, `https://trello.com/c/${card.shortLink}`, archivedSuspension);
      result.suspended.push(r);
      if (pair?.kind === 'repairable') result.repaired.push({...r, evidence: pair.evidence!});
      continue;
    }
    if (card.closed) { result.alreadyAdopted.push(r); continue; }
    // Rule (c) is proven on the fresh full read only: the direct read accepts exactly that stale link, for that issue.
    work.push({c, issueId: issue.id, pairId: stored?.id, resume: !!stored, ...(pair?.issue.id === issue.id && pair.staleFooter ? {staleFooter: pair.staleFooter} : {})});
  }

  // 2. Direct reads by id of each remaining pair: these snapshots are the proof and the base of every write.
  const prepared: {c: Candidate; r: PairRef; card: TrelloCard; issue: JiraIssue; pairId?: number; resume: boolean; evidence: Exclude<Evidence, {reason: string}>; cardSide: {body: string; footer: string}; issueSide: {body: Adf; footer: string}; start: Start}[] = [];
  for (const w of work) {
    const r = ref(w.c);
    let card: TrelloCard, issue: JiraIssue;
    try { [card, issue] = await settleAll([trello.card(w.c.cardId), jira.issue(w.issueId)]); }
    catch (error) { if (!(error instanceof ProviderError)) throw error; result.skipped.push({...r, reason: 'a record could not be read directly'}); continue; }
    if (card.closed || card.idBoard !== config.trello.boardId || issue.fields.project.id !== config.jira.projectId || issue.fields.security !== null) { result.skipped.push({...r, reason: 'changed during the run (archived, moved or security level)'}); continue; }
    const evidence = pairEvidence(card, issue, config.titleSeparator, w.c.manual, fo, w.staleFooter);
    if ('reason' in evidence) { hold(r, card.id, `contradiction in the direct read: ${evidence.reason}`); continue; }
    const cardSide = separateCard(card.desc, fo), issueSide = separateIssue(issue.fields.description, fo);
    if (!cardSide.ok || !issueSide.ok) { hold(r, card.id, (!cardSide.ok ? cardSide.reason : '') || (!issueSide.ok ? issueSide.reason : '')); continue; }
    const newer = w.pairId !== undefined ? store!.cursor<'trello' | 'jira'>(flow, `adoptNewer:${w.pairId}`) : undefined;
    const start = startingValues(config, defs, card, issue, {trello: cardBody(cardSide.body, fo), jira: issueBody(issueSide.body, fo)}, options.rule, newer ?? newerSide(card, issue));
    if (start.refuse) { hold(r, card.id, start.refuse); continue; }
    prepared.push({c: w.c, r, card, issue, pairId: w.pairId, resume: w.resume, evidence, cardSide, issueSide, start});
  }

  // 3. Release budget; no new release with engine writes before the engine has run a cycle after the previous one.
  const releasedAt = store?.cursor<number>(flow, 'adoptReleasedAtCycle'), cycles = store?.cursor<number>(flow, 'completedCycles') ?? 0;
  const waiting = releasedAt !== undefined && cycles <= releasedAt;
  const decisions = releasePlan(prepared.map(p => p.start));
  let attemptsInCycle = Infinity;
  for (const [index, p] of prepared.entries()) {
    const {r} = p;
    if (decisions[index] === 'refuse') { hold(r, p.card.id, `the engine would write one field more than ${fieldWriteLimit} times or more than ${releaseBudget} writes`); continue; }
    if (decisions[index] === 'defer') { wait(p, `release budget of ${releaseBudget} engine writes used; run again after the engine's next cycle`); continue; }
    if (waiting && p.start.expectedWrites) { wait(p, 'waiting until the engine has completed a cycle after the previous release'); continue; }
    if (options.limit !== undefined && processed >= options.limit && !p.resume) { result.deferred.push({...r, reason: '--limit reached'}); continue; }
    let footers: ReturnType<typeof adoptedFooters>;
    // An expected refusal (for example an attachment URL the footer builder refuses) holds this candidate only.
    try { footers = adoptedFooters(config, defs.board, p.card, p.issue, p.cardSide.body, p.issueSide.body); }
    catch (error) { if (!(error instanceof FooterError)) throw error; hold(r, p.card.id, error.message); continue; }
    if (!p.resume) processed++;
    const writeCard = p.cardSide.footer !== 'engine', writeIssue = p.issueSide.footer !== 'engine';
    if (p.evidence.kind !== 'mutual') result.repaired.push({...r, evidence: p.evidence.evidence});
    const count = () => {
      for (const name of p.start.equal) (result.fields[name] ??= {equal: 0, toJira: 0, toTrello: 0, notWritten: 0}).equal++;
      for (const d of p.start.differences) {
        const row = result.fields[d.field] ??= {equal: 0, toJira: 0, toTrello: 0, notWritten: 0};
        if (d.note?.startsWith('key prefix restored')) continue;
        if (!d.writes || !d.target) row.notWritten++; else if (d.target === 'jira') row.toJira++; else row.toTrello++;
      }
      result.expectedEngineWrites += p.start.expectedWrites;
      result.footers.attachmentLines += footers.onCard.filter(row => !row.field).length + footers.onIssue.length;
    };
    if (options.dryRun) { result.footers.trello += Number(writeCard); result.footers.jira += Number(writeIssue); count(); result.adopted.push(r); continue; }

    // Import first, suspended: until both footers are verified, no engine handler sees the pair.
    let pairId = p.pairId;
    if (pairId === undefined) pairId = importWaiting(p);
    else if (store!.suspension(pairId) === archivedSuspension) {
      // A reopened archived card is completed like any open pair; the suspension reason is swapped, never lifted.
      if (!store!.replaceSuspension(pairId, archivedSuspension, adoptionSuspension)) { hold(r, p.card.id, 'the stored suspension changed during the run'); continue; }
    }
    const need = Number(writeCard) + Number(writeIssue) * (result.quiet === 'unknown' ? 2 : 1);
    if (attemptsInCycle + need > footerAttemptsPerCycle) { await gate!.beginCycle(); attemptsInCycle = 0; }
    const attempt = () => { attemptsInCycle++; result.attempts++; };
    let failure: string | undefined;
    try { failure = await writeFooters(pairId, p, footers, writeCard, writeIssue, attempt); }
    catch (error) {
      if (!(error instanceof GateRefusal || error instanceof ProviderError)) throw error;
      failure = `footer write stopped: ${error.message}`;
    }
    if (failure) { hold(r, p.card.id, failure); continue; }
    // Both footers are the engine's: store the starting values and release the pair to the engine.
    count();
    store!.releaseAdoption(flow, pairId, p.card.id, p.start.values, p.start.expectedWrites ? {adoptReleasedAtCycle: store!.cursor<number>(flow, 'completedCycles') ?? 0} : {});
    result.adopted.push(r);
  }
  return result;

  /** Imported in the adoption suspension: no engine handler sees the pair, and a later run resumes it. */
  function importWaiting(p: typeof prepared[number]): number {
    const offsets = options.clockOffsets?.() ?? {}, now = Date.now();
    return store!.importPair(flow, p.card.id, p.issue.id, p.issue.key, canonicalUrl(p.card.url), adoptionSuspension, {
      'commentPairTime:{pair}:jira': now + (offsets.jira ?? -2000), 'commentPairTime:{pair}:trello': now + (offsets.trello ?? -2000), 'adoptNewer:{pair}': p.start.newer
    }, now).id;
  }
  /**
   * A pair deferred by the release budget or the wait for the engine's cycle: listed, and outside a dry run stored as
   * waiting (adoption suspension, nothing written), so it counts as waiting and the next run resumes it. A pair beyond
   * --limit stays unstored: a stored pair is resumed regardless of the limit, which would widen the next limited run.
   */
  function wait(p: typeof prepared[number], reason: string): void {
    result.deferred.push({...p.r, reason});
    if (options.dryRun || p.pairId !== undefined || options.limit !== undefined && processed >= options.limit) return;
    processed++;
    importWaiting(p);
  }

  async function writeFooters(pair: number, p: typeof prepared[number], footers: ReturnType<typeof adoptedFooters>, writeCard: boolean, writeIssue: boolean, attempt: () => void): Promise<string | undefined> {
    const issueLink = issueLinkOf(config.jira.site, p.issue), cardLink = cardLinkOf(p.card, fo);
    // Each write is built from the validated snapshot; the gate refuses it when the record changed since (stale value).
    if (writeCard) {
      attempt();
      const sent = await trello.setDescription(p.card.id, footers.desc, {pair, oldValue: p.card.desc, expected: p.card.desc, adoption: true});
      if (!sent.sent) return 'card footer write not sent (rate limit); run again';
      result.footers.trello++;
    }
    if (writeIssue) {
      const write = (quiet: boolean) => { attempt(); return jira.setDescription(p.issue.id, footers.description, {pair, oldValue: p.issue.fields.description, expected: p.issue.fields.description, adoption: true, quiet}); };
      let sent;
      try { sent = await write(result.quiet !== 'off'); if (sent.sent && result.quiet === 'unknown') result.quiet = 'on'; }
      catch (error) {
        // Quiet support is decided once per run: a refused quiet edit (not applied) switches the run to normal edits.
        if (!(result.quiet === 'unknown' && error instanceof ProviderError && (error.status === 400 || error.status === 403))) throw error;
        result.quietRefused++; result.quiet = 'off';
        sent = await write(false);
      }
      if (!sent.sent) return 'issue footer write not sent (rate limit); run again';
      result.footers.jira++;
      if (result.quiet === 'on') result.footers.quietJira++;
    }
    // Before release: both records read again, both footers the engine's and naming each other, both bodies unchanged.
    const [card, issue] = await settleAll([trello.card(p.card.id), jira.issue(p.issue.id)]);
    if (!ownsCard(card.desc, issueLink, fo)) return 'verification: the card footer is not the engine footer naming this issue';
    if (!ownsIssue(issue.fields.description, cardLink, fo)) return 'verification: the issue footer is not the engine footer naming this card';
    const cardBodyNow = rawCardBody(card.desc, fo), issueBodyNow = rawIssueBody(issue.fields.description, fo);
    if ('reason' in cardBodyNow || cardBodyNow.body !== p.cardSide.body.replace(/\s+$/, '')) return 'verification: the card body differs from the body before the adoption';
    if ('reason' in issueBodyNow || stable(issueBodyNow.body.content) !== stable(p.issueSide.body.content)) return 'verification: the issue body differs from the body before the adoption';
    return undefined;
  }
}

export function formatApply(result: ApplyResult, options: {rule: AdoptRule; archived: ArchivedMode; dryRun: boolean}): string[] {
  const rule = options.rule === 'trelloLeads' ? 'Trello leads' : 'changed last wins';
  const lines = [`${options.dryRun ? 'Dry run (nothing stored, nothing written)' : 'Applied'}: rule ${rule}, archived pairs ${options.archived}.`,
    `Pairs: ${result.adopted.length} ${options.dryRun ? 'would be adopted' : 'adopted'}, ${result.alreadyAdopted.length} already adopted, ${result.suspended.length} ${options.dryRun ? 'would be stored' : 'stored'} suspended (archived card), ${result.deferred.length} deferred to the next run, ${result.skipped.length} skipped, ${result.held.length} held.`,
    `Footers ${options.dryRun ? 'to write' : 'written'}: ${result.footers.trello} on cards, ${result.footers.jira} on issues${options.dryRun ? '' : ` (${result.footers.quietJira} with notifyUsers=false, ${result.quietRefused} quiet edit refused, quiet mode ${result.quiet}, ${result.attempts} dispatched attempts)`}; existing attachments shown as link lines: ${result.footers.attachmentLines}.`,
    `Engine writes expected in its first cycle: ${result.expectedEngineWrites} (budget ${releaseBudget}).`,
    ...Object.entries(result.fields).map(([field, row]) => `  ${field}: ${row.equal} equal, ${row.toJira} to Jira, ${row.toTrello} to Trello, ${row.notWritten} not written (held or kept)`),
    `Pairs repaired by rule or confirmed manually: ${result.repaired.length}.`,
    ...result.repaired.map(s => `  repaired ${s.issue} / ${s.card}: ${s.evidence}`),
    ...result.skipped.map(s => `  skipped ${s.issue} / ${s.card}: ${s.reason}`),
    ...result.held.map(s => `  held ${s.issue} / ${s.card}: ${s.reason}`),
    ...result.deferred.map(s => `  deferred ${s.issue} / ${s.card}: ${s.reason}`)];
  return lines;
}

/** The CLI entry. --dry-run uses the read only clients of adopt-plan and opens no state file. */
export async function runAdoptApply(configFile: string, planFile: string, cli: {rule?: string; archived?: string; dryRun: boolean; limit?: number; log?: (line: string) => void}): Promise<{result: ApplyResult; requests: string; options: {rule: AdoptRule; archived: ArchivedMode; dryRun: boolean}}> {
  const plan = readPlan(planFile);
  if (cli.dryRun) {
    const adopt = loadAdoptConfig(configFile);
    const config = {...JSON.parse(readFileSync(configFile, 'utf8')), ...adopt} as SyncConfig;
    if (!config.trello.boardId) throw new GateRefusal('The configuration names no board id');
    const options = {...adoptionOptions(config, cli), dryRun: true};
    const clients = readOnlyClients(adopt, config.trello.boardId);
    const read = async () => (await readAdoptionInput(adopt, {log: cli.log})).input;
    const result = await applyAdoption(config, plan, {...options, limit: cli.limit, log: cli.log, jira: clients.jira, trello: clients.trello, read});
    const rows: string[] = [];
    for (const http of [clients.trelloHttp, clients.jiraHttp]) http.flushCounters(counters => rows.push(...counters.map(c => `${c.provider} ${c.requestsSent} (429: ${c.rateLimited})`)));
    return {result, requests: rows.join('; '), options};
  }
  const config = loadConfig(configFile);
  const options = {...adoptionOptions(config, cli), dryRun: false};
  const store = new Store(config.stateFile);
  try {
    store.acquireLock(); // The engine's own lock: never next to a running engine on this state file.
    const runtime = createRuntime(config, store, {log: cli.log});
    const {jira, trello} = requireClients(runtime);
    try {
      // The fresh full read uses read only transports of its own (GET only); the writes go through the runtime's gate.
      const read = async () => (await readAdoptionInput(config as unknown as AdoptConfig, {log: cli.log})).input;
      const result = await applyAdoption(config, plan, {...options, limit: cli.limit, log: cli.log, store, gate: runtime.gate, jira, trello, read, clockOffsets: () => ({jira: jira.clockOffsetMs, trello: trello.clockOffsetMs})});
      return {result, requests: 'see status', options};
    } finally { runtime.flushCounters(); }
  } finally { store.close(); }
}
