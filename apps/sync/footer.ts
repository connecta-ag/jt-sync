import { createHash } from 'node:crypto';
import type { Provider } from './store.ts';
import { parseMarkdown as parseContent } from '../../packages/content/markdown.ts';
import type { Block } from '../../packages/content/canonical.ts';

export interface AdfNode { type: string; content?: AdfNode[]; text?: string; marks?: {type: string; attrs?: Record<string, unknown>}[]; [key: string]: unknown }
export interface Adf extends AdfNode { type: 'doc'; version: 1; content: AdfNode[] }
export interface Link { provider: Provider; id: string; url: string }
export interface AttachmentLink { name: string; url: string; more?: boolean; field?: boolean }
export interface ParsedLink { provider: Provider; id?: string; url: string; owned: boolean }
export class FooterError extends Error {}

/**
 * How the engine writes and recognizes its footers. Every engine and adoption call passes footerOptions(config): the
 * Jira site its links must name, the ownership marker it writes, older markers it still reads as its own, and the
 * issue type wording of the card footer. Without options only the default marker is owned and any https host is read
 * as a Jira site (generic parsing, tests).
 */
export interface FooterOptions { jiraSite?: string; marker?: string; acceptedMarkers?: readonly string[]; issueTypeName?: string }
export const defaultFooterMarker = 'jt-sync-v1';
export function footerOptions(config: {jira: {site: string; issueType?: {id?: string; name: string}}; footer?: {marker?: string; acceptedMarkers?: string[]}}): FooterOptions {
  return {jiraSite: config.jira.site, marker: config.footer?.marker ?? defaultFooterMarker, acceptedMarkers: config.footer?.acceptedMarkers ?? [], issueTypeName: config.jira.issueType?.name ?? 'Task'};
}
const writtenMarker = (opts: FooterOptions) => opts.marker ?? defaultFooterMarker;
/** The written marker first, then every accepted older marker. */
export const ownedMarkers = (opts: FooterOptions = {}): string[] => [...new Set([writtenMarker(opts), ...(opts.acceptedMarkers ?? [])])];
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Occurrences of any owned marker fragment ("<marker>:"), also outside a link: more than one makes a description ambiguous. */
export function markerCount(raw: string, opts: FooterOptions = {}): number {
  return ownedMarkers(opts).reduce((sum, marker) => sum + (raw.match(new RegExp(`(?<![a-z0-9-:])${escapeRegExp(marker)}:`, 'g'))?.length ?? 0), 0);
}
const hasOwnedHash = (raw: string, opts: FooterOptions) => ownedMarkers(opts).some(marker => raw.includes(`#${marker}:`));

export function canonicalUrl(value: string, opts: FooterOptions = {}): string {
  const url = new URL(value);
  if (url.origin === 'https://trello.com' && /^\/c\/[A-Za-z0-9]+(?:\/|$)/.test(url.pathname)) return url.origin + url.pathname.split('/').slice(0, 3).join('/');
  const site = opts.jiraSite === undefined ? url.protocol === 'https:' && !url.username && !url.password && url.hostname !== 'trello.com' : url.origin === new URL(opts.jiraSite).origin;
  if (site && /^\/browse\/[A-Z][A-Z0-9_]*-\d+$/.test(url.pathname)) return url.origin + url.pathname;
  throw new FooterError('Footer does not link to a supported record URL');
}
function parseUrl(value: string, opts: FooterOptions): ParsedLink | undefined {
  try {
    const url = canonicalUrl(value, opts), hash = new URL(value).hash.slice(1);
    const provider: Provider = url.startsWith('https://trello.com/') ? 'trello' : 'jira';
    const markers = ownedMarkers(opts), prefix = markers.find(marker => hash.startsWith(`${marker}:`));
    const match = prefix === undefined ? null : hash.slice(prefix.length + 1).match(/^(jira|trello):([A-Za-z0-9_-]+)(?::attachments:([a-f0-9]{64}))?$/);
    if (prefix !== undefined && (!match || match[1] !== provider)) return undefined;
    return {provider, url, owned: !!match, ...(match ? {id: match[2]} : {})};
  } catch { return undefined; }
}
const digest = (files: AttachmentLink[]) => createHash('sha256').update(JSON.stringify(files)).digest('hex');
function href(link: Link, files: AttachmentLink[], opts: FooterOptions): string {
  return `${canonicalUrl(link.url, opts)}#${writtenMarker(opts)}:${link.provider}:${link.id}${files.length ? ':attachments:' + digest(files) : ''}`;
}
const label = (value: string) => value.replace(/\\/g, '\\\\').replace(/([\[\]])/g, '\\$1');
/** The card footer line: "┆Card is synchronized with this [Jira <issue type>](<link>)". */
export const cardFooterText = (url: string, opts: FooterOptions = {}) => `┆Card is synchronized with this [Jira ${label(opts.issueTypeName ?? 'Task')}](${url})`;
/** The read side accepts any issue type wording (Task, Story, Bug, a legacy footer), without unescaped brackets. */
export const jiraLabelPattern = String.raw`\[Jira (?:\\.|[^\\\[\]\r\n])+\]`;
const markdownLine = (link: Link, files: AttachmentLink[], opts: FooterOptions) => cardFooterText(href(link, files, opts), opts) + files.map(file => file.more ? `\n┆ ${file.name}` : `\n┆ [${label(file.name)}](<${file.url.replace(/>/g, '%3E')}>)`).join('');
const fieldLine = /^[^\r\n]+: [^\r\n]+$/;
const summary = /^and \d+ more on (?:Jira|Trello)$/;
// Trello's editor marks a link it shows as text with a zero-width title when a person saves the description:
// [Jira Task](url "\u200c"). The engine's own footer stays its footer with it; any other title is a person's change.
const editorTitle = '(?:[ \\t]+"\\u200c")?';
const rowsPattern = new RegExp(`^(?:\\r?\\n┆ (?:\\[(?:\\\\.|[^\\]])*\\]\\(<[^>]+>${editorTitle}\\)|and \\d+ more on (?:Jira|Trello)))*`);
const rowPattern = new RegExp(`┆ (?:\\[((?:\\\\.|[^\\]])*)\\]\\(<([^>]+)>${editorTitle}\\)|(and \\d+ more on (?:Jira|Trello)))`, 'g');
function markdownRows(raw: string): {length: number; files: AttachmentLink[]} {
  const rows = raw.match(rowsPattern)?.[0] ?? '';
  const files = [...rows.matchAll(rowPattern)].map(row => row[3]
    ? {name: row[3], url: '', more: true} : {name: row[1].replace(/\\(.)/g, '$1'), url: row[2]});
  return {length: rows.length, files};
}
const checkFiles = (url: string, files: AttachmentLink[]) => {
  const checksum = new URL(url).hash.match(/:attachments:([a-f0-9]{64})$/)?.[1];
  if (checksum !== (files.length ? digest(files) : undefined)) throw new FooterError('Owned attachment footer is damaged');
};
const text = (node: AdfNode): string => node.type === 'text' ? node.text ?? '' : (node.content ?? []).map(text).join('');

// A trailing look-alike inside a fenced code block is still human text, including an unclosed fence. The shared
// parser decides: a probe letter at the offset changes a code block only when the offset is inside one.
const codeBlocks = (raw: string) => JSON.stringify(parseContent(raw).document.blocks.flatMap(function code(block: Block): string[] {
  return block.type === 'code' ? [block.text] : block.type === 'list' ? block.items.flat().flatMap(code) : [];
}));
export const inFence = (raw: string, offset: number): boolean => codeBlocks(raw.slice(0, offset) + 'Q' + raw.slice(offset)) !== codeBlocks(raw);
function markdownBlocks(raw: string, opts: FooterOptions): {start: number; lineStart: number; end: number; link: ParsedLink}[] {
  const blocks: {start: number; lineStart: number; end: number; link: ParsedLink}[] = [];
  const pattern = new RegExp(String.raw`^┆Card is synchronized with this ${jiraLabelPattern}\(([^\s)]+)(${editorTitle})\)\r?$`, 'gm');
  for (const match of raw.matchAll(pattern)) {
    if (inFence(raw, match.index!)) continue;
    const link = parseUrl(match[1], opts);
    // Only the engine's own footer is read with the editor's title; a legacy footer with one stays for the adoption readers.
    if (match[2] && !link?.owned) continue;
    let end = match.index! + match[0].length;
    const rows = markdownRows(raw.slice(end)), files = rows.files;
    end += rows.length;
    // A marked block belongs to the engine only at the end of the description.
    if (link?.provider === 'jira' && (!link.owned || !raw.slice(end).trim())) {
      if (link.owned) checkFiles(match[1], files);
      // Only the engine's divider is ours: an unindented --- line after a blank line (or at the start), directly
      // above the footer. Indented, nested, *** or ___ rules and a heading underline stay human content.
      const divider = raw.slice(0, match.index).match(/(?:^(?:[ \t]*\r?\n)*|\n[ \t]*\r?\n)(---[ \t]*(?:\r?\n[ \t]*)+)$/);
      blocks.push({start: match.index! - (divider?.[1].length ?? 0), lineStart: match.index!, end, link});
    }
  }
  return blocks;
}
function ownedMarkdown(raw: string, opts: FooterOptions): {start: number; lineStart: number; end: number} | undefined {
  const owned = markdownBlocks(raw, opts).find(block => block.link.owned);
  const last = raw.trimEnd().split(/\n\s*\n/).at(-1) ?? '';
  if (!owned && last.startsWith('┆') && hasOwnedHash(last, opts) && !inFence(raw, raw.lastIndexOf(last))) throw new FooterError('Owned Markdown footer is damaged');
  return owned;
}
/** The description with the editor's titles taken off the engine's own footer block; everything else exactly as read. */
export function plainFooter(raw: string, opts: FooterOptions = {}): string {
  const owned = markdownBlocks(raw, opts).find(block => block.link.owned);
  return owned ? raw.slice(0, owned.lineStart) + raw.slice(owned.lineStart, owned.end).replace(/[ \t]+"\u200c"\)/g, ')') + raw.slice(owned.end) : raw;
}
export function parseMarkdown(raw: string, opts: FooterOptions = {}): ParsedLink[] { try { return markdownBlocks(raw, opts).map(block => block.link); } catch (error) { if (!(error instanceof FooterError)) throw error; return []; } }

function adfLink(node: AdfNode, opts: FooterOptions): ParsedLink | undefined {
  if (node.type !== 'paragraph') return undefined;
  const line: AdfNode[] = [];
  for (const child of node.content ?? []) { if (child.type === 'hardBreak') break; line.push(child); }
  if (line.map(text).join('') !== '┆Issue is synchronized with a Trello card') return undefined;
  const links = line.flatMap(child => (child.marks ?? []).filter(mark => mark.type === 'link').map(mark => mark.attrs?.href));
  if (links.length !== 1 || typeof links[0] !== 'string') return undefined;
  const link = parseUrl(links[0], opts);
  if (link?.provider !== 'trello') return undefined;
  // The legacy paragraph can include attachment lines. We never claim those.
  if (link.owned) {
    const rest = (node.content ?? []).slice(line.length), files: AttachmentLink[] = [];
    for (let i = 0; i < rest.length; i += 3) {
      const [br, prefix, file] = rest.slice(i, i + 3);
      if (br?.type !== 'hardBreak' || prefix?.type !== 'text' || prefix.text !== '┆ ' || file?.type !== 'text' || !file.text) return undefined;
      if (!(file.marks ?? []).length && fieldLine.test(file.text)) files.push({name: file.text, url: '', field: true});
      else if (!(file.marks ?? []).length && summary.test(file.text)) files.push({name: file.text, url: '', more: true});
      else if (file.marks?.length === 1 && file.marks[0].type === 'link' && typeof file.marks[0].attrs?.href === 'string') files.push({name: file.text, url: file.marks[0].attrs.href});
      else return undefined;
    }
    checkFiles(links[0], files);
  }
  // Our paragraph holds only our text and link nodes; anything a person added makes it unowned (held as damaged).
  if (link.owned && !line.every(child => child.type === 'text' && Object.keys(child).every(key => ['type', 'text', 'marks'].includes(key))
    && (child.marks ?? []).every(mark => mark.type === 'link' || mark.type === 'textColor'))) return undefined;
  return link;
}
export function parseAdf(raw: Adf | null, opts: FooterOptions = {}): ParsedLink[] {
  const content = raw?.content ?? [];
  return content.flatMap((node, index) => { try { const link = adfLink(node, opts); return link && (!link.owned || index === content.length - 1) ? [link] : []; } catch (error) { if (!(error instanceof FooterError)) throw error; return []; } });
}
// Only the trailing paragraph the engine wrote is ours; the same marker elsewhere is human text.
function ownedAdf(raw: Adf | null, opts: FooterOptions): boolean {
  if (raw && (raw.type !== 'doc' || raw.version !== 1 || !Array.isArray(raw.content))) throw new FooterError('Unreadable ADF description');
  const last = raw?.content.at(-1);
  if (!last) return false;
  if (adfLink(last, opts)?.owned) return true;
  if (last.type === 'paragraph' && text(last).startsWith('┆') && hasOwnedHash(JSON.stringify(last), opts)) throw new FooterError('Owned ADF footer is damaged');
  return false;
}

export function appendMarkdown(raw: string, link: Link, files?: AttachmentLink[], opts: FooterOptions = {}): string {
  files ??= markdownAttachments(raw, opts);
  if (files.some(file => file.field)) throw new FooterError('Custom field footer lines belong only on Jira');
  if (link.provider !== 'jira') throw new FooterError('A card footer must link to Jira');
  const owned = ownedMarkdown(raw, opts);
  if (!owned && inFence(raw + '\n', raw.length + 1)) throw new FooterError('Cannot append a footer inside an unclosed code fence');
  if (owned) {
    const prefix = raw.slice(0, owned.start), blank = prefix.trim() && !/\r?\n[ \t]*\r?\n$/.test(prefix) ? '\n' : '';
    return prefix + blank + '---\n\n' + markdownLine(link, files, opts) + raw.slice(owned.end);
  }
  return raw + (raw ? '\n\n' : '') + '---\n\n' + markdownLine(link, files, opts) + '\n';
}
export function appendAdf(raw: Adf | null, link: Link, files?: AttachmentLink[], opts: FooterOptions = {}): Adf {
  files ??= adfAttachments(raw, opts);
  if (link.provider !== 'trello') throw new FooterError('An issue footer must link to Trello');
  const owned = ownedAdf(raw, opts), content = structuredClone(raw?.content ?? []);
  const paragraph: AdfNode = {type: 'paragraph', content: [
    {type: 'text', text: '┆'},
    {type: 'text', text: 'Issue is synchronized with a ', marks: [{type: 'textColor', attrs: {color: '#707070'}}]},
    {type: 'text', text: 'Trello card', marks: [{type: 'link', attrs: {href: href(link, files, opts)}}, {type: 'textColor', attrs: {color: '#707070'}}]}
  ]};
  for (const file of files) paragraph.content!.push({type: 'hardBreak'}, {type: 'text', text: '┆ '}, {type: 'text', text: file.name, ...(file.more || file.field ? {} : {marks: [{type: 'link', attrs: {href: file.url}}]})});
  if (owned) content.splice(-1, 1, ...(content.at(-2)?.type === 'rule' ? [] : [{type: 'rule'}]), paragraph);
  else content.push({type: 'rule'}, paragraph);
  return {...structuredClone(raw ?? {type: 'doc' as const, version: 1 as const}), content};
}

// The human body is everything except the engine's own footer block.
export function markdownBody(raw: string, opts: FooterOptions = {}): string {
  const owned = ownedMarkdown(raw, opts);
  return owned ? raw.slice(0, owned.start) + raw.slice(owned.end) : raw;
}
export function adfBody(raw: Adf | null, opts: FooterOptions = {}): Adf {
  const content = (raw?.content ?? []).slice(0, ownedAdf(raw, opts) ? raw?.content.at(-2)?.type === 'rule' ? -2 : -1 : undefined);
  return {...structuredClone(raw ?? {type: 'doc' as const, version: 1 as const}), content: structuredClone(content)};
}

export function markdownAttachments(raw: string, opts: FooterOptions = {}): AttachmentLink[] {
  const owned = ownedMarkdown(raw, opts);
  return owned ? markdownRows(raw.slice(owned.lineStart, owned.end).replace(/^[^\n]*/, '')).files : [];
}
// Include plain field rows so existing body writers preserve the complete owned footer.
export function adfAttachments(raw: Adf | null, opts: FooterOptions = {}): AttachmentLink[] {
  if (!ownedAdf(raw, opts)) return [];
  const content = raw!.content.at(-1)!.content ?? [], start = content.findIndex(node => node.type === 'hardBreak');
  return start < 0 ? [] : content.slice(start + 1).flatMap(node => node.type !== 'text' ? []
    : node.marks?.length === 1 && node.marks[0].type === 'link' ? [{name: node.text!, url: node.marks[0].attrs!.href as string}]
    : fieldLine.test(node.text ?? '') ? [{name: node.text!, url: '', field: true}]
    : summary.test(node.text ?? '') ? [{name: node.text!, url: '', more: true}] : []);
}

export const adfFieldLines = (raw: Adf | null, opts: FooterOptions = {}): string[] => adfAttachments(raw, opts).filter(row => row.field).map(row => row.name);
