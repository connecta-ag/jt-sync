import type { CycleContext } from './engine.ts';
import type { JiraIssue } from './clients/jira.ts';
import type { CardCreation, TrelloCard } from './clients/trello.ts';
import { cardFooters, foreignCardFooters, issueFooters, stable } from './adopt-footer.ts';
import { adfAttachments, adfBody, appendAdf, appendMarkdown, canonicalUrl, FooterError, footerOptions, markdownAttachments, markdownBody, markerCount, parseAdf, parseMarkdown, plainFooter, type Adf, type AdfNode, type FooterOptions, type Link } from './footer.ts';
import { GateRefusal } from './gate.ts';
import { ProviderError } from './http.ts';
import { cardCreation } from './pair-records.ts';
import { hash, type CreateIntent, type Established, type Pair, type Provider } from './store.ts';
import { humanTitle, validTitle } from './title.ts';

/**
 * Copies, templates and clones. The engine removes or rewrites only what it can prove is its own: a new record whose
 * description ends in exactly the footer the engine writes for a stored pair loses that footer (and, on a card that
 * Trello reports as a copy of the pair's card, the key prefix), then it is paired like any new record. Anything else
 * is held untouched with the reason.
 */
export const linkedReason = 'carries a link to an existing record';
export const unknownReason = 'Engine footer names a record this state file does not pair; not treated as a copy';
export const mismatchReason = 'Engine footer link and ownership marker name different records; not treated as a copy';
export const multipleReason = 'Description holds more than one engine footer or marker; not treated as a copy';
export const shapeReason = 'Engine footer differs from the exact shape the engine writes; not treated as a copy';
export const unresolvedReason = 'The original pair has an unresolved create intent; not treated as a copy yet';
export const readbackReason = 'Copy: the record read back after removing the footer differs from the plan; nothing created';
export const attemptsReason = 'Copy: inherited engine content could not be removed after three attempts; remove the footer by hand';
export const maxCleanupAttempts = 3;
const unresolved = (intent: CreateIntent) => ['pending', 'submitted', 'unknown', 'held'].includes(intent.status);

export interface PairDetails {issue_key: string; card_url: string}
export interface CopyState {pairs: Pair[]; details: (pair: number) => PairDetails | undefined; issueUrl: (key: string) => string; intents: CreateIntent[]; established?: (pair: number) => Established; footer?: FooterOptions}
/** A pair established by a guess or by a person's link gives no authority to clean another record as its copy. */
export const mispairingReason = (pair: number, established: Established) => `Possible mispairing, check pair ${pair}: this record carries the origin marker of pair ${pair}, which was established by ${established === 'creator' ? 'the creator and time guess' : 'a manual link'}; nothing cleaned or created`;

/** More than one ownership marker, footer line or footer block anywhere in the description. */
export function multipleFooters(provider: Provider, record: {desc?: string; fields?: {description?: Adf | null}}, opts: FooterOptions = {}): boolean {
  const description = provider === 'trello' ? record.desc ?? '' : record.fields?.description ?? null;
  const raw = typeof description === 'string' ? description : JSON.stringify(description ?? null);
  const footers = provider === 'trello' ? cardFooters(raw, opts) : issueFooters(description as Adf | null, opts);
  const phrase = provider === 'trello' ? '┆Card is synchronized with this' : 'Issue is synchronized with a';
  return markerCount(raw, opts) > 1 || count(raw, phrase) > 1 || footers.length > 1;
}
export type CopyVerdict = {kind: 'copy'; pair: Pair; issueKey: string; description: string | Adf} | {kind: 'hold'; reason: string};

const count = (text: string, part: string) => text.split(part).length - 1;
// Jira may add a localId to nodes it stores; that attribute is not content. Everything else must be the engine's.
const withoutLocalIds = (node: AdfNode): AdfNode => {
  const {attrs, ...rest} = node as AdfNode & {attrs?: Record<string, unknown>};
  const kept = attrs && Object.fromEntries(Object.entries(attrs).filter(([key]) => key !== 'localId'));
  return {...rest, ...(kept && Object.keys(kept).length ? {attrs: kept} : {}), ...(node.content ? {content: node.content.map(withoutLocalIds)} : {})} as AdfNode;
};
const footerPart = (doc: Adf) => doc.content.slice(-2).map(withoutLocalIds);

/**
 * The proof of an inherited footer, from the description and the state file only. All of it must hold:
 * - the whole description holds exactly one engine footer line and one ownership marker (top level or nested);
 * - the trailing block is exactly what the engine writes for that link (divider, link line, field and attachment rows);
 * - the marker names a record of a stored pair of this flow, the candidate is another record, and the visible link is
 *   that record's stored URL;
 * - no create intent of that pair's records is unresolved.
 * The verdict carries the planned description: the body above the engine's block, unchanged.
 */
export function inheritedFooter(provider: Provider, recordId: string, description: string | Adf | null, state: CopyState): CopyVerdict {
  const hold = (reason: string): CopyVerdict => ({kind: 'hold', reason});
  const raw = typeof description === 'string' ? description : JSON.stringify(description ?? null), fo = state.footer ?? {};
  const footers = provider === 'trello' ? cardFooters(raw, fo) : issueFooters(description as Adf | null, fo);
  const phrase = provider === 'trello' ? '┆Card is synchronized with this' : 'Issue is synchronized with a';
  if (markerCount(raw, fo) > 1 || count(raw, phrase) > 1 || footers.length > 1) return hold(multipleReason);
  const links = provider === 'trello' ? parseMarkdown(raw, fo) : parseAdf(description as Adf | null, fo);
  if (links.length !== 1 || !links[0].owned || !links[0].id || links[0].provider === provider || markerCount(raw, fo) !== 1) return hold(linkedReason);
  const link = links[0];
  const pair = state.pairs.find(pair => link.provider === 'jira' ? pair.issue_id === link.id : pair.card_id === link.id);
  if (!pair) return hold(unknownReason);
  if ((provider === 'trello' ? pair.card_id : pair.issue_id) === recordId) return hold(mismatchReason);
  const stored = state.details(pair.id);
  if (!stored) return hold(unknownReason);
  try { if (link.url !== canonicalUrl(link.provider === 'jira' ? state.issueUrl(stored.issue_key) : stored.card_url, fo)) return hold(mismatchReason); }
  catch { return hold(mismatchReason); }
  if (state.intents.some(intent => unresolved(intent) && [pair.card_id, pair.issue_id].includes(intent.origin_id))) return hold(unresolvedReason);
  const established = state.established?.(pair.id) ?? 'created';
  if (established === 'creator' || established === 'manual') return hold(mispairingReason(pair.id, established));
  const own: Link = {provider: link.provider, id: link.id!, url: link.url};
  try {
    if (provider === 'trello') {
      // The block the engine writes (divider, link line, rows) must end the description exactly, after a blank line.
      // A footer the original got back from Trello's editor (titles on its links) is still that block.
      const plain = plainFooter(raw, fo);
      const block = appendMarkdown('', own, markdownAttachments(plain, fo), fo).replace(/\s+$/, ''), text = plain.replace(/\s+$/, '');
      const above = text.slice(0, text.length - block.length);
      if (!text.endsWith(block) || above && !/\n[ \t]*\n$/.test(above)) return hold(shapeReason);
      const body = above.replace(/\s+$/, '');
      if (body !== markdownBody(raw, fo).replace(/\s+$/, '')) return hold(shapeReason);
      return {kind: 'copy', pair, issueKey: stored.issue_key, description: body};
    }
    const doc = description as Adf, body = adfBody(doc, fo), expected = appendAdf(body, own, adfAttachments(doc, fo), fo);
    if (doc.content.at(-2)?.type !== 'rule' || stable(footerPart(expected)) !== stable(footerPart(doc)) || expected.content.length !== doc.content.length) return hold(shapeReason);
    return {kind: 'copy', pair, issueKey: stored.issue_key, description: body};
  } catch (error) {
    if (!(error instanceof FooterError)) throw error;
    return hold(shapeReason);
  }
}

/** The card title without the original's key prefix, only when Trello records the card as a copy of the pair's own card. */
export function copyTitle(name: string, issueKey: string, pair: Pair, creation: CardCreation | undefined, separator?: string): string | undefined {
  if (creation?.type !== 'copyCard' || creation.sourceId !== pair.card_id) return;
  const title = humanTitle(name, issueKey, separator);
  return title === name ? undefined : title;
}

/**
 * Any footer evidence: the ownership marker anywhere in the description, a link the engine's parser reads, or a footer
 * line only the adoption's tolerant reader reads (a Unito card footer whose link carries a title or that starts with a
 * space). Without the last, a copy of a card that still waits for its adoption would pass as an ordinary new card.
 */
export const evidence = (provider: Provider, record: TrelloCard | JiraIssue, opts: FooterOptions = {}) => {
  const raw = typeof descriptionOf(record) === 'string' ? descriptionOf(record) as string : JSON.stringify(descriptionOf(record) ?? null);
  if (markerCount(raw, opts) > 0) return true;
  return provider === 'trello' ? parseMarkdown(raw, opts).length > 0 || cardFooters(raw, opts).length > 0 || foreignCardFooters(raw, opts).length > 0
    : parseAdf(descriptionOf(record) as Adf | null, opts).length > 0 || issueFooters(descriptionOf(record) as Adf | null, opts).length > 0;
};
const isIssue = (record: TrelloCard | JiraIssue): record is JiraIssue => typeof (record as JiraIssue).key === 'string' && typeof record.fields === 'object';
const descriptionOf = (record: TrelloCard | JiraIssue) => isIssue(record) ? record.fields.description : record.desc;
const state = (c: CycleContext): CopyState => ({pairs: c.store.pairs(c.config.flow), details: pair => c.store.pairDetails(pair), issueUrl: key => c.runtime.jira!.url(key), intents: c.store.intents(c.config.flow), established: pair => c.store.pairEstablished(pair), footer: footerOptions(c.config)});
const heldKey = (provider: Provider, id: string) => `copyHeld:${provider}:${id}`;
const plannedKey = (provider: Provider, id: string) => `copyPlanned:${provider}:${id}`;
interface Planned {title?: string; description: string | Adf}
/** The record equals the planned values: description and, when planned, the card title. */
const matchesPlan = (record: TrelloCard | JiraIssue, plan: Planned) => isIssue(record)
  ? stable(record.fields.description) === stable(plan.description)
  : record.desc.replace(/\s+$/, '') === plan.description && (plan.title === undefined || record.name === plan.title);

export interface CopyPlan {provider: Provider; record: TrelloCard | JiraIssue; title?: string; description: string | Adf; writes: number; done?: boolean}

/** Decides without writing. Undefined means held (reason in the status) or nothing to do this cycle. */
export async function planCopy(c: CycleContext, provider: Provider, snapshot: TrelloCard | JiraIssue): Promise<CopyPlan | undefined> {
  const hold = (reason: string, field = 'create') => { c.store.hold(provider, snapshot.id, field, reason); return undefined; };
  const kept = c.store.cursor<string>(c.config.flow, heldKey(provider, snapshot.id));
  if (kept) return hold(kept);
  // A cleanup whose answer was lost: the record without engine evidence must equal what was planned.
  const pending = c.store.cursor<Planned | null>(c.config.flow, plannedKey(provider, snapshot.id));
  if (pending && !evidence(provider, snapshot, footerOptions(c.config))) {
    const now = provider === 'trello' ? await c.runtime.trello!.card(snapshot.id) : await c.runtime.jira!.issue(snapshot.id);
    if (evidence(provider, now, footerOptions(c.config))) return hold(linkedReason);
    if (!matchesPlan(now, pending)) { c.store.setCursor(c.config.flow, heldKey(provider, snapshot.id), readbackReason); return hold(readbackReason); }
    return {provider, record: now, ...pending, writes: 0, done: true};
  }
  const first = inheritedFooter(provider, snapshot.id, descriptionOf(snapshot), state(c));
  if (first.kind === 'hold') return hold(first.reason);
  const fresh = provider === 'trello' ? await c.runtime.trello!.card(snapshot.id) : await c.runtime.jira!.issue(snapshot.id);
  const decided = inheritedFooter(provider, fresh.id, descriptionOf(fresh), state(c));
  if (decided.kind === 'hold') return hold(decided.reason);
  let title: string | undefined;
  if (!isIssue(fresh)) {
    title = copyTitle(fresh.name, decided.issueKey, decided.pair, await cardCreation(c, fresh, true), c.config.titleSeparator);
    if (title !== undefined && !validTitle(title)) return hold('Title without the inherited key prefix is empty or invalid', 'title');
  }
  if ((c.store.cursor<number>(c.config.flow, `copyCleanup:${provider}:${fresh.id}`) ?? 0) >= maxCleanupAttempts) {
    c.store.setCursor(c.config.flow, heldKey(provider, fresh.id), attemptsReason);
    return hold(attemptsReason);
  }
  return {provider, record: fresh, ...(title !== undefined ? {title} : {}), description: decided.description, writes: (title !== undefined ? 1 : 0) + 1};
}

/** Writes the plan, reads back and compares with it. Returns the cleaned record, or undefined with the reason in the status. */
export async function applyCopy(c: CycleContext, plan: CopyPlan): Promise<TrelloCard | JiraIssue | undefined> {
  const {provider, record} = plan, flow = c.config.flow;
  const hold = (reason: string) => { c.store.hold(provider, record.id, 'create', reason); return undefined; };
  const done = () => {
    c.store.setCursor(flow, plannedKey(provider, record.id), null);
    // Later handlers of this cycle must not see the pre-cleanup snapshot of the record.
    (provider === 'trello' ? c.cardMap : c.issueMap).delete(record.id);
    c.store.clearHold(provider, record.id, 'create');
  };
  if (plan.done) { done(); return record; }
  if (c.store.pauseReason(flow)) return;
  const planned = `planned:copy:${provider}:${record.id}`, attempts = `copyCleanup:${provider}:${record.id}`;
  const planHash = hash({title: plan.title, description: plan.description});
  if (c.config.dryRun && c.store.cursor(flow, planned) === planHash) return;
  const tried = c.store.cursor<number>(flow, attempts) ?? 0;
  if (!c.config.dryRun) c.store.setCursor(flow, attempts, tried + 1);
  if (!c.config.dryRun) c.store.setCursor(flow, plannedKey(provider, record.id), {...(plan.title !== undefined ? {title: plan.title} : {}), description: plan.description} satisfies Planned);
  let wrote = false;
  const unsent = (result: {sent: boolean; reason?: string}) => {
    if (result.reason === 'dry-run') c.store.setCursor(flow, planned, planHash);
    // Deferred by the soft write limit or asked to retry later: nothing was sent, so no attempt is used.
    else if (!wrote) { c.store.setCursor(flow, attempts, tried); c.store.setCursor(flow, plannedKey(provider, record.id), null); }
  };
  try {
    if (!isIssue(record)) {
      if (plan.title !== undefined) {
        const result = await c.runtime.trello!.setName(record.id, plan.title, {oldValue: record.name, expected: record.name});
        if (!result.sent) { unsent(result); return; }
        wrote = true;
      }
      const result = await c.runtime.trello!.setDescription(record.id, plan.description as string, {oldValue: record.desc, expected: record.desc});
      if (!result.sent) { unsent(result); return; }
    } else {
      const result = await c.runtime.jira!.setDescription(record.id, plan.description as Adf, {oldValue: record.fields.description, expected: record.fields.description});
      if (!result.sent) { unsent(result); return; }
    }
  } catch (error) {
    if (!(error instanceof GateRefusal || error instanceof ProviderError)) throw error;
    return hold('Copy: removing the inherited engine content was refused or failed; tried again next cycle, at most three times');
  }
  const cleaned = provider === 'trello' ? await c.runtime.trello!.card(record.id) : await c.runtime.jira!.issue(record.id);
  if (!matchesPlan(cleaned, plan)) {
    // The record no longer carries the footer, so it must not later pass as an ordinary new record.
    c.store.setCursor(flow, heldKey(provider, record.id), readbackReason);
    return hold(readbackReason);
  }
  done();
  return cleaned;
}

/** Plan and apply in one step (no intake budget); for tools and tests. */
export async function releaseCopy(c: CycleContext, provider: Provider, snapshot: TrelloCard | JiraIssue): Promise<TrelloCard | JiraIssue | undefined> {
  const plan = await planCopy(c, provider, snapshot);
  return plan && applyCopy(c, plan);
}

/** A record with an earlier copy decision (held, or cleanup sent); it never passes as an ordinary new record unchecked. */
export const copyTouched = (c: CycleContext, provider: Provider, id: string) => !!c.store.cursor<string>(c.config.flow, heldKey(provider, id)) || !!c.store.cursor<Planned | null>(c.config.flow, plannedKey(provider, id));
