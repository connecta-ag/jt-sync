import type { CycleContext, FieldHandler } from './engine.ts';
import type { JiraComment } from './clients/jira.ts';
import type { TrelloComment } from './clients/trello.ts';
import { bodyAdf, bodyMarkdown, smartLinks, tableText } from './fields/description.ts';
import { parseMarkdown } from '../../packages/content/markdown.ts';
import { parseAdf } from '../../packages/content/adf.ts';
import type { Block } from '../../packages/content/canonical.ts';
import type { RawFieldValue } from '../../packages/content/field-values.ts';
import type { Adf, AdfNode } from './footer.ts';
import { decideCreate } from './create-once.ts';
import { commentSource, GateRefusal } from './gate.ts';
import { ProviderError } from './http.ts';
import { loadPair, remember, servingOrder } from './pair-records.ts';
import type { CommentIntent, CommentLink, Pair, Provider } from './store.ts';

export interface CommentCopy {adf: Adf; markdown: string; readable?: boolean; source?: string}
export const lateCopyWindowMs = 7 * 86_400_000, recoveryLimitMs = 600_000, commentOverlapMs = 120_000, clockToleranceMs = 2000;
export function attribution(name: string, origin: Provider): string { return `${name.replace(/[\r\n]+/g, ' ').trim() || 'Unknown author'} on ${origin === 'jira' ? 'Jira' : 'Trello'}:`; }
/** Provider-calibrated pair time when available; otherwise a small explicit tolerance. */
export function eligibleComment(pair: Pair, provider: Provider, id: string, created: string, links: CommentLink[], restricted = false, pairTime = pair.created_at - clockToleranceMs): boolean {
  return !restricted && Date.parse(created) > pairTime && !links.some(link => link.origin_provider === provider ? link.origin_id === id : link.destination_id === id);
}
function readableNodes(node: AdfNode): AdfNode[] {
  const attrs = node.attrs as Record<string, unknown> | undefined;
  if (node.type === 'mention') return [{type: 'text', text: '@' + String(attrs?.text ?? attrs?.displayName ?? 'Unknown user').replace(/^@/, '')}];
  if (['status', 'emoji'].includes(node.type)) {
    const value = attrs?.text ?? attrs?.shortName;
    return typeof value === 'string' && value.trim() ? [{type: 'text', text: value}] : [];
  }
  const content = node.content?.flatMap(readableNodes), projected = {...node, ...(content ? {content} : {})};
  if (node.type === 'table') return [tableText(projected)];
  if (node.type === 'text') {
    const titles = (node.marks ?? []).flatMap(mark => mark.type === 'link' && typeof mark.attrs?.title === 'string' ? [` (${mark.attrs.title})`] : []);
    return [projected, ...(titles.length ? [{type: 'text', text: titles.join('')}] : [])];
  }
  if (['doc', 'paragraph', 'heading', 'codeBlock', 'bulletList', 'orderedList', 'listItem', 'hardBreak', 'tableRow', 'tableCell', 'tableHeader'].includes(node.type)) return [projected];
  if (content?.length) return content;
  return typeof attrs?.text === 'string' && attrs.text.trim() ? [{type: 'text', text: attrs.text}] : [];
}
/** Escape @ outside code and URLs so Trello displays it without resolving a username. */
export function noMentions(markdown: string): string {
  let out = '';
  for (let i = 0; i < markdown.length;) {
    const code = markdown.slice(i).match(/^(`+)([\s\S]*?)\1(?!`)/);
    const url = markdown.slice(i).match(/^https?:\/\/[^\s<>]+/);
    const token = code?.[0] ?? url?.[0];
    if (token) {out += token; i += token.length; continue;}
    if (markdown[i] === '\\' && i + 1 < markdown.length) {out += markdown.slice(i, i + 2); i += 2; continue;}
    out += markdown[i] === '@' ? '\\@' : markdown[i];
    i++;
  }
  return out;
}
export function commentCopy(provider: Provider, name: string, body: string | Adf): CommentCopy {
  const blocks = (provider === 'trello' ? parseMarkdown(body as string) : parseAdf(readableNodes(smartLinks(body as Adf))[0] as unknown as RawFieldValue)).document.blocks as Block[];
  const readable = (items: Block[]): boolean => items.some(block => block.type === 'code' ? !!block.text.trim() : block.type === 'list' ? block.items.some(readable) : block.content.some(span => !!span.text.trim()));
  const adf = bodyAdf(blocks), line = attribution(name, provider);
  return {adf: {...adf, content: [{type: 'paragraph', content: [{type: 'text', text: line}]}, ...adf.content]},
    markdown: noMentions(bodyMarkdown([{type: 'paragraph', content: [{text: line, marks: []}]}, ...blocks])), readable: readable(blocks)};
}
/** A copy with the fingerprint of the source body it was built from; the gate sends it only while the source still matches. */
export function sourceCopy(provider: Provider, name: string, body: string | Adf): CommentCopy { return {...commentCopy(provider, name, body), source: commentSource(body)}; }
const accounts = new WeakMap<object, Promise<{jira: string; trello: string}>>();
function writers(c: CycleContext): Promise<{jira: string; trello: string}> {
  let value = accounts.get(c.runtime);
  if (!value) {
    value = Promise.all([c.runtime.jira!.account(), c.runtime.trello!.account()]).then(([jira, trello]) => ({jira: jira.accountId, trello: trello.id})).catch(error => {accounts.delete(c.runtime); throw error;});
    accounts.set(c.runtime, value);
  }
  return value;
}
export function matchesCopy(intent: CommentIntent, body: string | Adf, author: string, engine: string, created: string): boolean {
  const copy = JSON.parse(intent.payload) as CommentCopy;
  const stable = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  return author === engine && Date.parse(created) >= intent.created_at && stable(body) === stable(typeof body === 'string' ? copy.markdown : copy.adf);
}
export function availableCopy(links: CommentLink[], intent: CommentIntent, id: string): boolean {
  return !links.some(link => link.origin_provider === intent.origin_provider && link.destination_id === id && link.origin_id !== intent.origin_id);
}
const closed = (intent: CommentIntent) => ['rejected', 'not-copied'].includes(intent.status);
const linked = (c: CycleContext, pair: Pair, intent: CommentIntent) => c.store.commentLinks(pair.id).some(link => link.origin_provider === intent.origin_provider && link.origin_id === intent.origin_id);
const uncertain = (c: CycleContext, pair: Pair, origin: Provider) => c.store.commentIntents(pair.id).some(intent => intent.origin_provider === origin && ['submitted', 'unknown', 'complete'].includes(intent.status) && !linked(c, pair, intent));
interface PairCycle {jira?: Promise<JiraComment[]>; trello?: Promise<TrelloComment[]>; attempts: Set<string>; copies: number; failed?: boolean}
const cycles = new WeakMap<CycleContext, Map<number, PairCycle>>();
function state(c: CycleContext, pair: Pair): PairCycle {
  let pairs = cycles.get(c);
  if (!pairs) cycles.set(c, pairs = new Map());
  let value = pairs.get(pair.id);
  if (!value) pairs.set(pair.id, value = {attempts: new Set(), copies: 0});
  return value;
}
const jiraComments = (c: CycleContext, pair: Pair) => state(c, pair).jira ??= c.runtime.jira!.comments(pair.issue_id);
const trelloComments = (c: CycleContext, pair: Pair) => state(c, pair).trello ??= c.runtime.trello!.comments(pair.card_id);
function providerTime(c: CycleContext, local: number, provider: Provider): number { return local + (c.runtime[provider]?.clockOffsetMs ?? -clockToleranceMs); }
function pairTime(c: CycleContext, pair: Pair, provider: Provider): number {
  const key = `commentPairTime:${pair.id}:${provider}`;
  let time = c.store.cursor<number>(c.config.flow, key);
  if (time === undefined) {time = providerTime(c, pair.created_at, provider); c.store.setCursor(c.config.flow, key, time);}
  return time;
}
/** Match arrivals before reverse discovery, including a board action newer than this cycle's cached card history. */
async function adoptLateCopy(c: CycleContext, pair: Pair, provider: Provider, id: string, body: string | Adf, author: string, created: string): Promise<boolean> {
  const intents = c.store.lateCommentIntents(pair.id, Date.now() - lateCopyWindowMs).filter(intent => intent.origin_provider !== provider);
  if (!intents.length) return false;
  const owner = (await writers(c))[provider], links = c.store.commentLinks(pair.id);
  const intent = intents.find(intent => availableCopy(links, intent, id) && matchesCopy({...intent, created_at: providerTime(c, intent.created_at, provider)}, body, author, owner, created));
  if (!intent) return false;
  c.store.completeComment(intent, id);
  return true;
}
/**
 * Before the first send, a pending copy is rebuilt from a fresh read of its source, so an edit or redaction since
 * discovery is what gets copied. A deleted, restricted, moved or empty source closes the copy without sending.
 */
const isJiraRestricted = (comment: {visibility?: unknown; jsdPublic?: boolean}): boolean => !!comment.visibility || comment.jsdPublic === false;
async function checkedCopy(c: CycleContext, pair: Pair, intent: CommentIntent, cardId: string, issueId: string): Promise<CommentCopy | undefined> {
  let fresh: CommentCopy;
  try {
    if (intent.origin_provider === 'jira') {
      const source = await c.runtime.jira!.comment(issueId, intent.origin_id);
      if (isJiraRestricted(source)) {c.store.setCommentStatus(intent.id, 'not-copied', 'Source comment is restricted'); return;}
      fresh = sourceCopy('jira', source.author?.displayName ?? '', source.body);
    } else {
      const source = await c.runtime.trello!.commentAction(intent.origin_id);
      if (source.type !== 'commentCard' || source.data?.card?.id !== cardId || typeof source.data.text !== 'string') {c.store.setCommentStatus(intent.id, 'not-copied', 'Source is not a comment on the paired card'); return;}
      fresh = sourceCopy('trello', source.memberCreator?.fullName ?? '', source.data.text);
    }
  } catch (error) {
    if (error instanceof ProviderError && error.status === 404) {c.store.setCommentStatus(intent.id, 'not-copied', 'Source comment is gone'); return;}
    throw error; // Unreadable for another reason: nothing is sent, the pair's comments are held and retried.
  }
  if (fresh.readable === false) {c.store.setCommentStatus(intent.id, 'not-copied', 'No readable content'); return;}
  if (JSON.stringify(fresh) !== intent.payload && !c.store.rebuildPendingComment(intent.id, fresh)) return;
  return fresh;
}
async function copyIntent(c: CycleContext, pair: Pair, intent: CommentIntent): Promise<void> {
  const late = intent.status === 'not-copied' && intent.created_at >= Date.now() - lateCopyWindowMs;
  if (linked(c, pair, intent) || closed(intent) && !late) return;
  if (intent.status === 'held') {c.store.setCommentStatus(intent.id, 'rejected', 'Provider rejected the comment copy'); return;}
  const cycle = state(c, pair);
  if (cycle.attempts.has(intent.id)) return;
  cycle.attempts.add(intent.id);
  const copy = JSON.parse(intent.payload) as CommentCopy;
  if (copy.readable === false && !late) {c.store.setCommentStatus(intent.id, 'not-copied', 'No readable content'); return;}
  const loaded = await loadPair(c, pair);
  if (!loaded) return;
  const {card, issue} = loaded, jira = c.runtime.jira!, trello = c.runtime.trello!;
  const target: Provider = intent.origin_provider === 'trello' ? 'jira' : 'trello', owner = await writers(c);
  const timed = {...intent, created_at: providerTime(c, intent.created_at, target)}, links = c.store.commentLinks(pair.id);
  const found = target === 'jira'
    ? (await jiraComments(c, pair)).filter(comment => availableCopy(links, intent, comment.id) && !isJiraRestricted(comment) && matchesCopy(timed, comment.body, comment.author.accountId, owner.jira, comment.created)).map(comment => comment.id)
    : (await trelloComments(c, pair)).filter(comment => availableCopy(links, intent, comment.id) && matchesCopy(timed, comment.data.text, comment.memberCreator.id, owner.trello, comment.date)).map(comment => comment.id);
  if (late) {if (found.length) c.store.completeComment(intent, found[0]); return;} // Adopt only; a closed intent never sends again.
  const decision = decideCreate(intent.status, found.length);
  if (decision === 'adopt') {c.store.completeComment(intent, found[0]); return;}
  if (decision !== 'create') {
    const exists = intent.origin_provider === 'jira' ? (await jiraComments(c, pair)).some(comment => comment.id === intent.origin_id) : (await trelloComments(c, pair)).some(comment => comment.id === intent.origin_id);
    if (!exists || Date.now() - intent.created_at >= recoveryLimitMs) {
      c.store.setCommentStatus(intent.id, 'not-copied', !exists ? 'Source comment is gone' : 'No copy found after ten minutes of recovery'); return;
    }
    c.store.setCommentStatus(intent.id, 'unknown');
    c.store.hold('jira', issue.id, 'comments', decision === 'hold' ? 'Multiple matching comment copies; inspecting until recovery expires' : 'Comment outcome unknown; searching for the existing copy, no resend');
    return;
  }
  if (cycle.copies >= 10) return;
  const checked = await checkedCopy(c, pair, intent, card.id, issue.id);
  if (!checked) return;
  cycle.copies++;
  const beforeWrite = c.store.latestWriteId();
  try {
    const context = {pair: pair.id, commentIntent: intent.id, expected: target === 'jira' ? issue.fields.updated : card.dateLastActivity};
    if (target === 'jira') {
      const result = await jira.addComment(issue.id, checked.adf, context);
      if (result.sent) {c.store.completeComment(intent, result.value.id); (await jiraComments(c, pair)).push(result.value); remember(c, await jira.issue(issue.id));}
    } else {
      const result = await trello.addComment(card.id, checked.markdown, context);
      if (result.sent) {c.store.completeComment(intent, result.value.id); (await trelloComments(c, pair)).push(result.value); remember(c, await trello.card(card.id));}
    }
  } catch (error) {
    if (error instanceof ProviderError && error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 429
      && c.store.writesAfter(beforeWrite, pair.id).some(row => row.provider === target && row.field === 'comments' && row.outcome === 'rejected' && row.http_status === error.status)) {
      c.store.setCommentStatus(intent.id, error.status === 404 ? 'not-copied' : 'rejected', error.status === 404 ? 'Comment or record is no longer available' : `Provider rejected the comment copy (HTTP ${error.status})`);
    } else if (c.store.commentIntent(intent.id)?.status === 'submitted') {
      c.store.setCommentStatus(intent.id, 'unknown');
      c.store.hold('jira', issue.id, 'comments', 'Comment outcome unknown; searching for the existing copy, no resend');
    } else throw error; // No dispatched rejection: safely() retains the pending copy and reports a retry hold.
    if (!(error instanceof ProviderError || error instanceof GateRefusal)) throw error;
  }
}
async function safely(c: CycleContext, pair: Pair, run: () => Promise<void>): Promise<void> {
  try {await run();} catch {c.signal?.throwIfAborted(); state(c, pair).failed = true; c.store.hold('jira', pair.issue_id, 'comments', 'Comment processing failed for this pair; retrying next cycle');}
}
async function syncPair(c: CycleContext, pair: Pair): Promise<void> {
  const loaded = await loadPair(c, pair);
  if (!loaded) return;
  pairTime(c, pair, 'jira'); pairTime(c, pair, 'trello');
  for (const intent of c.store.commentIntents(pair.id)) await safely(c, pair, () => copyIntent(c, pair, intent));
  const name = `commentsUpdated:${pair.id}`, issue = c.issueMap.get(pair.issue_id)!;
  if (c.store.cursor<string>(c.config.flow, name) !== issue.fields.updated && !uncertain(c, pair, 'trello')) {
    for (const comment of await jiraComments(c, pair)) {
      const restricted = isJiraRestricted(comment);
      if (!restricted && await adoptLateCopy(c, pair, 'jira', comment.id, comment.body, comment.author.accountId, comment.created)) continue;
      if (eligibleComment(pair, 'jira', comment.id, comment.created, c.store.commentLinks(pair.id), restricted, pairTime(c, pair, 'jira'))) c.store.prepareComment(pair.id, 'jira', comment.id, sourceCopy('jira', comment.author.displayName, comment.body));
    }
    c.store.setCursor(c.config.flow, name, issue.fields.updated);
  }
  for (const intent of c.store.commentIntents(pair.id).filter(intent => intent.status === 'pending')) await safely(c, pair, () => copyIntent(c, pair, intent));
  if (!state(c, pair).failed && !uncertain(c, pair, 'jira') && !uncertain(c, pair, 'trello')) c.store.clearHold('jira', pair.issue_id, 'comments');
}
interface ActionCursor {since: string; before?: string; floor?: string; provider?: true}
export function actionSince(since: string): string {return new Date(Math.max(0, Date.parse(since) - commentOverlapMs)).toISOString();}
export const commentsHandler: FieldHandler = {
  field: 'comments',
  async run(c) {
    const pairs = servingOrder(c);
    const each = async (run: (pair: Pair) => Promise<void>, sending = true) => {for (const pair of pairs) {c.signal?.throwIfAborted(); if (sending && c.runtime.gate?.deferring) {c.runtime.gate.unserved(pair.id, 'comments'); return;} if (sending && c.store.pauseReason(c.config.flow)) return; await safely(c, pair, () => run(pair));}};
    await each(pair => syncPair(c, pair));
    const stored = c.store.cursor<ActionCursor>(c.config.flow, 'trelloComments');
    const initial = pairs.length ? Math.min(...pairs.map(pair => pairTime(c, pair, 'trello'))) : Math.max(0, ...c.cards.map(card => Date.parse(card.dateLastActivity)));
    const cursor = stored?.provider ? stored : {since: new Date(Math.max(0, initial)).toISOString()};
    const actions = await c.runtime.trello!.commentActions(actionSince(cursor.floor ?? cursor.since), cursor.before);
    const queued = c.store.cursor<TrelloComment[]>(c.config.flow, 'trelloCommentsDeferred') ?? [], deferred: TrelloComment[] = [];
    const incoming = [...new Map([...queued, ...actions].map(action => [action.id, action])).values()];
    await each(async pair => {
      if (!await loadPair(c, pair)) return;
      for (const action of incoming.filter(action => action.data.card.id === pair.card_id)) {
        if (await adoptLateCopy(c, pair, 'trello', action.id, action.data.text, action.memberCreator.id, action.date)) continue;
        if (uncertain(c, pair, 'jira')) {deferred.push(action); continue;}
        if (c.store.commentIntents(pair.id).some(intent => intent.origin_provider === 'trello' && intent.origin_id === action.id)) continue;
        if (eligibleComment(pair, 'trello', action.id, action.date, c.store.commentLinks(pair.id), false, pairTime(c, pair, 'trello'))) c.store.prepareComment(pair.id, 'trello', action.id, sourceCopy('trello', action.memberCreator.fullName, action.data.text));
      }
    }, false);
    c.store.setCursor(c.config.flow, 'trelloCommentsDeferred', deferred);
    const newest = [...(stored?.provider ? [stored.since] : []), ...actions.map(action => action.date)].sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    if (newest) c.store.setCursor(c.config.flow, 'trelloComments', actions.length === 1000 ? {since: newest, floor: cursor.floor ?? cursor.since, before: actions.at(-1)!.id, provider: true} : {since: newest, provider: true});
    await each(pair => syncPair(c, pair));
  }
};
