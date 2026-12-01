import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { parseMarkdown } from '../footer.ts';
import { LiveHarness, waitFor } from './harness.ts';

test('Five new Jira issues get cards within sixty seconds without waiting for the search index', {timeout: 600_000}, async t => {
  const lab = new LiveHarness([], {sync: true, pollIntervalMs: 3000});
  t.after(() => lab.finish());
  lab.config.users = []; // Delayed member Automation is covered by the people suite.
  for (const reason of Object.values(lab.runtime.missing)) assert.fail(reason);
  await lab.start();
  const jira = lab.driver.jira!, trello = lab.driver.trello!;
  const ids: string[] = [];
  for (let index = 1; index <= 5; index++) {
    const start = performance.now(), startedAt = new Date().toISOString();
    const source = await lab.createIssue(`read consistency ${index}`);
    ids.push(source.id);
    const reconciled = await jira.issuesById([source.id]);
    assert.ok(reconciled.some(issue => issue.id === source.id && issue.fields.summary === source.name), 'Reconciled search must include the freshly created issue and its fields');
    const indexed = (await jira.issues(startedAt)).some(issue => issue.id === source.id);
    await waitFor(() => trello.cards(), cards => cards.some(card => parseMarkdown(card.desc).some(link => link.owned && link.provider === 'jira' && link.id === source.id)),
      {timeoutMs: 60_000 - (performance.now() - start), message: 'New Jira issue did not get a card within sixty seconds'});
    const elapsed = performance.now() - start;
    console.log(`Jira read consistency ${source.url.split('/').at(-1)}: ${(elapsed / 1000).toFixed(2)} seconds; reconciled immediately, plain search ${indexed ? 'visible' : 'not visible'}`);
    assert.ok(elapsed < 60_000, 'Creation through the API to an existing card must take less than sixty seconds');
  }
  const pairs = await waitFor(async () => {lab.assertHealthy(); return lab.store.pairs(lab.config.flow).filter(pair => ids.includes(pair.issue_id));}, pairs => pairs.length === 5);
  await Promise.all(pairs.map(pair => lab.assertNoWritesForTwoCycles(pair)));
});
