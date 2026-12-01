import assert from 'node:assert/strict';
import test from 'node:test';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { cardBody, issueBody, sameBlocks } from '../fields/description.ts';
import { appendMarkdown, parseAdf, parseMarkdown, type Adf } from '../footer.ts';
import type { Pair } from '../store.ts';
import { p, releaseNotes, releaseNotesMarkdown, t } from '../test/samples.ts';
import { LiveHarness, sent, waitFor } from './harness.ts';

interface Live { pair: Pair; card: TrelloCard; issue: JiraIssue }

test('FT2b clean card Markdown, formatting without a hold, a relaxed loop breaker', {timeout: 600_000}, async t0 => {
  const lab = new LiveHarness([], {sync: true, pollIntervalMs: 3000});
  t0.after(() => lab.finish());
  lab.config.users = []; // People and the delayed member Automation are covered by FT3.
  for (const reason of Object.values(lab.runtime.missing)) assert.fail(reason);
  const jira = lab.driver.jira!, trello = lab.driver.trello!, config = lab.config;
  const issueLinkOf = (issue: JiraIssue) => ({provider: 'jira' as const, id: issue.id, url: jira.url(issue.key)});
  const descriptionWrites = (pair: Pair) => lab.store.writesAfter(0, pair.id).filter(row => row.field === 'description');
  async function settled(provider: 'jira' | 'trello', id: string, extra: (v: Live) => boolean = () => true): Promise<Live> {
    const value = await waitFor(async () => {
      lab.assertHealthy();
      assert.equal(lab.store.pauseReason(config.flow), undefined, 'Flow must not pause');
      const pair = lab.store.pairs(config.flow).find(item => provider === 'trello' ? item.card_id === id : item.issue_id === id);
      return pair ? {pair, card: await trello.card(pair.card_id), issue: await jira.issue(pair.issue_id)} : undefined;
    }, v => !!v && parseMarkdown(v.card.desc).some(link => link.owned && link.id === v.issue.id)
      && parseAdf(v.issue.fields.description).some(link => link.owned && link.id === v.card.id)
      && sameBlocks(cardBody(v.card.desc).blocks, issueBody(v.issue.fields.description).blocks) && extra(v), {message: 'Pair did not settle within 90 seconds'});
    return value!;
  }
  await lab.start();

  await t0.test('A Jira description arrives on the card as clean Markdown and nothing is written back', async () => {
    const record = await lab.createIssue('clean markdown', releaseNotes);
    const v = await settled('jira', record.id);
    assert.equal(v.card.desc, appendMarkdown(releaseNotesMarkdown, issueLinkOf(v.issue)));
    await lab.assertNoWritesForTwoCycles(v.pair);
    assert.deepEqual(descriptionWrites(v.pair), [], 'No description write in either direction');
    assert.deepEqual((await jira.issue(record.id)).fields.description!.content.slice(0, releaseNotes.content.length), releaseNotes.content);
  });

  await t0.test('Coloured and underlined Jira text reaches the card as plain text; a card edit then reaches Jira', async () => {
    const coloured: Adf = {type: 'doc', version: 1, content: [p(t('Red', [{type: 'textColor', attrs: {color: '#ff5630'}}]), t(' and '), t('underlined', [{type: 'underline'}]), t(' words.'))]};
    const record = await lab.createIssue('coloured text', coloured);
    let v = await settled('jira', record.id);
    assert.equal(v.card.desc, appendMarkdown('Red and underlined words.', issueLinkOf(v.issue)));
    const edit = 'Red and underlined words, **edited** on the card.';
    sent(await trello.setDescription(v.card.id, appendMarkdown(edit, issueLinkOf(v.issue)), {oldValue: v.card.desc}));
    v = await settled('jira', record.id, value => sameBlocks(issueBody(value.issue.fields.description).blocks, cardBody(edit).blocks));
    await lab.assertNoWritesForTwoCycles(v.pair);
    assert.ok(!(lab.store.heldFields() as {field: string}[]).some(row => row.field === 'description'), 'No description hold');
  });

  await t0.test('Five body edits on one card all reach Jira and the flow keeps running', async () => {
    const record = await lab.createCard('five edits', 'Edit 0');
    let v = await settled('trello', record.id);
    for (let n = 1; n <= 5; n++) {
      const edit = `Edit ${n}: saved again by a person.`;
      sent(await trello.setDescription(v.card.id, appendMarkdown(edit, issueLinkOf(v.issue)), {oldValue: v.card.desc}));
      v = await settled('trello', record.id, value => sameBlocks(issueBody(value.issue.fields.description).blocks, cardBody(edit).blocks));
    }
    await lab.assertNoWritesForTwoCycles(v.pair);
    assert.equal(lab.store.pauseReason(config.flow), undefined);
    assert.equal(descriptionWrites(v.pair).filter(row => row.outcome === 'applied').length, 5);
  });
});
