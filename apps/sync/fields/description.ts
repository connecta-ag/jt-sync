import type { CycleContext } from '../engine.ts';
import { parseAdf as adfToCanonical, toAdf } from '../../../packages/content/adf.ts';
import { document, inline, readable, safeUrl, type Block as DomainBlock, type Inline, type Loss } from '../../../packages/content/canonical.ts';
import { canonicalJson, type RawFieldValue } from '../../../packages/content/field-values.ts';
import { cleanMarkdown, emptyLinkTitle, markdownContent, restoreRules, ruleToken, sameContent, type Block } from '../markdown.ts';
import { adfAttachments, markdownAttachments, adfBody, appendAdf, appendMarkdown, footerOptions, markdownBody, FooterError, type Adf, type AdfNode, type FooterOptions } from '../footer.ts';
import { syncField, threeWay, type FieldDecision } from '../field-sync.ts';
import { ProviderError } from '../http.ts';
import { trelloImage } from '../adopt-footer.ts';
import { changedAt, cardLink, initialBaseline, issueLink, loadPair, perPair, remember } from '../pair-records.ts';
import type { Pair } from '../store.ts';

/**
 * The human body in canonical form, and what writing over it would remove. `media` lists the
 * indices of blocks that are a whole image (a card attachment image line, a Jira image block);
 * `mediaLoss` counts the entries of `loss` that belong to those Jira image blocks. `images` holds
 * the raw source of each `media` entry, in order: the Markdown line on a card, the top-level
 * `mediaSingle` node in Jira. A card image whose line cannot be found leaves `images` shorter.
 */
export interface Body { blocks: Block[]; loss: Loss[]; media: number[]; mediaLoss: number; images: (string | AdfNode)[] }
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

// A card paragraph that is only an inline image of a card attachment: `![name](attachment download address)`.
const cardImage = (block: Block): boolean => {
  if (block.type !== 'paragraph' || block.content.length !== 2) return false;
  const [bang, link] = block.content;
  return bang.text === '!' && !bang.marks.length && !bang.href && !link.marks.length && !!link.text.trim() && !!link.href && trelloImage.test(link.href);
};
export function cardBody(desc: string, opts: FooterOptions = {}): Body {
  const conversion = markdownContent(markdownBody(desc, opts));
  const blocks = conversion.blocks, written = cleanMarkdown(blocks);
  const media = blocks.flatMap((block, index) => cardImage(block) ? [index] : []);
  // Text the parser keeps literally (a pipe, a quote marker) is no loss when the writer reproduces it.
  return {blocks, loss: conversion.loss.filter(loss => typeof loss.raw !== 'string' || !written.includes(loss.raw.trim())), media, mediaLoss: 0, images: imageLines(markdownBody(desc, opts), blocks, media)};
}
// The raw line of each card image block: every line that alone reads as one card image block, in
// order. Any other count (an image line inside a code fence, say) leaves no lines, so no splice.
function imageLines(body: string, blocks: Block[], media: number[]): string[] {
  if (!media.length) return [];
  const lines = body.replace(/\r\n?/g, '\n').split('\n').filter(line => /^ {0,3}!\[/.test(line) && (parsed => parsed.length === 1 && cardImage(parsed[0]))(markdownContent(line).blocks));
  return lines.length === media.length && lines.every((line, k) => sameBlocks(markdownContent(line).blocks, [blocks[media[k]]])) ? lines : [];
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
  const body = {...adfBody(description, opts)}, raw = body.content;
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
  const blocks = restoreRules(adfToCanonical(readableBody as unknown as RawFieldValue).document.blocks, token);
  // A top-level image block (one media node, no caption, no marks) is rendered as "[media omitted]".
  // Empty nodes emit no block, so its block index is the number of blocks its preceding nodes emit.
  const media: number[] = [], images: AdfNode[] = [];
  let mediaLoss = 0;
  readableBody.content.forEach((node, index) => {
    if (!jiraImage(node)) return;
    const at = adfToCanonical({...readableBody, content: readableBody.content.slice(0, index)} as unknown as RawFieldValue).document.blocks.length;
    if (!omittedMedia(blocks[at])) return;
    media.push(at); images.push(raw[index]);
    const path = `$.content[${index}]`;
    mediaLoss += loss.filter(item => item.location === path || item.location.startsWith(path + '.') || item.location.startsWith(path + '[')).length;
  });
  return {blocks, loss, media, mediaLoss, images};
}
const jiraImage = (node: AdfNode): boolean => node.type === 'mediaSingle' && node.marks === undefined && node.content?.length === 1
  && node.content[0].type === 'media' && node.content[0].marks === undefined && node.content[0].content === undefined;
const omittedMedia = (block: Block | undefined): boolean => block?.type === 'paragraph' && block.content.length === 1
  && block.content[0].text === '[media omitted]' && !block.content[0].marks.length && !block.content[0].href;

/**
 * A card image line and a Jira image block at the same position show the same content: every other
 * block is equal, and the only content either converter cannot carry is those Jira image blocks.
 */
export function mediaEquivalent(trello: Body, jira: Body): boolean {
  if (trello.blocks.length !== jira.blocks.length || !trello.media.length || canonicalJson(trello.media) !== canonicalJson(jira.media)) return false;
  if (trello.loss.length || jira.loss.length !== jira.mediaLoss) return false;
  return trello.blocks.every((block, index) => trello.media.includes(index) || sameBlocks([block], [jira.blocks[index]]));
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

/**
 * A write that keeps the target side's own whole-block images in place. The value must be the
 * source side's body, both sides must carry the same number of image blocks (with their raw
 * source known), and the only content the target cannot carry must be those images: for Jira,
 * every structure loss belongs to its counted `mediaSingle` nodes; for Trello, the card has no
 * loss. The k-th image of the value takes the place of the k-th image of the target, so text may
 * move around the images. Images reordered among themselves cannot be told apart from blocks
 * (a Jira image block carries no address): they keep the target's order, k-th to k-th.
 */
export function imageSplice(decision: FieldDecision<Block[]>, trello: Body, jira: Body): boolean {
  if (decision.kind !== 'write') return false;
  const source = decision.target === 'jira' ? trello : jira;
  if (!trello.media.length || trello.media.length !== jira.media.length || canonicalJson(decision.value) !== canonicalJson(source.blocks)) return false;
  if (trello.images.length !== trello.media.length || jira.images.length !== jira.media.length) return false;
  if (decision.target === 'jira' ? jira.loss.length !== jira.mediaLoss : trello.loss.length) return false;
  // The engine writes exactly this body; one that does not read back as expected is held as before.
  try { if (decision.target === 'jira') splicedAdf(decision.value, trello, jira); else splicedMarkdown(decision.value, trello, jira); return true; }
  catch { return false; }
}
/** The target's blocks after a spliced write: the value with the target's own image blocks at the image positions. */
export function splicedBlocks(value: Block[], source: Body, target: Body): Block[] {
  return value.map((block, index) => source.media.includes(index) ? target.blocks[target.media[source.media.indexOf(index)]] : block);
}
const marker = (raw: string): Block => {
  let text = 'JTSYNCIMAGE'; while (raw.includes(text)) text += 'X';
  return {type: 'paragraph', content: [{text, marks: []}]};
};
const markerText = (block: Block) => (block as {content: Inline[]}).content[0].text;
/** Card to Jira: the ADF of the value with the issue's own raw image nodes in place of the card image blocks. */
export function splicedAdf(value: Block[], trello: Body, jira: Body): Adf {
  const token = marker(JSON.stringify(value)), text = markerText(token);
  const adf = bodyAdf(value.map((block, index) => trello.media.includes(index) ? token : block));
  let k = 0;
  adf.content = adf.content.map(node => node.type === 'paragraph' && node.content?.length === 1 && node.content[0].type === 'text' && node.content[0].text === text && !node.content[0].marks && !node.marks
    ? structuredClone(jira.images[k++] as AdfNode) : node);
  if (k !== jira.images.length || !sameBlocks(issueBody(adf).blocks, splicedBlocks(value, trello, jira))) throw new Error('The issue images cannot be kept in place');
  return adf;
}
/** Jira to card: the Markdown of the value with the card's own raw image lines in place of the Jira image blocks. */
export function splicedMarkdown(value: Block[], trello: Body, jira: Body): string {
  const token = marker(JSON.stringify(value) + trello.images.join('\n')), text = markerText(token);
  let k = 0;
  const markdown = bodyMarkdown(value.map((block, index) => jira.media.includes(index) ? token : block)).split('\n').map(line => line === text ? trello.images[k++] as string : line).join('\n');
  if (k !== trello.images.length || !sameBlocks(markdownContent(markdown).blocks, splicedBlocks(value, jira, trello))) throw new Error('The card images cannot be kept in place');
  return markdown;
}

/** Writing over a side whose converter reported a loss would destroy its richer content. */
export function descriptionHold(decision: FieldDecision<Block[]>, trello: Body, jira: Body): string | undefined {
  if (decision.kind !== 'write' || imageSplice(decision, trello, jira)) return;
  const loss = decision.target === 'jira' ? jira.loss : trello.loss;
  if (loss.length) return `Held: writing would replace ${decision.target === 'jira' ? 'Jira' : 'Trello'} content the converter cannot carry (${loss[0].node}: ${loss[0].reason})`;
  // The card's image line is reproduced by the writer (no loss), but a Jira value cannot carry it.
  if (decision.target === 'trello' && trello.media.some(index => !decision.value.some(block => sameBlocks([block], [trello.blocks[index]]))))
    return 'Held: writing would replace a card image the Jira description cannot carry';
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
  // Equivalent bodies need no write: keep one baseline per side, stored only when it changes.
  if (!sameBlocks(t.blocks, j.blocks) && mediaEquivalent(t, j)) {
    if (!stored || canonicalJson(stored.value as Block[]) !== canonicalJson(t.blocks) || canonicalJson(stored.jiraValue as Block[]) !== canonicalJson(j.blocks))
      c.store.setBaseline(pair.id, 'description', t.blocks, null, j.blocks);
    return;
  }
  const base = stored ? {value: stored.value as Block[], jiraValue: stored.jiraValue as Block[]} : initialBaseline(c, pair, t.blocks, j.blocks, sameBlocks);
  if (!base) {c.store.hold('jira', issue.id, 'description', 'No description baseline and no known origin; reactivate the pair'); return;}
  const trelloSide = {value: t.blocks, updatedAt: changedAt(c, card)}, jiraSide = {value: j.blocks, updatedAt: changedAt(c, issue)};
  const decision = threeWay(base.value, trelloSide, jiraSide, sameBlocks, base.jiraValue);
  const reason = descriptionHold(decision, t, j);
  if (reason && decision.kind === 'write') {c.store.hold(decision.target, decision.target === 'jira' ? issue.id : card.id, 'description', reason); return;}
  // A write over a side with whole-block images keeps that side's own images in place. The read-back
  // must show the value with those images, and each side keeps its own baseline afterwards.
  const splice = decision.kind === 'write' && imageSplice(decision, t, j) ? {target: decision.target, value: decision.value,
    expected: decision.target === 'jira' ? splicedBlocks(decision.value, t, j) : splicedBlocks(decision.value, j, t)} : undefined;
  let sent = false, spliced: Block[] | undefined;
  try {
    const result = await syncField({
      baseline: base.value, jiraBaseline: base.jiraValue, trello: trelloSide, jira: jiraSide, equal: sameBlocks,
      async write(target, value) {
        const keep = splice?.target === target && canonicalJson(splice.value) === canonicalJson(value);
        const response = target === 'jira'
          ? await jira.setDescription(issue.id, appendAdf(keep ? splicedAdf(value, t, j) : bodyAdf(value), cardLink(card, fo), adfAttachments(issue.fields.description, fo), fo), {pair: pair.id, oldValue: issue.fields.description, expected: issue.fields.description})
          : await trello.setDescription(card.id, appendMarkdown(keep ? splicedMarkdown(value, t, j) : bodyMarkdown(value), issueLink(c, issue), markdownAttachments(card.desc, fo), fo), {pair: pair.id, oldValue: card.desc, expected: card.desc});
        return sent = response.sent;
      },
      async readBack(target) {
        let observed: Block[];
        if (target === 'jira') {issue = remember(c, await jira.issue(issue.id)); observed = issueBody(issue.fields.description, fo).blocks;}
        else {card = remember(c, await trello.card(card.id)); observed = cardBody(card.desc, fo).blocks;}
        // After a spliced write the target legitimately differs from the value at the image positions only.
        if (splice?.target === target && sameBlocks(observed, splice.expected)) {spliced = observed; return splice.value;}
        return observed;
      },
      store: value => spliced && splice
        ? c.store.setBaseline(pair.id, 'description', splice.target === 'jira' ? splice.value : spliced, null, splice.target === 'jira' ? spliced : splice.value)
        : c.store.setBaseline(pair.id, 'description', value)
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
