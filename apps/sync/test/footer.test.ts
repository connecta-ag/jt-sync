import assert from 'node:assert/strict';
import test from 'node:test';
import { appendAdf, appendMarkdown, parseAdf, parseMarkdown, type Adf, type Link } from '../footer.ts';

const issue: Link = {provider: 'jira', id: '123', url: 'https://example.atlassian.net/browse/DEMO-1'};
const card: Link = {provider: 'trello', id: 'aaaaaaaaaaaaaaaaaaaaaaaa', url: 'https://trello.com/c/abcdefgh/1-human-slug'};
test('Markdown append preserves every byte of human text and exposes a recoverable origin marker', () => {
  for (const body of ['', 'human\n', '\r\nhuman  \n\n', '## Title\n\n[human](https://example.invalid)']) {
    const rendered = appendMarkdown(body, issue);
    assert.ok(rendered.startsWith(body + (body ? '\n\n' : '')));
    assert.deepEqual(parseMarkdown(rendered), [{provider: 'jira', id: issue.id, url: issue.url, owned: true}]);
    assert.equal(appendMarkdown(rendered, issue), rendered);
  }
});
test('Replacing the trailing owned Markdown footer preserves the text above and unmarked legacy lines', () => {
  const legacy = '┆Card is synchronized with this [Jira Task](https://example.atlassian.net/browse/DEMO-140)\n';
  const raw = appendMarkdown(legacy, issue) + '\n';
  const changed = appendMarkdown(raw, {...issue, url: 'https://example.atlassian.net/browse/DEMO-2'});
  assert.ok(changed.startsWith(legacy));
  assert.equal(parseMarkdown(changed).filter(link => !link.owned).length, 1);
  assert.equal(parseMarkdown(changed).find(link => link.owned)?.url, 'https://example.atlassian.net/browse/DEMO-2');
  // Text below a footer makes that line human text; the engine's footer goes to the end.
  const below = appendMarkdown('Human above', issue) + '\nHuman below\n';
  assert.equal(appendMarkdown(below, issue), below + '\n\n' + appendMarkdown('', issue));
});
test('ADF append and replacement preserve rich nodes, attributes, marks and unknown content exactly', () => {
  const body: Adf = {type: 'doc', version: 1, custom: {keep: true}, content: [
    {type: 'heading', attrs: {level: 2}, content: [{type: 'text', text: 'Human', marks: [{type: 'strong'}]}]},
    {type: 'extension', attrs: {extensionType: 'unknown', parameters: {nested: [1, 2]}}}
  ]};
  const before = structuredClone(body);
  const rendered = appendAdf(body, card);
  assert.deepEqual(body, before);
  assert.deepEqual(rendered.content.slice(0, body.content.length), body.content);
  assert.deepEqual(rendered.custom, body.custom);
  assert.deepEqual(parseAdf(rendered), [{provider: 'trello', id: card.id, url: 'https://trello.com/c/abcdefgh', owned: true}]);
  assert.deepEqual(appendAdf(rendered, card), rendered);
  const replaced = appendAdf(rendered, {...card, url: 'https://trello.com/c/newShort'});
  assert.deepEqual(replaced.content.slice(0, 2), body.content);
  assert.equal(replaced.content.length, 4);
  // A paragraph below the footer makes it human text; a new footer goes to the end.
  const below = {...rendered, content: [...rendered.content, {type: 'paragraph', content: [{type: 'text', text: 'Below'}]}]};
  const after = appendAdf(below, card);
  assert.deepEqual(after.content.slice(0, below.content.length), below.content);
  assert.equal(parseAdf(after).filter(link => link.owned).length, 1);
});
test('Legacy ADF footer parsing recognises the record link without claiming attachment lines', () => {
  const raw: Adf = {type: 'doc', version: 1, content: [{type: 'paragraph', content: [
    {type: 'text', text: '┆Issue is synchronized with a '},
    {type: 'text', text: 'Trello card', marks: [{type: 'link', attrs: {href: 'https://trello.com/c/AbCd1234'}}]},
    {type: 'hardBreak'}, {type: 'text', text: '┆Attachments: keep'}
  ]}]};
  assert.equal(parseAdf(raw)[0].owned, false);
  assert.deepEqual(appendAdf(raw, card).content[0], raw.content[0]);
});
test('Legacy parsing recognises other project keys read-only for later adoption', () => {
  assert.deepEqual(parseMarkdown('┆Card is synchronized with this [Jira Task](https://example.atlassian.net/browse/ACME-400)\n'), [
    {provider: 'jira', url: 'https://example.atlassian.net/browse/ACME-400', owned: false}
  ]);
});
test('Ambiguous or damaged owned footer blocks are held rather than overwritten', () => {
  const line = appendMarkdown('', issue);
  const twice = line + '\n' + line;
  assert.equal(appendMarkdown(twice, issue), twice, 'Only the trailing block is the footer');
  assert.throws(() => appendMarkdown(line.replace('Jira Task', 'Human link'), issue), /damaged/);
  const adf = appendAdf(null, card);
  adf.content.at(-1)!.content!.push({type: 'hardBreak'}, {type: 'text', text: 'Human addition'});
  assert.throws(() => appendAdf(adf, card), /damaged/);
});
test('FT1 review fix 6: a node a person added to the footer paragraph holds the footer instead of removing it', () => {
  const adf = appendAdf(null, card);
  adf.content.at(-1)!.content!.push({type: 'mention', attrs: {id: 'human-account', text: '@Human'}});
  assert.equal(parseAdf(adf).some(link => link.owned), false);
  assert.throws(() => appendAdf(adf, card), /damaged/);
  const emoji = appendAdf(null, card);
  emoji.content.at(-1)!.content!.splice(1, 0, {type: 'emoji', attrs: {shortName: ':smile:'}});
  assert.throws(() => appendAdf(emoji, card), /damaged/);
});
