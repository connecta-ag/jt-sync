import assert from 'node:assert/strict';
import test from 'node:test';
import { adfBody, appendAdf, appendMarkdown, markdownBody, parseAdf, parseMarkdown, type Adf, type Link } from '../footer.ts';
import { bodyAdf, bodyMarkdown, cardBody, descriptionHold, issueBody, sameBlocks } from '../fields/description.ts';

const issue: Link = {provider: 'jira', id: '123', url: 'https://example.atlassian.net/browse/DEMO-1'};
const card: Link = {provider: 'trello', id: 'a'.repeat(24), url: 'https://trello.com/c/abcdefgh'};
const p = (text: string) => ({type: 'paragraph', content: [{type: 'text', text}]});
const doc = (...content: Adf['content']): Adf => ({type: 'doc', version: 1, content});

test('Footer divider is written with an empty body and excluded from both bodies', () => {
  const md = appendMarkdown('', issue), adf = appendAdf(null, card);
  assert.ok(md.startsWith('---\n\n┆'));
  assert.deepEqual(adf.content.map(node => node.type), ['rule', 'paragraph']);
  assert.deepEqual(cardBody(md).blocks, []); assert.deepEqual(issueBody(adf).blocks, []);
  assert.equal(appendMarkdown(md, issue), md); assert.deepEqual(appendAdf(adf, card), adf);
});
test('Old owned footers without a divider acquire it without a body change', () => {
  const md = appendMarkdown('Human', issue), adf = appendAdf(doc(p('Human')), card);
  const oldMd = md.replace('---\n\n', ''), oldAdf = doc(adf.content[0], adf.content.at(-1)!);
  assert.ok(parseMarkdown(oldMd)[0].owned); assert.ok(parseAdf(oldAdf)[0].owned);
  assert.ok(sameBlocks(cardBody(md).blocks, cardBody(oldMd).blocks));
  assert.ok(sameBlocks(issueBody(adf).blocks, issueBody(oldAdf).blocks));
  assert.equal(appendMarkdown(oldMd, issue), md); assert.deepEqual(appendAdf(oldAdf, card), adf);
  const compact = oldMd.replace('Human\n\n', 'Human\n');
  assert.equal(appendMarkdown(compact, issue), md, 'Keep the new rule separate from human paragraph text');
  assert.ok(sameBlocks(cardBody(compact).blocks, cardBody(md).blocks));
});
test('A person typed divider directly above the footer is adopted without doubling', () => {
  const md = 'Human\n\n---\n\n' + appendMarkdown('', issue).split('\n\n').slice(1).join('\n\n');
  const adf = doc(p('Human'), {type: 'rule', attrs: {localId: 'human-divider'}}, appendAdf(null, card).content.at(-1)!);
  assert.equal(appendMarkdown(md, issue), md); assert.deepEqual(appendAdf(adf, card), adf);
  assert.equal(appendMarkdown(md.replace('---\n\n', '---\n'), issue), md);
  assert.equal(markdownBody(md).trim(), 'Human'); assert.deepEqual(adfBody(adf).content, [p('Human')]);
  for (const divider of ['***', '_ _ _']) {
    const other = md.replace('---', divider); assert.equal(markdownBody(other).trim(), 'Human\n\n' + divider);
    assert.equal(appendMarkdown(other, issue), md.replace('---', divider + '\n\n---'));
  }
});
test('Only the unindented --- line above the footer is the divider; every other rule stays human on both sides', () => {
  const line = appendMarkdown('', issue).split('\n\n').slice(1).join('\n\n');
  // A person removed the engine divider; the human rule inside the list, indented, quoted or in code stays where it is.
  for (const body of ['- First\n\n  ***', '- First\n\n  ---', '  ---', '   ***', '> ---', 'Text\n\n___', '```\n---\n```', '- ```\n  ---\n  ```']) {
    const raw = body + '\n\n' + line, repaired = appendMarkdown(raw, issue);
    assert.equal(markdownBody(raw).trimEnd(), body); assert.equal(repaired, body + '\n\n---\n\n' + line);
    assert.ok(sameBlocks(cardBody(repaired).blocks, cardBody(body).blocks)); assert.equal(appendMarkdown(repaired, issue), repaired);
  }
  const listRule = cardBody('- First\n\n  ***').blocks, footer = appendAdf(null, card).content.at(-1)!;
  const withoutDivider = doc(...bodyAdf(listRule).content, footer), repairedAdf = appendAdf(withoutDivider, card);
  assert.deepEqual(repairedAdf.content.map(node => node.type), ['bulletList', 'rule', 'paragraph']);
  assert.ok(sameBlocks(issueBody(repairedAdf).blocks, listRule)); assert.ok(sameBlocks(issueBody(withoutDivider).blocks, listRule));
});
test('A human heading underline directly above the footer stays in the body', () => {
  const raw = 'Human heading\n---\n\n' + appendMarkdown('', issue).split('\n\n').slice(1).join('\n\n');
  assert.equal(markdownBody(raw).trim(), 'Human heading\n---');
  assert.ok(appendMarkdown(raw, issue).startsWith('Human heading\n---\n\n---\n\n'));
  const earlier = 'Before\n\n---\n\n\nAfter\n\n' + appendMarkdown('', issue).split('\n\n').slice(1).join('\n\n');
  assert.equal(markdownBody(earlier).trim(), 'Before\n\n---\n\n\nAfter');
  assert.ok(appendMarkdown(earlier, issue).startsWith('Before\n\n---\n\n\nAfter\n\n---\n\n'));
});
test('Legacy Unito footer links remain recognised with and without a divider', () => {
  const legacy = '┆Card is synchronized with this [Jira Task](' + issue.url + ')\n';
  for (const prefix of ['', '---\n\n']) assert.equal(parseMarkdown(prefix + legacy)[0].owned, false);
  const paragraph = appendAdf(null, card).content.at(-1)!;
  paragraph.content!.at(-1)!.marks![0].attrs!.href = card.url;
  for (const content of [[paragraph], [{type: 'rule'}, paragraph]]) assert.equal(parseAdf(doc(...content))[0].owned, false);
});
test('A footer and divider inside a code fence remain human content', () => {
  const example = appendMarkdown('', issue);
  for (const closing of ['', '\n```']) {
    const raw = '```markdown\n' + example + closing;
    assert.equal(markdownBody(raw), raw); assert.deepEqual(parseMarkdown(raw), []);
  }
});
test('Human body thematic breaks survive both directions including nested rules', () => {
  for (const divider of ['---', '***', '_ _ _']) {
    const raw = 'Before\n\n' + divider + '\n\nAfter', body = cardBody(raw);
    assert.deepEqual(body.blocks.map(block => block.type), ['paragraph', 'rule', 'paragraph']);
    assert.deepEqual(body.loss, []);
    const adf = bodyAdf(body.blocks); assert.equal(adf.content[1].type, 'rule');
    const back = issueBody(adf); assert.deepEqual(back.loss, []);
    assert.equal(bodyMarkdown(back.blocks), 'Before\n\n---\n\nAfter');
    assert.ok(sameBlocks(back.blocks, body.blocks));
    assert.equal(adfBody(appendAdf(adf, card)).content.filter(node => node.type === 'rule').length, 1);
  }
  const nested = cardBody('- First\n\n  ---\n\n  Last');
  assert.ok(JSON.stringify(nested.blocks).includes('"type":"rule"'));
  assert.ok(sameBlocks(issueBody(bodyAdf(nested.blocks)).blocks, nested.blocks));
  assert.ok(sameBlocks(cardBody(bodyMarkdown(nested.blocks)).blocks, nested.blocks));
  for (const raw of ['+ ---', '1. ---']) {
    const list = cardBody(raw); assert.ok(JSON.stringify(list.blocks).includes('"type":"rule"'));
    assert.ok(sameBlocks(cardBody(bodyMarkdown(list.blocks)).blocks, list.blocks));
  }
  const unsupported = issueBody(doc({type: 'panel', content: [{type: 'rule'}]}));
  assert.ok(unsupported.loss.length); assert.doesNotMatch(bodyMarkdown(unsupported.blocks), /JT_SYNC_RULE/);
  const ordered = {type: 'orderedList', content: [{type: 'listItem', content: [{type: 'rule'}]}]};
  const projected = issueBody(doc(ordered, ordered));
  assert.ok(projected.loss.length); assert.doesNotMatch(bodyMarkdown(projected.blocks), /JT_SYNC_RULE/);
});
test('Escaped thematic text code examples and unrelated trailing human rules stay intact', () => {
  for (const raw of ['\\-\\-\\-', '```\n---\n```', '- ```\n  ---\n  ```', '&#74;T_SYNC_RULE']) {
    assert.ok(!cardBody(raw).blocks.some(block => block.type === 'rule'));
    assert.ok(sameBlocks(cardBody(bodyMarkdown(cardBody(raw).blocks)).blocks, cardBody(raw).blocks));
  }
  const md = appendMarkdown('Human\n\n---', issue), adf = appendAdf(doc(p('Human'), {type: 'rule'}), card);
  assert.equal(cardBody(md).blocks.at(-1)!.type, 'rule'); assert.equal(issueBody(adf).blocks.at(-1)!.type, 'rule');
  for (const first of [{type: 'text', text: 'JT_'}, {type: 'emoji', attrs: {text: 'JT_'}}]) {
    const body = issueBody(doc({type: 'paragraph', content: [first, {type: 'text', text: 'SYNC_RULE'}]}));
    assert.equal(body.blocks[0].type, 'paragraph'); assert.equal(bodyMarkdown(body.blocks), 'JT_SYNC_RULE');
  }
});
test('Empty whitespace and invisible link titles are ignored and never emitted or held', () => {
  const plain = cardBody('[stays](http://stays.xxx)').blocks;
  for (const title of ['', ' \t', '\u200c', '\u200b\ufeff\u2060\ufe0f']) {
    for (const quoted of ['"' + title + '"', "'" + title + "'", '(' + title + ')']) {
      const body = cardBody('[stays](http://stays.xxx ' + quoted + ')');
      assert.deepEqual(body.loss, []); assert.ok(sameBlocks(body.blocks, plain));
      assert.doesNotMatch(JSON.stringify(bodyAdf(body.blocks)), /"title"/);
    }
    const adf = doc({type: 'paragraph', content: [{type: 'text', text: 'stays', marks: [{type: 'link', attrs: {href: 'http://stays.xxx', title}}]}]});
    const jira = issueBody(adf); assert.deepEqual(jira.loss, []); assert.ok(sameBlocks(jira.blocks, plain));
    assert.equal(descriptionHold({kind: 'write', target: 'jira', value: plain}, cardBody('edited'), jira), undefined);
  }
});
test('Title normalisation leaves code escaped links authored titles and balanced URL targets intact', () => {
  for (const raw of ['`[stays](http://stays.xxx "\u200c")`', '\\[stays](http://stays.xxx "\u200c")', '[stays](http://stays.xxx) "\u200c")']) {
    assert.ok(JSON.stringify(cardBody(raw).blocks).includes('\u200c'));
  }
  const url = 'https://example.invalid/Function_(API)';
  const adf = bodyAdf(cardBody('Before\r\n\r\n[API](' + url + ' "\u200c")').blocks);
  assert.equal(adf.content.at(-1)!.content![0].marks![0].attrs!.href, url);
  const authored = issueBody(doc({type: 'paragraph', content: [{type: 'text', text: 'API', marks: [{type: 'link', attrs: {href: url, title: 'A real title'}}]}]}));
  assert.ok(authored.loss.length);
});

// When a person saves a card description in Trello's editor, it adds a zero-width title to the footer link;
// the engine must keep recognising it as its own footer instead of holding it as damaged.
test('The footer link with the title Trello\'s editor adds stays the engine\'s footer; another title does not', () => {
  const files = [{name: 'a [b].pdf', url: 'https://example.atlassian.net/rest/api/3/attachment/content/1'}];
  for (const own of [appendMarkdown('Danke+Grüße', issue), appendMarkdown('Danke+Grüße', issue, files)]) {
    const saved = own.replace(/(\]\([^)\n]+?)\)/g, '$1 "\u200c")').replace('Danke+Grüße', 'Danke+Grüße (edited)');
    assert.notEqual(saved, own.replace('Danke+Grüße', 'Danke+Grüße (edited)'), 'the title is in the fixture');
    assert.deepEqual(parseMarkdown(saved), [{provider: 'jira', id: '123', url: issue.url, owned: true}]);
    assert.equal(markdownBody(saved).trim(), 'Danke+Grüße (edited)');
    assert.deepEqual(cardBody(saved).blocks, cardBody('Danke+Grüße (edited)').blocks);
    // The engine's next footer write is its own form again, body untouched.
    assert.equal(appendMarkdown(saved, issue, own === saved ? [] : undefined), own.replace('Danke+Grüße', 'Danke+Grüße (edited)'));
  }
  const own = appendMarkdown('body', issue);
  for (const title of ['"Jira"', '"\u200b"', "'\u200c'"]) {
    const changed = own.replace(/\)\n$/, ` ${title})\n`);
    assert.deepEqual(parseMarkdown(changed), [], title);
    assert.throws(() => markdownBody(changed), /Owned Markdown footer is damaged/, title);
  }
});
