import assert from 'node:assert/strict';
import test from 'node:test';
import { bodyAdf, bodyMarkdown, cardBody, descriptionHold, issueBody, sameBlocks } from '../fields/description.ts';
import { threeWay } from '../field-sync.ts';
import { appendAdf, appendMarkdown, type Adf, type Link } from '../footer.ts';

const issue: Link = {provider: 'jira', id: '123', url: 'https://example.atlassian.net/browse/DEMO-1'};
const card: Link = {provider: 'trello', id: 'aaaaaaaaaaaaaaaaaaaaaaaa', url: 'https://trello.com/c/abcdefgh'};
const rich = '## Rich heading\n\nSome **bold** text with a [link](https://example.com/page) and `inline code`.\n\n- First item\n  - Nested item\n- Second item\n';
const table: Adf = {type: 'doc', version: 1, content: [{type: 'table', attrs: {layout: 'default'}, content: [
  {type: 'tableRow', content: [{type: 'tableHeader', content: [{type: 'paragraph', content: [{type: 'text', text: 'Name'}]}]}, {type: 'tableHeader', content: [{type: 'paragraph', content: [{type: 'text', text: 'Value'}]}]}]},
  {type: 'tableRow', content: [{type: 'tableCell', content: [{type: 'paragraph', content: [{type: 'text', text: 'alpha'}]}]}, {type: 'tableCell', content: [{type: 'paragraph', content: [{type: 'text', text: '1'}]}]}]}]}]};

test('The body excludes the footer on both sides, and a footer change is no body change', () => {
  const withFooter = cardBody(appendMarkdown(rich, issue)), moved = cardBody(appendMarkdown(rich, {...issue, url: 'https://example.atlassian.net/browse/DEMO-2'}));
  assert.ok(sameBlocks(withFooter.blocks, cardBody(rich).blocks));
  assert.ok(sameBlocks(withFooter.blocks, moved.blocks));
  const adf = appendAdf(bodyAdf(withFooter.blocks), card);
  assert.ok(sameBlocks(issueBody(adf).blocks, withFooter.blocks));
  assert.ok(sameBlocks(issueBody(appendAdf(adf, {...card, url: 'https://trello.com/c/other'})).blocks, withFooter.blocks));
  assert.deepEqual(cardBody(appendMarkdown('', issue)).blocks, []);
  assert.deepEqual(issueBody(appendAdf(null, card)).blocks, []);
});

test('Canonical comparison ignores re-serialisation, and the rich content survives both directions', () => {
  assert.ok(sameBlocks(cardBody('* one\n* two\n\n\n').blocks, cardBody('- one\n- two').blocks));
  const blocks = cardBody(rich).blocks;
  assert.equal(cardBody(rich).loss.length, 0);
  assert.ok(sameBlocks(issueBody(bodyAdf(blocks)).blocks, blocks));
  assert.ok(sameBlocks(cardBody(bodyMarkdown(issueBody(bodyAdf(blocks)).blocks)).blocks, blocks));
});

test('A Jira table reaches the card as readable rows and is reported as a loss', () => {
  const body = issueBody(table);
  assert.equal(body.loss[0].node, 'table');
  assert.equal(bodyMarkdown(body.blocks), 'Name | Value\nalpha | 1');
  assert.deepEqual(cardBody(bodyMarkdown(body.blocks)).loss, [], 'Pipes in card text are no loss');
  assert.ok(sameBlocks(cardBody(bodyMarkdown(body.blocks)).blocks, body.blocks));
});

test('Hold rule: a write over a side with converter loss is held, the other direction continues', () => {
  const t = cardBody('edited on the card'), j = issueBody(table), base = issueBody(table).blocks;
  const toJira = threeWay(base, {value: t.blocks, updatedAt: '2026-11-13T12:00:00Z'}, {value: j.blocks, updatedAt: '2026-11-13T11:00:00Z'}, sameBlocks);
  assert.match(descriptionHold(toJira, t, j)!, /Jira content the converter cannot carry/);
  const toTrello = threeWay(t.blocks, {value: t.blocks, updatedAt: '2026-11-13T12:00:00Z'}, {value: j.blocks, updatedAt: '2026-11-13T13:00:00Z'}, sameBlocks);
  assert.equal(toTrello.kind === 'write' && toTrello.target, 'trello');
  assert.equal(descriptionHold(toTrello, t, j), undefined);
});

test('Plain text never becomes a Jira mention', () => {
  assert.doesNotMatch(JSON.stringify(bodyAdf(cardBody('@Human please check [@Other](https://example.com)').blocks)), /"mention"/);
});

const t = (text: string, marks?: {type: string; attrs?: Record<string, unknown>}[]) => ({type: 'text', text, ...(marks ? {marks} : {})});
const doc = (...content: Adf['content']): Adf => ({type: 'doc', version: 1, content});
test('Loss classes: formatting without content is dropped silently and never holds', () => {
  const body = issueBody(doc(
    {type: 'paragraph', attrs: {localId: 'p1'}, marks: [{type: 'alignment', attrs: {align: 'center'}}], content: [
      t('red', [{type: 'textColor', attrs: {color: '#ff0000'}}]), t(' under', [{type: 'underline'}]), {type: 'hardBreak', attrs: {text: '\n'}},
      t('x', [{type: 'subsup', attrs: {type: 'sup'}}]), t(' bg', [{type: 'backgroundColor', attrs: {color: '#eee'}}]), t(' old', [{type: 'strike'}]),
      {type: 'emoji', attrs: {shortName: ':smile:', id: '1f604', text: '😄'}}]},
    {type: 'bulletList', attrs: {localId: 'l1'}, content: [{type: 'listItem', attrs: {localId: 'i1'}, content: [{type: 'paragraph', content: [t('item')]}]}]}));
  assert.deepEqual(body.loss, []);
  assert.equal(bodyMarkdown(body.blocks), 'red under\nx bg old😄\n\n- item');
});
test('Loss classes: structure and unknown content holds', () => {
  const structure: Adf['content'] = [
    {type: 'paragraph', content: [{type: 'mention', attrs: {id: 'a', text: '@Person'}}]},
    {type: 'paragraph', content: [{type: 'status', attrs: {text: 'DONE', color: 'green'}}]},
    {type: 'paragraph', content: [{type: 'date', attrs: {timestamp: '1700000000000'}}]},
    {type: 'paragraph', content: [{type: 'emoji', attrs: {shortName: ':custom:', id: 'x'}}]},
    {type: 'panel', attrs: {panelType: 'info'}, content: [{type: 'paragraph', content: [t('note')]}]},
    {type: 'expand', attrs: {title: 'More'}, content: [{type: 'paragraph', content: [t('hidden')]}]},
    {type: 'mediaSingle', content: [{type: 'media', attrs: {id: 'm', type: 'file', collection: 'c'}}]},
    {type: 'taskList', attrs: {localId: 't'}, content: [{type: 'taskItem', attrs: {localId: 'ti', state: 'TODO'}, content: [t('task')]}]},
    {type: 'inlineCard', attrs: {}}, {type: 'somethingNew'}
  ];
  for (const node of structure) assert.ok(issueBody(doc(node)).loss.length > 0, node.type + ' ' + JSON.stringify(node.content?.[0]?.type ?? ''));
});
test('Trello text the writer reproduces is no loss; text it would change still holds', () => {
  assert.deepEqual(cardBody('| a | b |\n|---|---|\n| 1 | 2 |\n\n> quoted\n\n~~gone~~ and a|b').loss, []);
  assert.ok(cardBody('*a **b* c**').loss.length > 0);
});
