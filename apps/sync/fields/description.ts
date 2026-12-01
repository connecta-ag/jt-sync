import type { CycleContext } from '../engine.ts';
import { parseAdf as adfToCanonical, toAdf } from '../../../packages/content/adf.ts';
import { document, inline, readable, safeUrl, type Block as DomainBlock, type Inline, type Loss } from '../../../packages/content/canonical.ts';
import type { RawFieldValue } from '../../../packages/content/field-values.ts';
import { cleanMarkdown, emptyLinkTitle, markdownContent, restoreRules, ruleToken, sameContent, type Block } from '../markdown.ts';
import { adfAttachments, markdownAttachments, adfBody, appendAdf, appendMarkdown, footerOptions, markdownBody, FooterError, type Adf, type AdfNode, type FooterOptions } from '../footer.ts';
import { syncField, threeWay, type FieldDecision } from '../field-sync.ts';
import { ProviderError } from '../http.ts';
import { changedAt, cardLink, initialBaseline, issueLink, loadPair, perPair, remember } from '../pair-records.ts';
import type { Pair } from '../store.ts';

/** The human body in canonical form, and what writing over it would remove. */
export interface Body { blocks: Block[]; loss: Loss[] }
export const sameBlocks = sameContent;

// Loss classes, in one place. Formatting that carries no content is dropped silently and never
// holds a description. Everything else the converter reports (tables, media and files, panels,
// expand blocks, mentions, status lozenges, dates, emoji without a text form, embedded cards,
// task and decision lists, quotes, unsafe links, unknown nodes) is structure: a write over it is held.
export const formattingMarks = ['textColor', 'backgroundColor', 'underline', 'subsup', 'strike', 'alignment', 'indentation', 'breakout', 'border'];
const formattingAttributes = ['localId', 'text', 'title', 'id', 'collection', 'occurrenceKey', 'layout', 'width'];
const formattingReasons = [/^Heading line breaks/, /^Code block inline formatting omitted/, /^Unsupported code language omitted/];
export function structureLoss(loss: Loss): boolean {
  if (formattingReasons.some(reason => reason.test(loss.reason))) return false;
  if (/mark omitted$/.test(loss.reason)) return !formattingMarks.includes(loss.node);
  if (loss.reason !== 'Unsupported property would be omitted') return true;
  const key = loss.location.match(/\.([A-Za-z_]+)$/)?.[1] ?? '', raw = loss.raw as RawFieldValue;
  if (/\.marks\[\d+\]\.attrs\.title$/.test(loss.location)) return true; // Authored link text, not visual formatting.
  if (/\.marks\[\d+\]\./.test(loss.location) || formattingAttributes.includes(key)) return false; // Inside a mark, or an identifier.
  if (key === 'marks') return !(Array.isArray(raw) && raw.every(mark => mark && typeof mark === 'object' && !Array.isArray(mark) && formattingMarks.includes(String(mark.type))));
  if (key === 'attrs') return !(raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).every(name => formattingAttributes.includes(name)));
  return true;
}

export function cardBody(desc: string, opts: FooterOptions = {}): Body {
  const conversion = markdownContent(markdownBody(desc, opts));
  const blocks = conversion.blocks, written = cleanMarkdown(blocks);
  // Text the parser keeps literally (a pipe, a quote marker) is no loss when the writer reproduces it.
  return {blocks, loss: conversion.loss.filter(loss => typeof loss.raw !== 'string' || !written.includes(loss.raw.trim()))};
}

// An emoji with a text form is that text. A table becomes one line per row with cells separated by " | ".
const emojiText = (node: AdfNode): AdfNode => node.type === 'emoji' && typeof (node.attrs as {text?: unknown})?.text === 'string'
  ? {type: 'text', text: (node.attrs as {text: string}).text} : node.content ? {...node, content: node.content.map(emojiText)} : node;
export function tableText(node: AdfNode): AdfNode {
  if (node.type !== 'table') return node;
  const rows = (node.content ?? []).map(row => (row.content ?? []).map(cell => readable(cell as RawFieldValue).replace(/\s*\n+\s*/g, ' ').trim()).join(' | '));
  return {type: 'paragraph', content: rows.flatMap((text, index) => [...(index ? [{type: 'hardBreak'}] : []), ...(text ? [{type: 'text', text}] : [])])};
}
/** Smart links carry a URL, not additional structure. */
export function smartLinks(node: AdfNode): AdfNode {
  const url = (node.attrs as {url?: unknown})?.url;
  if (['inlineCard', 'blockCard', 'embedCard'].includes(node.type) && typeof url === 'string' && safeUrl(url)) {
    const text: AdfNode = {type: 'text', text: url, marks: [{type: 'link', attrs: {href: url}}]};
    return node.type === 'inlineCard' ? text : {type: 'paragraph', content: [text]};
  }
  return node.content ? {...node, content: node.content.map(smartLinks)} : node;
}
export function issueBody(description: Adf | null, opts: FooterOptions = {}): Body {
  const body = {...adfBody(description, opts)};
  body.content = body.content.map(emojiText).map(smartLinks);
  const token = ruleToken(JSON.stringify(body) + readable(body as unknown as RawFieldValue));
  const prepare = (node: AdfNode, rules = true): AdfNode => {
    if (rules && node.type === 'rule' && Object.keys(node).every(key => ['type', 'attrs'].includes(key))
      && (!node.attrs || typeof node.attrs === 'object' && Object.keys(node.attrs).every(key => key === 'localId'))) return {type: 'paragraph', content: [{type: 'text', text: token}]};
    return {...node, ...(node.marks ? {marks: node.marks.map(mark => {
      if (mark.type !== 'link' || !emptyLinkTitle(mark.attrs?.title)) return mark;
      const {title: _title, ...attrs} = mark.attrs!; return {...mark, attrs};
    })} : {}), ...(node.content ? {content: node.content.map(child => prepare(child, rules && ['bulletList', 'orderedList', 'listItem'].includes(node.type)))} : {})};
  };
  body.content = body.content.map(node => prepare(node));
  // Loss is measured before the table projection; the document uses the readable table text.
  const loss = adfToCanonical(body as unknown as RawFieldValue).loss.filter(structureLoss);
  const readableBody = {...body, content: body.content.map(tableText)};
  return {blocks: restoreRules(adfToCanonical(readableBody as unknown as RawFieldValue).document.blocks, token), loss};
}

// A bare URL in card text becomes a Jira link whose text is the URL; trailing punctuation stays text.
function linkBareUrls(blocks: Block[]): Block[] {
  const split = (span: Inline): Inline[] => span.href || span.marks.includes('code') ? [span]
    : span.text.split(/(https?:\/\/[^\s<>]+)/).flatMap((text, index) => {
      if (!(index % 2)) return [{...span, text}];
      let url = text.replace(/[.,;:!?\]'"\u201d\u2019]+$/, '');
      while (url.endsWith(')') && [...url].filter(c => c === ')').length > [...url].filter(c => c === '(').length) url = url.slice(0, -1);
      const href = safeUrl(url);
      return href ? [{...span, text: url, href}, ...(url.length < text.length ? [{...span, text: text.slice(url.length)}] : [])] : [{...span, text}];
    });
  return blocks.map((block): Block => block.type === 'code' || block.type === 'rule' ? block : block.type === 'list' ? {...block, items: block.items.map(linkBareUrls)} : {...block, content: inline(block.content.flatMap(split))});
}
// Inline content uses only text nodes, so plain text can never become a Jira mention.
export function bodyAdf(blocks: Block[]): Adf {
  const nodes = (items: Block[]): AdfNode[] => items.flatMap(item => item.type === 'rule' ? [{type: 'rule'}]
    : item.type === 'list' ? [{type: item.ordered ? 'orderedList' : 'bulletList', ...(item.ordered ? {attrs: {order: item.start}} : {}), content: item.items.map(children => ({type: 'listItem', content: children.length ? nodes(children) : [{type: 'paragraph', content: []}]}))}]
    : (toAdf(document([item as DomainBlock])) as unknown as Adf).content);
  return {type: 'doc', version: 1, content: nodes(linkBareUrls(blocks))};
}
export const bodyMarkdown = (blocks: Block[]): string => cleanMarkdown(blocks);

/** Writing over a side whose converter reported a loss would destroy its richer content. */
export function descriptionHold(decision: FieldDecision<Block[]>, trello: Body, jira: Body): string | undefined {
  if (decision.kind !== 'write') return;
  const loss = decision.target === 'jira' ? jira.loss : trello.loss;
  if (loss.length) return `Held: writing would replace ${decision.target === 'jira' ? 'Jira' : 'Trello'} content the converter cannot carry (${loss[0].node}: ${loss[0].reason})`;
}

async function syncPair(c: CycleContext, pair: Pair): Promise<void> {
  const jira = c.runtime.jira!, trello = c.runtime.trello!;
  const loaded = await loadPair(c, pair);
  if (!loaded) return;
  let {card, issue} = loaded;
  c.store.clearHold('trello', card.id, 'description');
  c.store.clearHold('jira', issue.id, 'description');
  let t: Body, j: Body;
  const fo = footerOptions(c.config);
  try { t = cardBody(card.desc, fo); j = issueBody(issue.fields.description, fo); }
  catch { c.store.hold('jira', issue.id, 'description', 'Description footer is damaged or the content cannot be read'); return; }
  const stored = c.store.baseline(pair.id, 'description');
  if (stored?.heldReason) return;
  const base = stored ? {value: stored.value as Block[], jiraValue: stored.jiraValue as Block[]} : initialBaseline(c, pair, t.blocks, j.blocks, sameBlocks);
  if (!base) {c.store.hold('jira', issue.id, 'description', 'No description baseline and no known origin; reactivate the pair'); return;}
  const trelloSide = {value: t.blocks, updatedAt: changedAt(c, card)}, jiraSide = {value: j.blocks, updatedAt: changedAt(c, issue)};
  const decision = threeWay(base.value, trelloSide, jiraSide, sameBlocks, base.jiraValue);
  const reason = descriptionHold(decision, t, j);
  if (reason && decision.kind === 'write') {c.store.hold(decision.target, decision.target === 'jira' ? issue.id : card.id, 'description', reason); return;}
  let sent = false;
  try {
    const result = await syncField({
      baseline: base.value, jiraBaseline: base.jiraValue, trello: trelloSide, jira: jiraSide, equal: sameBlocks,
      async write(target, value) {
        const response = target === 'jira'
          ? await jira.setDescription(issue.id, appendAdf(bodyAdf(value), cardLink(card, fo), adfAttachments(issue.fields.description, fo), fo), {pair: pair.id, oldValue: issue.fields.description, expected: issue.fields.description})
          : await trello.setDescription(card.id, appendMarkdown(bodyMarkdown(value), issueLink(c, issue), markdownAttachments(card.desc, fo), fo), {pair: pair.id, oldValue: card.desc, expected: card.desc});
        return sent = response.sent;
      },
      async readBack(target) {
        if (target === 'jira') {issue = remember(c, await jira.issue(issue.id)); return issueBody(issue.fields.description, fo).blocks;}
        card = remember(c, await trello.card(card.id)); return cardBody(card.desc, fo).blocks;
      },
      store: value => c.store.setBaseline(pair.id, 'description', value)
    });
    // A provider transformation must not start a ping-pong between the two texts.
    if (sent && !result.settled) c.store.holdBaseline(pair.id, 'description', base.value, 'Read-back differs from the written description; reactivate the pair after checking both sides');
  } catch (error) {
    if (error instanceof ProviderError && error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 429) {
      c.store.holdBaseline(pair.id, 'description', base.value, `Provider rejected the converted description (HTTP ${error.status}); reactivate the pair after checking both sides`);
      return;
    }
    if (error instanceof FooterError) {c.store.hold('jira', issue.id, 'description', error.message); return;}
    throw error;
  }
}

export const descriptionHandler = perPair('description', syncPair);
