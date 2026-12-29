import { parseMarkdown, toMarkdown } from '../../packages/content/markdown.ts';
import { canonicalJson } from '../../packages/content/field-values.ts';
import { document, inline, safeMailto, safeUrl, type Block as DomainBlock, type Inline } from '../../packages/content/canonical.ts';

export type Block = Exclude<DomainBlock, {type: 'list'}> | {type: 'rule'} | {type: 'list'; ordered: boolean; start: number; items: Block[][]};
export const emptyLinkTitle = (value: unknown) => typeof value === 'string' && /^[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]*$/u.test(value);
export function ruleToken(raw: string): string { let token = 'JT_SYNC_RULE'; while (raw.includes(token)) token += '_'; return token; }
export function restoreRules(blocks: DomainBlock[], token: string): Block[] {
  return blocks.map(block => block.type === 'list' ? {...block, items: block.items.map(item => restoreRules(item, token))}
    : block.type === 'paragraph' && block.content.length === 1 && block.content[0].text === token && !block.content[0].marks.length && !block.content[0].href ? {type: 'rule'}
    // A richer unsupported block can be projected as readable text; never expose the temporary token.
    : block.type === 'code' ? {...block, text: block.text.replaceAll(token, '---')}
    : {...block, content: block.content.map(span => ({...span, text: span.text.replaceAll(token, '---')}))});
}
// Code as the shared parser reads it: code blocks and inline code spans, in document order.
const codeOf = (text: string): string => JSON.stringify(parseMarkdown(text).document.blocks.flatMap(function code(block: DomainBlock): unknown[] {
  return block.type === 'code' ? [block] : block.type === 'list' ? block.items.flat().flatMap(code) : block.content.filter(span => span.marks.includes('code')).map(span => span.text);
}));
/** Apply a rewrite only where the parser still reads every code block and code span unchanged. */
function outsideCode(text: string, pattern: RegExp, rewrite: (match: RegExpExecArray) => string): string {
  const matches = [...text.matchAll(pattern)].map(match => ({at: match.index!, length: match[0].length, next: rewrite(match)})).filter(m => m.next !== text.slice(m.at, m.at + m.length));
  const apply = (list: typeof matches) => list.reduceRight((out, m) => out.slice(0, m.at) + m.next + out.slice(m.at + m.length), text);
  if (!matches.length) return text;
  const code = codeOf(text), all = apply(matches);
  return codeOf(all) === code ? all : apply(matches.filter(m => codeOf(apply([m])) === code));
}
/** Adapt only supported additions; shared converters retain their loss guards for everything else. */
export function markdownContent(source: string): {blocks: Block[]; loss: ReturnType<typeof parseMarkdown>['loss']} {
  const sourceLines = source.replace(/\r\n?/g, '\n');
  const raw = outsideCode(sourceLines, /(\[(?:\\.|[^\]\\\n])*\]\()(<?(?:https?:\/\/|mailto:)[^\s\n]+>?)[ \t]+(?:"([^"\n]*)"|'([^'\n]*)'|\(([^()\n]*)\))\)/g,
    ({0: all, 1: opening, 2: target, 3: double, 4: single, 5: parentheses, index}) => {
      if ((sourceLines.slice(0, index).match(/\\+$/)?.[0].length ?? 0) % 2) return all;
      // Only a strict e-mail link loses an empty title; any other mailto target stays literal text as before.
      if (target.replace(/^</, '').startsWith('mailto:') && !safeMailto(target.replace(/^<(.*)>$/, '$1'))) return all;
      let depth = 0;
      if (!target.startsWith('<')) for (let i = 0; i < target.length; i++) {
        if (target[i] === '\\') {i++; continue;}
        if (target[i] === '(') depth++;
        if (target[i] === ')' && --depth < 0) return all;
      }
      return !depth && emptyLinkTitle(double ?? single ?? parentheses) ? opening + target + ')' : all;
    });
  const token = ruleToken(raw + JSON.stringify(parseMarkdown(raw).document));
  const prepared = outsideCode(raw, /^( {0,3})(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/gm, ({0: line, 1: indent, index}) => {
    const previous = raw.slice(0, index).split('\n').at(-2) ?? '';
    // An unseparated dash underline after paragraph text remains unsupported setext, not a rule.
    if (/^ *-{3,}[ \t]*$/.test(line) && previous.trim() && !/^ {0,3}(?:#{1,6}(?:\s|$)|`{3,}|~{3,}|[-*_]{3,}[ \t]*$)/.test(previous)) return line;
    return `\n${indent}${token}\n`;
  });
  const lists = outsideCode(prepared, /^( *([-+*]|\d{1,9}\.) {1,4})(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/gm, ({1: opening}) => opening + token);
  const conversion = parseMarkdown(lists);
  // Each rule became three lines (blank, token, blank): locations name lines of the source again.
  const tokens = lists.split('\n').flatMap((line, index) => line.trim() === token ? [index + 1] : []);
  const sourceLine = (n: number) => n - 2 * tokens.filter(at => at < n).length - (tokens.includes(n) ? 1 : 0);
  const loss = conversion.loss.map(item => ({...item, location: item.location.replace(/:(\d+)$/, (_, n: string) => `:${sourceLine(Number(n))}`)}));
  return {blocks: restoreRules(conversion.document.blocks, token), loss};
}

// Markdown for cards that reads like text a person wrote. Escapes appear only where
// the text would otherwise change meaning; the result must parse back to the same blocks.

/** A web link whose text is its own URL compares and serialises as a bare URL; an e-mail link stays a link. */
export function plainLinks(blocks: Block[]): Block[] {
  return blocks.map((block): Block => block.type === 'code' || block.type === 'rule' ? block
    : block.type === 'list' ? {...block, items: block.items.map(plainLinks)}
    : {...block, content: inline(block.content.map(span => span.href && !span.marks.length && safeUrl(span.href) && (span.text === span.href || safeUrl(span.text) === span.href) ? {text: span.text, marks: []} : span))});
}
export const sameContent = (a: Block[], b: Block[]) => canonicalJson(plainLinks(a)) === canonicalJson(plainLinks(b));

const space = (char: string | undefined) => char === undefined || /\s/u.test(char);
const word = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);
const punct = /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/;

function escapeText(text: string, lineStartFirst: boolean): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i], before = text[i - 1], after = text[i + 1];
    const lineStart = (i === 0 && lineStartFirst) || before === '\n';
    if (lineStart) {
      const rest = text.slice(i);
      if (/^#{1,6}(?:[ \t]|$)/.test(rest) || /^[-+*](?:[ \t]|$)/.test(rest) || /^~{3,}/.test(rest)) { out += '\\' + char; continue; }
      const number = rest.match(/^\d{1,9}\.(?:[ \t]|$)/);
      if (number) { out += number[0].replace('.', '\\.'); i += number[0].length - 1; continue; }
    }
    const bare = text.slice(i).match(/^https?:\/\/[^\s<>\\]+/);
    if (bare && !word(before)) { out += bare[0]; i += bare[0].length - 1; continue; }
    if (char === '\\' && (after === undefined || punct.test(after) || after === '\n')) out += '\\\\';
    else if (char === '`') out += '\\`';
    else if ((char === '*' || char === '_') && !(space(before) && space(after)) && !(char === '_' && word(before) && word(after))) out += '\\' + char;
    else if (char === '[' && /^\[[^\]]*\][([]/.test(text.slice(i))) out += '\\[';
    else if (char === '&' && /^&(?:#(?:x[\da-fA-F]+|\d+)|[A-Za-z][A-Za-z\d]+);/.test(text.slice(i))) out += '\\&';
    else out += char;
  }
  return out;
}

function spans(items: Inline[], lineStart: boolean): string {
  return items.map((span, index) => {
    let text: string;
    if (span.marks.includes('code')) {
      const ticks = '`'.repeat(Math.max(1, ...[...span.text.matchAll(/`+/g)].map(m => m[0].length + 1)));
      const pad = span.text.startsWith('`') || span.text.endsWith('`') || (span.text.startsWith(' ') && span.text.endsWith(' ')) ? ' ' : '';
      text = ticks + pad + span.text + pad + ticks;
    } else text = escapeText(span.text, index === 0 ? lineStart : items[index - 1].text.endsWith('\n'));
    if (span.marks.includes('em')) text = span.marks.includes('strong') ? `_${text}_` : `*${text}*`;
    if (span.marks.includes('strong')) text = `**${text}**`;
    if (!span.href) return text;
    return `[${text.replace(/]/g, '\\]')}](${/[\s()<>]/.test(span.href) ? `<${span.href}>` : span.href})`;
  }).join('');
}

function block(value: Block, previous?: Block): string {
  if (value.type === 'rule') return '---';
  if (value.type === 'code') {
    const fence = '`'.repeat(Math.max(3, ...[...value.text.matchAll(/`+/g)].map(m => m[0].length + 1)));
    return `${fence}${value.language ?? ''}\n${value.text}\n${fence}`;
  }
  if (value.type !== 'list') return value.type === 'heading' ? '#'.repeat(value.level ?? 1) + ' ' + spans(value.content, false) : spans(value.content, true);
  // Two adjacent bullet lists need different markers, or they would merge.
  const bullet = previous?.type === 'list' && !previous.ordered ? '*' : value.items.some(item => item[0]?.type === 'rule') ? '+' : '-';
  return value.items.map((item, index) => {
    const marker = value.ordered ? `${value.start + index}.` : bullet, indent = ' '.repeat(marker.length + 1);
    const body = item.map((child, n) => (n === 0 ? '' : child.type === 'list' && item[n - 1].type !== 'list' ? '\n' : '\n\n') + block(child, item[n - 1])).join('');
    return `${marker}${body ? ' ' : ''}${body.split('\n').map((line, n) => n && line ? indent + line : line).join('\n')}`;
  }).join('\n');
}

const parsesTo = (text: string, blocks: Block[]) => sameContent(markdownContent(text).blocks, blocks);
const hasRule = (item: Block): boolean => item.type === 'rule' || item.type === 'list' && item.items.some(items => items.some(hasRule));

/** Clean Markdown; a block that does not parse back falls back to the fully escaped form. */
export function cleanMarkdown(original: Block[]): string {
  const blocks = plainLinks(original);
  const render = (items: Block[]) => items.map((item, index) => item.type === 'list' && items[index - 1]?.type === 'list' && item.ordered && (items[index - 1] as {ordered: boolean}).ordered ? null : block(item, items[index - 1]));
  const escaped = (item: Block) => hasRule(item) ? block(item) : toMarkdown(document([item as DomainBlock])) ?? '';
  let parts = render(blocks).map((part, index) => part === null || !parsesTo(part, [blocks[index]]) ? escaped(blocks[index]) : part);
  let text = parts.join('\n\n');
  if (parsesTo(text, blocks)) return text;
  parts = blocks.map(escaped);
  text = parts.join('\n\n');
  if (parsesTo(text, blocks)) return text;
  if (blocks.some(hasRule)) throw new Error('Description with a divider cannot round trip');
  return toMarkdown(document(blocks as DomainBlock[])) ?? '';
}
