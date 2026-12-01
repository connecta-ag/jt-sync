import assert from 'node:assert/strict';
import test from 'node:test';
import { attribution, commentCopy, eligibleComment, matchesCopy, noMentions } from '../comments.ts';
import { attachmentLinks } from '../attachments.ts';
import { decideCreate } from '../create-once.ts';
import { adfAttachments, adfBody, appendAdf, appendMarkdown, markdownAttachments, markdownBody, type Adf, type Link } from '../footer.ts';
import { bodyMarkdown, issueBody } from '../fields/description.ts';
import type { CommentIntent, CommentLink, Pair } from '../store.ts';

const pair: Pair = {id: 1, flow: 'lab', card_id: 'card', issue_id: 'issue', created_at: 1000};
const links: CommentLink[] = [{pair_id: 1, origin_provider: 'trello', origin_id: 'human', destination_id: 'copy'}];
test('Comment eligibility is after pairing, unrestricted, and based on stored ids in both directions', () => {
  assert.equal(eligibleComment(pair, 'trello', 'older', new Date(999).toISOString(), links, false, pair.created_at), false);
  assert.equal(eligibleComment(pair, 'trello', 'equal', new Date(1000).toISOString(), links, false, pair.created_at), false);
  assert.equal(eligibleComment(pair, 'trello', 'human', new Date(1001).toISOString(), links, false, pair.created_at), false);
  assert.equal(eligibleComment(pair, 'jira', 'copy', new Date(1001).toISOString(), links, false, pair.created_at), false);
  assert.equal(eligibleComment(pair, 'jira', 'private', new Date(1001).toISOString(), links, true, pair.created_at), false);
  assert.equal(eligibleComment(pair, 'jira', 'new-by-same-account', new Date(1001).toISOString(), links, false, pair.created_at), true);
});
test('Comment conversion keeps attribution, lists and links and emits text instead of mentions', () => {
  assert.equal(attribution('A\nPerson', 'trello'), 'A Person on Trello:');
  const fromCard = commentCopy('trello', 'A Person', '**Bold**\n\n- List with [link](https://trello.com/b/AbCd1234) and @plain');
  assert.equal(fromCard.adf.content[0].content![0].text, 'A Person on Trello:');
  assert.match(JSON.stringify(fromCard.adf), /strong/);
  assert.doesNotMatch(JSON.stringify(fromCard.adf), /"mention"/);
  const fromIssue = commentCopy('jira', 'Other', {type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'mention', attrs: {id: 'person', text: '@Display Name'}}]}]});
  assert.equal(fromIssue.markdown, 'Other on Jira:\n\n\\@Display Name');
});
test('A lost comment answer is adopted only by exact body, account and intent time, never resent blindly', () => {
  const copy = commentCopy('trello', 'Person', 'Text');
  const intent: CommentIntent = {id: 'intent', pair_id: 1, origin_provider: 'trello', origin_id: 'source', status: 'unknown', created_at: 2000, payload: JSON.stringify(copy)};
  assert.equal(matchesCopy(intent, copy.adf, 'engine', 'engine', new Date(2000).toISOString()), true);
  assert.equal(matchesCopy(intent, {version: 1, content: copy.adf.content, type: 'doc'}, 'engine', 'engine', new Date(2000).toISOString()), true);
  assert.equal(matchesCopy(intent, copy.adf, 'person', 'engine', new Date(2001).toISOString()), false);
  assert.equal(matchesCopy(intent, copy.adf, 'engine', 'engine', new Date(1999).toISOString()), false);
  assert.equal(matchesCopy(intent, {...copy.adf, content: []}, 'engine', 'engine', new Date(2001).toISOString()), false);
  assert.equal(decideCreate('unknown', 0), 'wait');
  assert.equal(decideCreate('unknown', 1), 'adopt');
  assert.equal(decideCreate('unknown', 2), 'hold');
  assert.equal(decideCreate('complete', 0), 'wait');
});
const issue: Link = {provider: 'jira', id: '1', url: 'https://example.atlassian.net/browse/DEMO-1'};
const card: Link = {provider: 'trello', id: 'a'.repeat(24), url: 'https://trello.com/c/test1'};
const files = [{name: 'a [file].txt', url: 'https://trello.com/1/cards/a/attachments/b/download/a.txt'}, {name: 'issue.txt', url: 'https://example.atlassian.net/rest/api/3/attachment/content/123'}];
test('Footer attachment lines add and remove without changing human bytes, ADF nodes or the counterpart', () => {
  const human = '## Keep  my text\n\n';
  const md = appendMarkdown(human, issue, files), adf = appendAdf({type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text: 'Human'}]}]}, card, files);
  assert.deepEqual(markdownAttachments(md), files);
  assert.deepEqual(adfAttachments(adf), files);
  const uncoloured = structuredClone(adf);
  for (const node of uncoloured.content.at(-1)!.content!) if (node.marks) node.marks = node.marks.filter(mark => mark.type !== 'textColor');
  assert.deepEqual(adfAttachments(uncoloured), files, 'The counterpart stays a counterpart when its colour mark is absent');
  assert.equal(markdownBody(md), markdownBody(appendMarkdown(human, issue)));
  assert.deepEqual(adfBody(adf).content, [{type: 'paragraph', content: [{type: 'text', text: 'Human'}]}]);
  assert.equal(appendMarkdown(md, issue), md);
  assert.deepEqual(appendAdf(adf, card), adf);
  assert.equal(appendMarkdown(md, issue, []), appendMarkdown(human, issue));
  assert.deepEqual(adfAttachments(appendAdf(adf, card, [files[1]])), [files[1]]);
  assert.deepEqual(markdownAttachments(appendMarkdown(md, issue, [files[0]])), [files[0]]);
});
test('A person editing or deleting a line inside the owned footer holds it', () => {
  const md = appendMarkdown('Human', issue, files), adf = appendAdf(null, card, files);
  assert.throws(() => appendMarkdown(md.replace('issue.txt', 'Human text'), issue), /damaged/);
  assert.throws(() => appendMarkdown(md.split('\n').filter(line => !line.includes('issue.txt')).join('\n'), issue), /damaged/);
  adf.content.at(-1)!.content!.at(-1)!.text = 'Human text';
  assert.throws(() => appendAdf(adf, card), /damaged/);
});
test('Attachment links exclude counterparts and refuse credentials and temporary download URLs', () => {
  assert.deepEqual(attachmentLinks([{name: 'Counterpart', url: issue.url}, files[0]], issue.url), [files[0]]);
  for (const url of ['https://trello.com/file?token=secret', 'https://trello.com/file?X-Amz-Signature=secret', 'https://trello.com/file?sig=secret', 'https://user:secret@trello.com/file']) assert.throws(() => attachmentLinks([{name: 'unsafe', url}], issue.url), /unsafe/);
});
test('All Jira smart link nodes with URLs are ordinary readable links with no structural loss', () => {
  const url = 'https://trello.com/b/AbCd1234';
  const doc: Adf = {type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'inlineCard', attrs: {url}}]}, {type: 'blockCard', attrs: {url}}, {type: 'embedCard', attrs: {url, layout: 'center'}}]};
  const body = issueBody(doc);
  assert.deepEqual(body.loss, []);
  assert.equal(bodyMarkdown(body.blocks), [url, url, url].join('\n\n'));
});

test('Card comment mentions are escaped while code and URL bytes stay readable', () => {
  assert.equal(noMentions('@person and `@code` and https://trello.com/path/@user'), '\\@person and `@code` and https://trello.com/path/@user');
  assert.equal(noMentions('Already \\@person'), 'Already \\@person');
});
