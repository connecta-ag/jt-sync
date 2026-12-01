import assert from 'node:assert/strict';
import test from 'node:test';
import { document } from '../../../packages/content/canonical.ts';
import { parseMarkdown as parseContent } from '../../../packages/content/markdown.ts';
import { bodyAdf, cardBody, issueBody, sameBlocks } from '../fields/description.ts';
import { cleanMarkdown, type Block } from '../markdown.ts';
import { link, releaseNotes, releaseNotesMarkdown, t } from './samples.ts';

const paragraph = (text: string): Block[] => document([{type: 'paragraph', content: [{text, marks: []}]}]).blocks as Block[];
const roundTrips = (blocks: Block[]) => sameBlocks(cardBody(cleanMarkdown(blocks)).blocks, blocks);

test('Clean Markdown: links, bare URL, dash bullets, tight nesting, # headings, no needless escapes', () => {
  const blocks = issueBody(releaseNotes).blocks;
  assert.equal(cleanMarkdown(blocks), releaseNotesMarkdown);
  assert.ok(roundTrips(blocks));
  assert.equal(cleanMarkdown(paragraph('e.g. 2. or (a) [b] 5 * 3 = 15 snake_case a|b 50% & co > x ~ y!')), 'e.g. 2. or (a) [b] 5 * 3 = 15 snake_case a|b 50% & co > x ~ y!');
});

test('Clean Markdown escapes only what would change meaning', () => {
  const cases: [string, string][] = [
    ['1. starts like a list', '1\\. starts like a list'], ['- dash', '\\- dash'], ['# hash', '\\# hash'], ['*star', '\\*star'],
    ['a `tick`', 'a \\`tick\\`'], ['[a](b) literal', '\\[a](b) literal'], ['&amp; literal', '\\&amp; literal'], ['back\\*slash', 'back\\\\\\*slash'],
    ['line\n2. second', 'line\n2\\. second']
  ];
  for (const [text, expected] of cases) {
    assert.equal(cleanMarkdown(paragraph(text)), expected, text);
    assert.ok(roundTrips(paragraph(text)), text);
  }
});

test('Adjacent lists stay separate and odd text falls back to an escaped form that still round trips', () => {
  const lists = cardBody('- a\n- b').blocks.concat(cardBody('- c').blocks);
  assert.equal(lists.length, 2);
  assert.ok(roundTrips(lists));
  assert.ok(roundTrips(paragraph('   three leading spaces')));
  // Random punctuation never changes content.
  const alphabet = 'ab 1.-*_`[]()#&\\\n!<>|~+=:';
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  for (let n = 0; n < 400; n++) {
    const text = Array.from({length: 1 + Math.floor(next() * 24)}, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
    const blocks = paragraph(text);
    if (blocks.length) assert.ok(roundTrips(blocks), JSON.stringify(text));
  }
});

test('A bare URL on the card becomes a Jira link whose text is the URL and compares equal', () => {
  const card = cardBody('See https://example.com/a_b. Done');
  const adf = bodyAdf(card.blocks);
  assert.deepEqual(adf.content[0].content![1], t('https://example.com/a_b', link('https://example.com/a_b')));
  assert.ok(sameBlocks(issueBody(adf).blocks, card.blocks));
});

test('Code is never preprocessed: list and indented fences and code spans reach Jira character for character', () => {
  for (const source of ['- ```\n  literal ``` inside code\n  ***\n  ```', '- ```\n  literal ``` inside code\n  [x](https://x.invalid "‌")\n  ```',
    '1. ```\n   ---\n   * * *\n   ```', '  ```\n  ___\n  ```', 'Text `[x](https://x.invalid "‌")` and `***`']) {
    const body = cardBody(source);
    assert.deepEqual(body.blocks, parseContent(source).document.blocks); assert.deepEqual(body.loss, []);
  }
  assert.equal(bodyAdf(cardBody('- ```\n  literal ``` inside code\n  ***\n  ```').blocks).content[0].content![0].content![0].content![0].text, 'literal ``` inside code\n***');
  // Outside code the same description still gets its divider and its invisible link title removed.
  const mixed = cardBody('- ```\n  ***\n  ```\n\n***\n\n[x](https://x.invalid "‌")');
  assert.deepEqual(mixed.blocks.map(block => block.type), ['list', 'rule', 'paragraph']); assert.deepEqual(mixed.loss, []);
  assert.equal(JSON.stringify(mixed.blocks[0]).includes('"text":"***"'), true); assert.equal(JSON.stringify(mixed.blocks[2]).includes('‌'), false);
});
