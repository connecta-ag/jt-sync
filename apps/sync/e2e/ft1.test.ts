import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { cardTitle } from '../title.ts';
import { parseAdf, parseMarkdown, type Adf } from '../footer.ts';
import type { Pair } from '../store.ts';
import { LiveHarness, sent, waitFor } from './harness.ts';

async function ready(lab: LiveHarness, provider: 'jira' | 'trello', id: string, title: string): Promise<{pair: Pair; card: TrelloCard; issue: JiraIssue}> {
  const value = await waitFor(async () => {
    lab.assertHealthy();
    assert.equal(lab.store.pauseReason(lab.config.flow), undefined, 'Flow must not pause');
    const pair = lab.store.pairs(lab.config.flow).find(pair => provider === 'trello' ? pair.card_id === id : pair.issue_id === id);
    if (!pair) return undefined;
    const settled = lab.store.cursor<{title: string}>(lab.config.flow, `pairSettled:${pair.id}`);
    if (settled?.title !== title) return undefined;
    const card = await lab.driver.trello!.card(pair.card_id), issue = await lab.driver.jira!.issue(pair.issue_id);
    return {pair, card, issue};
  }, value => !!value && value.issue.fields.summary === title && value.card.name === cardTitle(title, value.issue.key, lab.config.titleSeparator)
    && parseMarkdown(value.card.desc).some(link => link.owned && link.id === value.issue.id)
    && parseAdf(value.issue.fields.description).some(link => link.owned && link.id === value.card.id), {message: 'Pair titles and reciprocal footers did not settle within 90 seconds'});
  assert.ok(value);
  return value;
}

async function quietCycles(lab: LiveHarness, check: () => void): Promise<void> {
  const start = Date.now(), count = lab.store.cursor<number>(lab.config.flow, 'completedCycles') ?? 0;
  await waitFor(async () => {
    lab.assertHealthy(); check();
    return Date.now() - start >= 2 * lab.config.pollIntervalMs && (lab.store.cursor<number>(lab.config.flow, 'completedCycles') ?? 0) >= count + 2;
  }, Boolean);
}

test('FT1 pairs, titles and create-once against the running lab engine', {timeout: 600_000}, async t => {
  const lab = new LiveHarness([], {sync: true, pollIntervalMs: 3000});
  t.after(() => lab.finish());
  // The Automation adds the creator to every new card; with a mapped creator the issue is assigned a few seconds later.
  // People are covered by ft3.test.ts; here an empty user map keeps those writes out of the quiet checks.
  lab.config.users = [];
  for (const reason of Object.values(lab.runtime.missing)) assert.fail(reason);
  const [oldCard, oldIssue] = await Promise.all([lab.createCard('before-enable card', 'Old human description'), lab.createIssue('before-enable issue')]);
  const oldCardBefore = await lab.driver.trello!.card(oldCard.id), oldIssueBefore = await lab.driver.jira!.issue(oldIssue.id);
  await lab.start();
  const enabledAt = lab.store.cursor<string>(lab.config.flow, 'enabledAt');
  assert.ok(enabledAt);

  await t.test('Pre-enable records and an already archived new card get no counterpart', async () => {
    const archived = await lab.createCard('born archived', undefined, true);
    await quietCycles(lab, () => {
      assert.equal(lab.store.pairs(lab.config.flow).length, 0);
      assert.equal(lab.store.latestWriteId(), 0);
    });
    // Board Automation can update activity time and add the creator as member without an engine write.
    const {dateLastActivity: _before, idMembers: _membersBefore, customFieldItems: _customBefore, ...before} = oldCardBefore;
    const {dateLastActivity: _after, idMembers: _membersAfter, customFieldItems: _customAfter, ...after} = await lab.driver.trello!.card(oldCard.id);
    assert.deepEqual(after, before);
    assert.deepEqual(await lab.driver.jira!.issue(oldIssue.id), oldIssueBefore);
    assert.ok(lab.store.heldFields().some(row => (row as {record_id: string}).record_id === archived.id));
  });

  let a!: Awaited<ReturnType<typeof ready>>, b!: Awaited<ReturnType<typeof ready>>;
  const human = '## Human text\n\nKeep  spaces, [links](https://example.invalid) and trailing newlines.\n';
  const rich: Adf = {type: 'doc', version: 1, content: [{type: 'heading', attrs: {level: 2}, content: [{type: 'text', text: 'Human heading'}]}, {type: 'paragraph', content: [{type: 'text', text: 'Keep strong text', marks: [{type: 'strong'}]}]}]};
  await t.test('New card and new issue create one counterpart each with titles, default list and both footers', async () => {
    const [card, issue] = await Promise.all([lab.createCard('card origin', human), lab.createIssue('issue origin', rich)]);
    [a, b] = await Promise.all([ready(lab, 'trello', card.id, card.name), ready(lab, 'jira', issue.id, issue.name)]);
    assert.ok(a.card.desc.startsWith(human + '\n\n'));
    assert.deepEqual(b.issue.fields.description!.content.slice(0, rich.content.length), rich.content);
    assert.equal(b.card.idList, lab.config.trello.defaultListId);
    assert.equal(lab.store.pairs(lab.config.flow).length, 2);
    await Promise.all([lab.assertNoWritesForTwoCycles(a.pair), lab.assertNoWritesForTwoCycles(b.pair)]);
  });

  await t.test('Rename the human part on a card and rename an issue; both follow', async () => {
    const at = `jt-sync-test ${lab.runId} card renamed`, bt = `jt-sync-test ${lab.runId} issue renamed`;
    sent(await lab.driver.trello!.setName(a.card.id, cardTitle(at, a.issue.key), {oldValue: a.card.name}));
    sent(await lab.driver.jira!.setSummary(b.issue.id, bt, {oldValue: b.issue.fields.summary}));
    [a, b] = await Promise.all([ready(lab, 'trello', a.card.id, at), ready(lab, 'jira', b.issue.id, bt)]);
    await Promise.all([lab.assertNoWritesForTwoCycles(a.pair), lab.assertNoWritesForTwoCycles(b.pair)]);
  });

  await t.test('Rename the opposite sides of both original pairs', async () => {
    const at = `jt-sync-test ${lab.runId} issue reverse rename`, bt = `jt-sync-test ${lab.runId} card reverse rename`;
    sent(await lab.driver.jira!.setSummary(a.issue.id, at, {oldValue: a.issue.fields.summary}));
    sent(await lab.driver.trello!.setName(b.card.id, cardTitle(bt, b.issue.key), {oldValue: b.card.name}));
    [a, b] = await Promise.all([ready(lab, 'jira', a.issue.id, at), ready(lab, 'trello', b.card.id, bt)]);
    await Promise.all([lab.assertNoWritesForTwoCycles(a.pair), lab.assertNoWritesForTwoCycles(b.pair)]);
  });

  await t.test('Removing the prefix while changing the title updates Jira and restores the prefix', async () => {
    const card = await lab.createCard('prefix removal origin');
    const initial = await ready(lab, 'trello', card.id, card.name);
    await lab.assertNoWritesForTwoCycles(initial.pair);
    const title = `jt-sync-test ${lab.runId} prefix removed by person`;
    sent(await lab.driver.trello!.setName(card.id, title, {oldValue: initial.card.name}));
    const fixed = await ready(lab, 'trello', card.id, title);
    await lab.assertNoWritesForTwoCycles(fixed.pair);
  });

  await t.test('Lost pair rows after a create are restored from the intents and atomic origin footers, both directions', async () => {
    await lab.stop();
    const before = lab.store.latestWriteId();
    // Simulate the durable state at a crash after create and before pair storage.
    // This removes local fixture state only. No provider record is deleted.
    const db = new DatabaseSync(lab.config.stateFile);
    try {
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
      for (const pair of [a.pair, b.pair]) {
        db.prepare('UPDATE create_intents SET status=\'unknown\', pair_id=NULL WHERE pair_id=?').run(pair.id);
        db.prepare('UPDATE write_log SET pair_id=NULL WHERE pair_id=?').run(pair.id);
        for (const table of ['baselines', 'jira_baselines', 'suspended_pairs', 'pair_details', 'comment_links']) db.prepare(`DELETE FROM ${table} WHERE pair_id=?`).run(pair.id);
        db.prepare('DELETE FROM pairs WHERE id=?').run(pair.id);
      }
      db.exec('COMMIT');
    } finally {db.close();}
    await lab.restart();
    [a, b] = await Promise.all([ready(lab, 'trello', a.card.id, a.issue.fields.summary), ready(lab, 'jira', b.issue.id, b.issue.fields.summary)]);
    assert.equal(lab.store.latestWriteId(), before, 'Recovery must adopt without any provider write');
    const issues = await lab.driver.jira!.issues(), cards = await lab.driver.trello!.cards();
    assert.equal(issues.filter(issue => parseAdf(issue.fields.description).some(link => link.owned && link.id === a.card.id)).length, 1);
    assert.equal(cards.filter(card => parseMarkdown(card.desc).some(link => link.owned && link.id === b.issue.id)).length, 1);
    await Promise.all([lab.assertNoWritesForTwoCycles(a.pair), lab.assertNoWritesForTwoCycles(b.pair)]);
  });

  await t.test('Restart preserves enable time and existing pairs without writes', async () => {
    const before = lab.store.latestWriteId();
    await lab.restart();
    assert.equal(lab.store.cursor(lab.config.flow, 'enabledAt'), enabledAt);
    await Promise.all(lab.store.pairs(lab.config.flow).map(pair => lab.assertNoWritesForTwoCycles(pair)));
    assert.equal(lab.store.latestWriteId(), before);
    assert.ok(!lab.store.pairs(lab.config.flow).some(pair => pair.card_id === oldCard.id || pair.issue_id === oldIssue.id));
  });

  await t.test('Dry run plans a new card counterpart once and sends no issue create', async () => {
    await lab.stop(); // Two engines must not create from one another's test fixtures.
    const dry = new LiveHarness([], {sync: true, pollIntervalMs: 3000, dryRun: true});
    t.after(() => dry.finish());
    await dry.start();
    const card = await dry.createCard('dry run only');
    await waitFor(async () => {dry.assertHealthy(); return dry.store.recentWrites();}, rows => rows.some(row => row.field === 'create' && row.outcome === 'dry-run'));
    const last = dry.store.latestWriteId();
    await quietCycles(dry, () => {assert.equal(dry.store.latestWriteId(), last); assert.equal(dry.store.pairs(dry.config.flow).length, 0);});
    assert.equal((await dry.driver.jira!.issues()).filter(issue => parseAdf(issue.fields.description).some(link => link.id === card.id)).length, 0);
    assert.ok(dry.store.recentWrites().every(row => row.outcome === 'dry-run' && row.http_status === null));
  });
});
