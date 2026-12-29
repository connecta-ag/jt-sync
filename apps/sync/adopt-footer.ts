import { adfBody, canonicalUrl, cardFooterText, inFence, jiraLabelPattern, markdownBody, ownedMarkers, parseAdf, parseMarkdown, type Adf, type AdfNode, type FooterOptions } from './footer.ts';
import { emptyLinkTitle, markdownContent } from './markdown.ts';

// Footer readers of the adoption, kept free of engine handler imports so that the write gate can use them.
// Unito writes the engine's footer wording without the ownership fragment. Some card footers carry a link
// title (an invisible character) or a leading space, which the engine's own parser does not read; these do.
export interface FooterInfo { target: string; url: string; owned: boolean; engineReadable: boolean; last: boolean; index: number; length: number }
const keyOf = (url: string) => url.match(/\/browse\/([A-Z][A-Z0-9_]*-\d+)$/)?.[1] ?? '';
const shortOf = (url: string) => url.match(/^https:\/\/trello\.com\/c\/([A-Za-z0-9]+)/)?.[1] ?? '';
// Up to three spaces of indentation, as Markdown allows for a paragraph; four spaces or a tab make indented code.
const cardFooterLine = new RegExp(String.raw`^ {0,3}┆Card is synchronized with this ${jiraLabelPattern}\((\S+?)(?:[ \t]+"[^"\n]*")?\)[ \t]*\r?$`, 'gm');

/** Lines the shared parser does not read as ordinary content (indented code, unsupported syntax) are never footer evidence. */
function lossLines(desc: string): Set<number> {
  const lines = new Set<number>();
  // The engine's Markdown adapter: titled links are ordinary content, indented code and unsupported syntax are loss.
  for (const loss of markdownContent(desc).loss) {
    // Every Markdown location ends in the source line the loss starts on, also inside a list item or multi-line paragraph.
    const line = Number(loss.location.match(/^line\S*:(\d+)$/)?.[1]);
    if (!line) continue;
    const span = typeof loss.raw === 'string' ? loss.raw.replace(/\r\n?/g, '\n').split('\n').length - 1 : 0;
    for (let n = line; n <= line + span; n++) lines.add(n);
  }
  return lines;
}
const lineOf = (text: string, offset: number) => text.slice(0, offset).split('\n').length;

export function cardFooters(desc: string, opts: FooterOptions = {}): FooterInfo[] {
  const readable = new Set(parseMarkdown(desc, opts).map(link => link.url));
  let loss: Set<number> | undefined;
  return [...desc.matchAll(cardFooterLine)].flatMap(match => {
    if (inFence(desc, match.index!)) return [];
    if ((loss ??= lossLines(desc)).has(lineOf(desc, match.index!))) return [];
    let url: string;
    try { url = canonicalUrl(match[1], opts); } catch { return []; }
    if (!keyOf(url)) return [];
    const hash = new URL(match[1]).hash, owned = ownedMarkers(opts).some(marker => hash.startsWith(`#${marker}:`));
    // An owned footer's extent (link line, field rows, attachment rows) is the engine's own parser's: it reads it only when it ends the description.
    const last = owned ? parseMarkdown(desc, opts).some(link => link.owned && link.url === url) : !desc.slice(match.index! + match[0].length).trim();
    return [{target: keyOf(url), url, owned, engineReadable: readable.has(url), last, index: match.index!, length: match[0].length}];
  });
}
export function issueFooters(description: Adf | null, opts: FooterOptions = {}): FooterInfo[] {
  const content = description?.content ?? [];
  return content.flatMap((node, index) => parseAdf({type: 'doc', version: 1, content: [node]}, opts).filter(link => link.provider === 'trello' && shortOf(link.url))
    .map(link => ({target: shortOf(link.url), url: link.url, owned: link.owned, engineReadable: true, last: index === content.length - 1, index, length: 1})));
}

// ---------------------------------------------------------------------------------------------
// Strict legacy footer shapes. Only content whose ownership is established may be removed:
// anything else in or around the footer leaves the record held, never edited.
// ---------------------------------------------------------------------------------------------
const keysIn = (value: object | undefined, keys: string[]) => !value || Object.keys(value).every(key => keys.includes(key));
const markOk = (mark: {type: string; attrs?: Record<string, unknown>}, link: boolean) => keysIn(mark, ['type', 'attrs'])
  && (mark.type === 'textColor' && keysIn(mark.attrs, ['color']) || link && mark.type === 'link' && !!mark.attrs && keysIn(mark.attrs, ['href']));
const textNode = (node: AdfNode, link: boolean) => node.type === 'text' && typeof node.text === 'string' && keysIn(node, ['type', 'text', 'marks']) && (node.marks ?? []).every(mark => markOk(mark, link));
/** A known extra row of the legacy footer: "┆Name: value" (for example a board field Unito shows). */
export const legacyRow = /^┆ ?[^:\n]+: \S[^\n]*$/;

/** A Trello attachment download address: the link target of a file in Unito's attachment row. */
export const trelloAttachment = /^https:\/\/trello\.com\/1\/cards\/[0-9a-f]{24}\/attachments\/[0-9a-f]{24}\/download\/\S+$/;
/** An image a card shows inline: the attachment itself, or the preview Trello inserts for a pasted or dropped picture. */
export const trelloImage = /^https:\/\/trello\.com\/1\/cards\/[0-9a-f]{24}\/attachments\/[0-9a-f]{24}\/(?:previews\/[0-9a-f]{24}\/)?download\/\S+$/;
const hrefOf = (node: AdfNode): unknown => node.marks?.find(mark => mark.type === 'link')?.attrs?.href;
const entities: Record<string, string> = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};
/** Unito writes a name with HTML entities ("https:&#x2F;&#x2F;…"); decoded once, never twice. */
const decoded = (text: string) => text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (whole, hex, dec, name) => {
  if (name) return entities[name.toLowerCase()];
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});
/** A link the card carries as an attachment: Trello names it by its own address, and Unito shows that name. */
const namedByItsAddress = (text: string, href: string) => {
  if (!/^https?:\/\/\S+$/.test(href)) return false;
  const name = decoded(text).trim();
  if (name === href) return true;
  try { return new URL(name).href === new URL(href).href; } catch { return false; }
};
/**
 * Unito's attachment row: "┆Attachments: " and one link per attachment of the card, separated by " | ". Known only when
 * every link is a Trello attachment address (a file) or a web address shown by that same address (a link attachment)
 * and nothing else stands in the row: the engine's own footer lists the card's files and links again (attachments.ts),
 * so replacing the row loses nothing. A link with any other text may be a person's, and keeps the row unknown.
 */
export function legacyAttachmentRow(row: AdfNode[]): boolean {
  if (!row.length || !row.every(child => textNode(child, true))) return false;
  const links = row.filter(child => hrefOf(child) !== undefined);
  if (!links.length || !links.every(child => { const href = hrefOf(child), text = child.text ?? ''; return typeof href === 'string' && !!text.trim() && (trelloAttachment.test(href) || namedByItsAddress(text, href)); })) return false;
  return /^┆ ?Attachments: \0(?: \| \0)*$/.test(row.map(child => hrefOf(child) !== undefined ? '\0' : child.text).join(''));
}

/** The legacy Jira footer paragraph: the marker line with its one link, then only known rows. Any other node, mark, attribute or text: not ours. */
export function legacyIssueFooter(node: AdfNode | undefined): string | undefined {
  if (!node || node.type !== 'paragraph' || !keysIn(node, ['type', 'content', 'attrs']) || !keysIn(node.attrs as object | undefined, ['localId'])) return 'The issue footer is not a plain paragraph';
  const lines: AdfNode[][] = [[]];
  for (const child of node.content ?? []) {
    if (child.type === 'hardBreak') { if (!keysIn(child, ['type', 'attrs']) || !keysIn(child.attrs as object | undefined, ['localId'])) return 'The issue footer has an unknown line break'; lines.push([]); }
    else lines.at(-1)!.push(child);
  }
  const [first, ...rows] = lines;
  if (!first.every(child => textNode(child, true))) return 'The issue footer line holds content that is not footer text';
  if (first.map(child => child.text).join('') !== '┆Issue is synchronized with a Trello card') return 'The issue footer line has other text';
  const linked = first.filter(child => child.marks?.some(mark => mark.type === 'link'));
  if (linked.length !== 1 || linked[0].text !== 'Trello card') return 'The issue footer line does not hold exactly its one link';
  for (const row of rows) {
    if (legacyAttachmentRow(row)) continue;
    if (!row.length || !row.every(child => textNode(child, false)) || !legacyRow.test(row.map(child => child.text).join(''))) return 'The issue footer holds a row that is not a known footer row';
  }
}

/** The legacy card footer line: its own paragraph, an empty or invisible link title only. */
export function legacyCardFooter(desc: string, footer: FooterInfo): string | undefined {
  const line = desc.slice(footer.index, footer.index + footer.length), title = line.match(/[ \t]+"([^"\n]*)"\)[ \t]*\r?$/)?.[1];
  if (title !== undefined && !emptyLinkTitle(title)) return 'The card footer link carries a visible title';
  const before = desc.slice(0, footer.index), after = desc.slice(footer.index + footer.length);
  if (before && !/(^|\n)[ \t]*\r?\n$/.test(before) && !/^\s*$/.test(before)) return 'The card footer line is not its own paragraph';
  if (after.trim() && !/^[ \t]*\r?\n[ \t]*\r?\n/.test(after)) return 'The card footer line is not its own paragraph';
}

/** Exactly one footer, the engine's, last, whose visible link and ownership fragment both name the counterpart. */
export function ownsCard(desc: string, issue: {id: string; url: string}, opts: FooterOptions = {}): boolean {
  const footers = cardFooters(desc, opts), links = parseMarkdown(desc, opts);
  return footers.length === 1 && footers[0].owned && footers[0].last && links.length === 1 && links[0].owned && links[0].id === issue.id && links[0].url === canonicalUrl(issue.url, opts);
}
export function ownsIssue(description: Adf | null, card: {id: string; url: string}, opts: FooterOptions = {}): boolean {
  const footers = issueFooters(description, opts), links = parseAdf(description, opts);
  return footers.length === 1 && footers[0].owned && footers[0].last && links.length === 1 && links[0].owned && links[0].id === card.id && links[0].url === canonicalUrl(card.url, opts);
}

/** A legacy card footer line rewritten as an owned engine footer, so that the engine's body rule removes it with its divider. */
export const adoptMarked = (url: string, opts: FooterOptions) => cardFooterText(`${url}#${ownedMarkers(opts)[0]}:jira:adopt`, opts);

/** Card footer lines linking a valid Jira issue URL on a DIFFERENT Jira site (contradictory evidence, never pairable). */
export function foreignCardFooters(desc: string, opts: FooterOptions = {}): string[] {
  if (!opts.jiraSite) return [];
  const expectedOrigin = new URL(opts.jiraSite).origin;
  let loss: Set<number> | undefined;
  return [...desc.matchAll(cardFooterLine)].flatMap(match => {
    if (inFence(desc, match.index!)) return [];
    if ((loss ??= lossLines(desc)).has(lineOf(desc, match.index!))) return [];
    let url: string;
    try { url = canonicalUrl(match[1]); } catch { return []; }
    if (!keyOf(url) || new URL(url).origin === expectedOrigin) return [];
    return [url];
  });
}

/** The raw body of a description without its one footer (legacy or engine), or the reason it cannot be separated with certainty. */
export function rawCardBody(desc: string, opts: FooterOptions = {}): {body: string; footer: 'engine' | 'unito-last' | 'unito-inline' | 'none'} | {reason: string} {
  if (foreignCardFooters(desc, opts).length) return {reason: 'The card description links to an issue on another Jira site'};
  const footers = cardFooters(desc, opts);
  if (!footers.length) return {body: desc, footer: 'none'};
  if (footers.length > 1) return {reason: 'The card description has several footer blocks'};
  const [footer] = footers;
  if (footer.owned) {
    if (!footer.last) return {reason: 'The engine footer is not the last block'};
    try { return {body: markdownBody(desc, opts).replace(/\s+$/, ''), footer: 'engine'}; } catch { return {reason: 'The engine footer is damaged'}; }
  }
  const shape = legacyCardFooter(desc, footer);
  if (shape) return {reason: shape};
  if (footer.last) {
    // Marked as the engine's own footer, the engine's body rule removes it together with its divider.
    try { return {body: markdownBody(desc.slice(0, footer.index) + adoptMarked(footer.url, opts) + desc.slice(footer.index + footer.length), opts).replace(/\s+$/, ''), footer: 'unito-last'}; }
    catch { return {reason: 'The card footer cannot be separated from the body'}; }
  }
  const before = desc.slice(0, footer.index).replace(/\s+$/, ''), after = desc.slice(footer.index + footer.length).replace(/^\s+/, '');
  return {body: before && after ? `${before}\n\n${after}` : before + after, footer: 'unito-inline'};
}
export function rawIssueBody(description: Adf | null, opts: FooterOptions = {}): {body: Adf; footer: 'engine' | 'unito-last' | 'unito-inline' | 'none'} | {reason: string} {
  const empty: Adf = {type: 'doc', version: 1, content: []};
  const footers = issueFooters(description, opts);
  if (!description || !footers.length) return {body: description ?? empty, footer: 'none'};
  if (footers.length > 1) return {reason: 'The issue description has several footer blocks'};
  const [footer] = footers;
  if (footer.owned) {
    if (!footer.last) return {reason: 'The engine footer is not the last block'};
    try { return {body: adfBody(description, opts), footer: 'engine'}; } catch { return {reason: 'The engine footer is damaged'}; }
  }
  const shape = legacyIssueFooter(description.content[footer.index]);
  if (shape) return {reason: shape};
  const cut = footer.last && description.content[footer.index - 1]?.type === 'rule' && keysIn(description.content[footer.index - 1], ['type', 'attrs']) ? footer.index - 1 : footer.index;
  // Every other node is kept exactly as read: raw subtrees, not a conversion.
  return {body: {...structuredClone(description), content: [...description.content.slice(0, cut), ...description.content.slice(footer.index + 1)].map(n => structuredClone(n))}, footer: footer.last ? 'unito-last' : 'unito-inline'};
}

export const stable = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item) ?? 'undefined';
/** The gate's own check for an adoption write: the new value is the old body, unchanged, under the engine's footer. */
export function footerOnlyChange(provider: 'jira' | 'trello', before: unknown, after: unknown, opts: FooterOptions = {}): string | undefined {
  if (provider === 'trello') {
    if (typeof before !== 'string' || typeof after !== 'string') return 'Adoption write needs a readable card description';
    const old = rawCardBody(before, opts), next = rawCardBody(after, opts);
    if ('reason' in old) return old.reason;
    if ('reason' in next || next.footer !== 'engine') return 'An adoption write must end in the engine footer';
    return old.body.replace(/\s+$/, '') === next.body ? undefined : 'Adoption write would change the card body';
  }
  const old = rawIssueBody(before as Adf | null, opts), next = rawIssueBody(after as Adf | null, opts);
  if ('reason' in old) return old.reason;
  if ('reason' in next || next.footer !== 'engine') return 'An adoption write must end in the engine footer';
  return stable(old.body.content) === stable(next.body.content) ? undefined : 'Adoption write would change the issue body';
}
