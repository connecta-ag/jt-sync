import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { attribution, commentCopy } from '../comments.ts';
import { adfAttachments, appendMarkdown, canonicalUrl, markdownAttachments, parseAdf, parseMarkdown, type Adf } from '../footer.ts';
import { bodyAdf, cardBody, issueBody, sameBlocks } from '../fields/description.ts';
import type { Pair } from '../store.ts';
import { LiveHarness, sent, waitFor } from './harness.ts';

const plain = (value: unknown): string => typeof value === 'string' ? value : value && typeof value === 'object' ? ((value as {type?: string}).type === 'text' ? (value as {text: string}).text : ((value as {content?: unknown[]}).content ?? []).map(plain).join('\n')) : '';

test('FT4 comments, copy once, attachment links and smart links against the running lab engine', {timeout: 1_800_000}, async t => {
  const lab = new LiveHarness([], {sync: true, pollIntervalMs: 3000});
  t.after(() => lab.finish());
  lab.config.users = []; // People and the delayed member Automation are covered by FT3.
  for (const reason of Object.values(lab.runtime.missing)) assert.fail(reason);
  const jira = lab.driver.jira!, trello = lab.driver.trello!;
  const person = {jira: await jira.account(), trello: await trello.account()};
  const read = async (pair: Pair) => ({pair, card: await trello.card(pair.card_id), issue: await jira.issue(pair.issue_id)});
  async function ready(provider: 'jira' | 'trello', id: string) {
    const value = await waitFor(async () => {
      lab.assertHealthy();
      assert.equal(lab.store.pauseReason(lab.config.flow), undefined);
      const pair = lab.store.pairs(lab.config.flow).find(pair => provider === 'trello' ? pair.card_id === id : pair.issue_id === id);
      return pair ? await read(pair) : undefined;
    }, v => !!v && parseMarkdown(v.card.desc).some(link => link.owned && link.id === v.issue.id) && parseAdf(v.issue.fields.description).some(link => link.owned && link.id === v.card.id)
      && !!lab.store.baseline(v.pair.id, 'people') && sameBlocks(cardBody(v.card.desc).blocks, issueBody(v.issue.fields.description).blocks), {message: 'New pair did not settle within 90 seconds'});
    return value!;
  }
  await lab.start();
  let example!: Awaited<ReturnType<typeof read>>;
  let formatted!: Awaited<ReturnType<typeof read>>;
  await t.test('Comments on both sides appear once with attribution and do not come back, even by the engine account', async () => {
    const record = await lab.createCard('comments example', 'Human text stays.');
    example = await ready('trello', record.id);
    const fromCard = `Card comment ${lab.runId} @ft4plain`, fromIssue = `Issue comment ${lab.runId} @ft4plain`;
    sent(await trello.addComment(example.card.id, fromCard));
    await waitFor(() => jira.comments(example.issue.id), comments => comments.some(comment => plain(comment.body).startsWith(attribution(person.trello.fullName, 'trello')) && plain(comment.body).includes(fromCard)));
    await lab.assertNoWritesForTwoCycles(example.pair);
    assert.equal((await jira.comments(example.issue.id)).length, 1);
    assert.equal((await trello.comments(example.card.id)).length, 1);
    const issueComment = bodyAdf(cardBody(fromIssue).blocks);
    sent(await jira.addComment(example.issue.id, issueComment));
    const expected = commentCopy('jira', person.jira.displayName, issueComment).markdown;
    await waitFor(() => trello.comments(example.card.id), comments => comments.some(comment => comment.data.text === expected));
    await lab.assertNoWritesForTwoCycles(example.pair);
    assert.equal((await jira.comments(example.issue.id)).length, 2);
    assert.equal((await trello.comments(example.card.id)).length, 2);
    const status = lab.store.status(lab.config.flow) as {pairs: {id: number; copiedComments: number; commentHold: string | null}[]};
    assert.equal(status.pairs.find(pair => pair.id === example.pair.id)!.copiedComments, 2);
    assert.equal(status.pairs.find(pair => pair.id === example.pair.id)!.commentHold, null);
  });
  await t.test('Formatting, a list, a link and a plain Trello @name arrive readable without a Jira mention', async () => {
    const record = await lab.createCard('formatted comments');
    formatted = await ready('trello', record.id);
    sent(await trello.addComment(formatted.card.id, '**Bold text**\n\n- First item\n- [Board link](https://trello.com/b/AbCd1234) and @ft4plain'));
    const comments = await waitFor(() => jira.comments(formatted.issue.id), comments => comments.length === 1);
    assert.match(plain(comments[0].body), /Bold text/);
    assert.match(plain(comments[0].body), /First item/);
    assert.match(plain(comments[0].body), /@ft4plain/);
    assert.match(JSON.stringify(comments[0].body), /"strong"/);
    assert.match(JSON.stringify(comments[0].body), /"bulletList"/);
    assert.doesNotMatch(JSON.stringify(comments[0].body), /"mention"/);
    await lab.assertNoWritesForTwoCycles(formatted.pair);
  });
  await t.test('Comments made before pairing are not imported in either direction', async () => {
    await lab.stop();
    const card = await lab.createCard('pre-pair card'), issue = await lab.createIssue('pre-pair issue');
    sent(await trello.addComment(card.id, `Before pair ${lab.runId} @ft4plain`));
    sent(await jira.addComment(issue.id, bodyAdf(cardBody(`Before pair ${lab.runId} @ft4plain`).blocks)));
    await lab.restart();
    const a = await ready('trello', card.id), b = await ready('jira', issue.id);
    await Promise.all([lab.assertNoWritesForTwoCycles(a.pair), lab.assertNoWritesForTwoCycles(b.pair)]);
    assert.equal((await jira.comments(a.issue.id)).length, 0);
    assert.equal((await trello.comments(b.card.id)).length, 0);
  });
  await t.test('A Jira comment restricted to a project role is not copied', async () => {
    const roles = await jira.roles();
    const role = Object.keys(roles).find(name => /administrator/i.test(name)) ?? Object.keys(roles)[0];
    assert.ok(role, 'A project role is required');
    const restricted = sent(await jira.addComment(formatted.issue.id, bodyAdf(cardBody(`Restricted ${lab.runId}`).blocks), undefined, {type: 'role', value: role}));
    assert.ok(restricted.visibility, 'Provider must confirm the restriction');
    await lab.assertNoWritesForTwoCycles(formatted.pair);
    assert.equal((await trello.comments(formatted.card.id)).length, 1);
    assert.equal(lab.store.commentLinks(formatted.pair.id).length, 1);
  });
  await t.test('After a lost answer and restart the existing comment is adopted with no second copy', async () => {
    await lab.stop();
    const intent = lab.store.commentIntents(example.pair.id).find(intent => intent.origin_provider === 'trello')!;
    const db = new DatabaseSync(lab.config.stateFile);
    try {
      db.exec('BEGIN IMMEDIATE');
      db.prepare("UPDATE comment_intents SET status='unknown' WHERE id=?").run(intent.id);
      db.prepare('DELETE FROM comment_links WHERE pair_id=? AND origin_provider=? AND origin_id=?').run(intent.pair_id, intent.origin_provider, intent.origin_id);
      db.exec('COMMIT');
    } finally { db.close(); }
    const before = lab.store.latestWriteId();
    await lab.restart();
    await waitFor(async () => lab.store.commentLinks(example.pair.id).length, n => n === 2);
    await lab.assertNoWritesForTwoCycles(example.pair);
    assert.equal(lab.store.latestWriteId(), before, 'Recovery sends no provider write');
    assert.equal((await jira.comments(example.issue.id)).length, 2);
    assert.equal((await trello.comments(example.card.id)).length, 2);
  });
  await t.test('Files on each side become authenticated footer links, and a second attachment adds a second line', async () => {
    example = await read(example.pair);
    const cardBodyBefore = cardBody(example.card.desc).blocks, issueBodyBefore = issueBody(example.issue.fields.description).blocks;
    const cardFile = sent(await trello.attachFile(example.card.id, `ft4-${lab.runId}-card.txt`, 'Harmless FT4 lab test.\n'));
    const [issueFile] = sent(await jira.attachFile(example.issue.id, `ft4-${lab.runId}-issue.txt`, 'Harmless FT4 lab test.\n'));
    await waitFor(async () => read(example.pair), v => adfAttachments(v.issue.fields.description).some(file => file.name === cardFile.name && file.url === cardFile.url)
      && markdownAttachments(v.card.desc).some(file => file.name === issueFile.filename && file.url === `${lab.config.jira.site}/rest/api/3/attachment/content/${issueFile.id}`));
    await lab.assertNoWritesForTwoCycles(example.pair);
    example = await read(example.pair);
    assert.ok(sameBlocks(cardBody(example.card.desc).blocks, cardBodyBefore));
    assert.ok(sameBlocks(issueBody(example.issue.fields.description).blocks, issueBodyBefore));
    assert.equal(parseMarkdown(example.card.desc)[0].id, example.issue.id);
    assert.equal(parseAdf(example.issue.fields.description)[0].id, example.card.id);
    sent(await trello.attachLink(formatted.card.id, `ft4-${lab.runId}-one`, 'https://trello.com/b/AbCd1234'));
    await waitFor(() => jira.issue(formatted.issue.id), issue => adfAttachments(issue.fields.description).filter(row => !row.field).length === 1);
    await lab.assertNoWritesForTwoCycles(formatted.pair);
    sent(await trello.attachFile(formatted.card.id, `ft4-${lab.runId}-two.txt`, 'Second harmless attachment.\n'));
    await waitFor(() => jira.issue(formatted.issue.id), issue => adfAttachments(issue.fields.description).filter(row => !row.field).length === 2);
    await lab.assertNoWritesForTwoCycles(formatted.pair);
    assert.ok(lab.store.writesAfter(0, example.pair.id).some(row => row.field === 'footer'));
  });
  await t.test('A Jira smart link becomes a plain URL and a later card body edit reaches Jira without a hold', async () => {
    const url = 'https://trello.com/b/AbCd1234';
    const smart: Adf = {type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text: 'Read '}, {type: 'inlineCard', attrs: {url}}]}]};
    const record = await lab.createIssue('smart link', smart);
    const value = await ready('jira', record.id);
    assert.ok(value.card.desc.includes(url));
    assert.doesNotMatch(value.card.desc, /omitted/);
    await lab.assertNoWritesForTwoCycles(value.pair);
    sent(await trello.setDescription(value.card.id, appendMarkdown('Edited after the smart link.', {provider: 'jira', id: value.issue.id, url: jira.url(value.issue.key)})));
    await waitFor(() => jira.issue(value.issue.id), issue => sameBlocks(issueBody(issue.fields.description).blocks, cardBody('Edited after the smart link.').blocks));
    await lab.assertNoWritesForTwoCycles(value.pair);
    assert.ok(!(lab.store.heldFields() as {field: string; record_id?: string}[]).some(row => row.field === 'description' && row.record_id === value.issue.id));
  });
  // Exactly this pair is retained only on the final successful cumulative run.
  if (process.env.JT_SYNC_KEEP_FT4_EXAMPLE === '1') {
    const todo = lab.config.status.lists.find(list => list.name === 'To Do')!.listId;
    sent(await trello.move(example.card.id, todo));
    await waitFor(() => jira.issue(example.issue.id), issue => issue.fields.status.id === '10000');
    await lab.assertNoWritesForTwoCycles(example.pair);
    lab.keep(example.card.id, example.issue.id, {card: canonicalUrl(example.card.url), issue: jira.url(example.issue.key)});
  }
});
