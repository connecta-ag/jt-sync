import assert from 'node:assert/strict';
import test from 'node:test';
import { LiveHarness, waitFor, type TestRecord } from './harness.ts';

test('FT0 live lab access and engine skeleton', {timeout: 240_000}, async t => {
  const lab = new LiveHarness();
  t.after(() => lab.finish());
  for (const [provider, reason] of Object.entries(lab.runtime.missing)) {
    console.error(`${provider} live tests UNVERIFIED: ${reason}`);
    process.exitCode = 1; // A skipped provider must never make the live command green.
  }
  await lab.start();
  await t.test('Jira identity and lab metadata', {skip: lab.runtime.missing.jira}, async () => {
    assert.ok(await lab.runtime.jira!.identity());
    const project = await lab.runtime.jira!.project();
    assert.equal(project.id, lab.config.jira.projectId);
    assert.equal(project.key, 'DEMO');
    assert.ok(project.issueTypes.some(type => type.id === '10000' && type.name === 'Task'));
  });
  await t.test('Trello identity and resolved lab lists', {skip: lab.runtime.missing.trello}, async () => {
    const client = lab.runtime.trello!;
    assert.ok(await client.identity());
    const board = await client.board();
    assert.equal(board.id, lab.config.trello.boardId);
    assert.equal(board.shortLink, 'AbCd1234');
    const lists = await client.lists();
    assert.ok(lists.length);
    assert.ok(lab.config.trello.listsResolvedAt);
    for (const list of lab.config.trello.lists) {
      assert.ok(lists.some(live => live.id === list.id && live.idBoard === board.id));
    }
  });
  let card: TestRecord | undefined;
  let issue: TestRecord | undefined;
  await t.test('Create one card and read it back', {skip: lab.runtime.missing.trello}, async () => {
    card = await lab.createCard();
    const value = await waitFor(() => lab.runtime.trello!.card(card!.id), value => value.name === card!.name);
    assert.equal(value.idBoard, lab.config.trello.boardId);
    assert.equal(value.closed, false);
    // The board's member and Task owner Automation is deliberately left intact.
  });
  await t.test('Create one Task with the test label and no security level', {skip: lab.runtime.missing.jira}, async () => {
    issue = await lab.createIssue();
    const value = await waitFor(() => lab.runtime.jira!.issue(issue!.id), value => value.fields.summary === issue!.name);
    assert.equal(value.fields.project.id, lab.config.jira.projectId);
    assert.equal(value.fields.security, null);
    assert.ok(value.fields.labels?.includes('jt-sync-test'));
  });
  await t.test('Running engine reads both sides and stays quiet for two cycles', {skip: (!card || !issue) && 'Both live test records required'}, async () => {
    // This is a harness fixture pair, not FT1 automatic counterpart creation.
    const pair = lab.store.addPair(lab.config.flow, card!.id, issue!.id);
    await lab.assertNoWritesForTwoCycles(pair);
  });
  await lab.stop();
  await t.test('Archive the test card', {skip: !card && 'No card was created'}, async () => { await lab.archive(card!); });
  await t.test('Close the test issue through a transition to done', {skip: !issue && 'No issue was created'}, async () => { await lab.closeIssue(issue!); });
});
