import assert from 'node:assert/strict';
import test from 'node:test';
import { bodyAdf, bodyMarkdown, cardBody, descriptionHold, issueBody } from '../fields/description.ts';
import { appendMarkdown, markdownBody, parseMarkdown, type Adf } from '../footer.ts';

const doc = (href: string, title?: string): Adf => ({type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text: href, marks: [{type: 'link', attrs: {href, ...(title ? {title} : {})}}]}]}, {type: 'paragraph', content: [{type: 'text', text: 'Old note'}]}]});

test('B1: authored Jira link titles hold a later body write instead of being silently removed', () => {
  const title = 'Use the signed contract, not the draft';
  const jira = issueBody(doc('https://example.invalid/contract', title));
  assert.ok(jira.loss.some(loss => loss.location.endsWith('.attrs.title')));
  const trello = cardBody(bodyMarkdown(jira.blocks).replace('Old note', 'New note'));
  assert.match(descriptionHold({kind: 'write', target: 'jira', value: trello.blocks}, trello, jira)!, /Held: writing would replace Jira/);
});

test('B2: trailing footer look-alikes inside closed or unclosed code fences stay human text', () => {
  const link = {provider: 'jira' as const, id: '1', url: 'https://example.atlassian.net/browse/DEMO-1'};
  const example = appendMarkdown('', {...link, id: '777', url: 'https://example.atlassian.net/browse/DEMO-777'}).trim();
  for (const fence of ['```text', '~~~text', '   ````text']) for (const blank of ['', '\n']) {
    const raw = `Example:\n\n${fence}\n${blank}${example}`;
    assert.equal(markdownBody(raw), raw);
    assert.deepEqual(parseMarkdown(raw), []);
    assert.throws(() => appendMarkdown(raw, link), /unclosed code fence/, 'Repair holds without changing the example');
  }
  const closed = `\`\`\`text\n${example}\n\`\`\``;
  assert.equal(markdownBody(closed), closed);
  const normal = appendMarkdown(closed, link);
  assert.equal(parseMarkdown(normal).length, 1);
});

test('B3: bare URL round trips keep balanced parentheses in the full Jira hyperlink target', () => {
  const url = 'https://example.invalid/docs/Function_(API)';
  const fromJira = bodyMarkdown(issueBody(doc(url)).blocks).replace('Old note', 'New note');
  const back = bodyAdf(cardBody(fromJira).blocks);
  assert.equal(back.content[0].content![0].marks!.find(mark => mark.type === 'link')!.attrs!.href, url);
  const punctuated = bodyAdf(cardBody(`(${url}).`).blocks).content[0].content!;
  assert.equal(punctuated.find(node => node.marks?.some(mark => mark.type === 'link'))!.marks![0].attrs!.href, url);
  assert.equal(punctuated.map(node => node.text ?? '').join(''), `(${url}).`);
});
