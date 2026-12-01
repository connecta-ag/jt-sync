import assert from 'node:assert/strict';
import test from 'node:test';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { cardTitle } from '../title.ts';
import { adfBody, markdownBody, parseAdf, parseMarkdown, type Adf } from '../footer.ts';
import type { Pair } from '../store.ts';
import { LiveHarness, sent, waitFor, type TestRecord } from './harness.ts';

interface Settled {pair: Pair; card: TrelloCard; issue: JiraIssue}
async function ready(lab: LiveHarness, provider: 'jira' | 'trello', id: string, title: string): Promise<Settled> {
  const value = await waitFor(async () => {
    lab.assertHealthy();
    assert.equal(lab.store.pauseReason(lab.config.flow), undefined, 'Flow must not pause');
    const pair = lab.store.pairs(lab.config.flow).find(pair => provider === 'trello' ? pair.card_id === id : pair.issue_id === id);
    if (!pair || lab.store.cursor<{title: string}>(lab.config.flow, `pairSettled:${pair.id}`)?.title !== title) return undefined;
    return {pair, card: await lab.driver.trello!.card(pair.card_id), issue: await lab.driver.jira!.issue(pair.issue_id)};
  }, value => !!value && value.issue.fields.summary === title && value.card.name === cardTitle(title, value.issue.key, lab.config.titleSeparator)
    && parseMarkdown(value.card.desc).some(link => link.owned && link.id === value.issue.id)
    && parseAdf(value.issue.fields.description).some(link => link.owned && link.id === value.card.id), {message: 'Pair titles and reciprocal footers did not settle within 90 seconds'});
  return value!;
}
type Hold = {provider?: string; record_id?: string; pair_id?: number; field: string; reason: string};
const holdsOf = (lab: LiveHarness, pairs: Settled[]) => (lab.store.heldFields() as Hold[])
  .filter(row => pairs.some(({pair}) => row.pair_id === pair.id || row.record_id === pair.card_id || row.record_id === pair.issue_id))
  .map(row => JSON.stringify(row)).sort();
const humanCard = (desc: string) => markdownBody(desc).trimEnd();
const humanIssue = (description: Adf | null) => adfBody(description).content;

test('Copies, cards from templates and clones become new pairs; the original pairs see no write; templates are ignored', {timeout: 1_200_000}, async t => {
  const lab = new LiveHarness([], {sync: true, pollIntervalMs: 3000});
  t.after(() => lab.finish());
  // People are covered by ft3.test.ts; an empty user map keeps assignee and member writes out of the quiet checks.
  lab.config.users = [];
  for (const reason of Object.values(lab.runtime.missing)) assert.fail(reason);
  await lab.start();
  const human = '## Human text\n\nOf the origin card, with a [link](https://example.invalid).\n';
  const rich: Adf = {type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text: 'Human text of the origin issue.'}]}]};
  const [card, issue] = await Promise.all([lab.createCard('card origin', human), lab.createIssue('issue origin', rich)]);
  // a: the card was the origin; b: the issue was the origin. Copies are made of both sides of both pairs.
  const [a, b] = await Promise.all([ready(lab, 'trello', card.id, card.name), ready(lab, 'jira', issue.id, issue.name)]);
  await Promise.all([lab.assertNoWritesForTwoCycles(a.pair), lab.assertNoWritesForTwoCycles(b.pair)]);
  // Fresh reads after the quiet check: the Automation's footer lines are part of what a copy inherits.
  const originals: Settled[] = [];
  for (const {pair} of [a, b]) originals.push({pair, card: await lab.driver.trello!.card(pair.card_id), issue: await lab.driver.jira!.issue(pair.issue_id)});
  const holdsBefore = holdsOf(lab, originals), mark = lab.store.latestWriteId();

  const record = (provider: 'jira' | 'trello', id: string, url: string, name: string): TestRecord => {
    const value = {provider, id, url, name, cleaned: false};
    lab.records.push(value);
    return value;
  };
  // a. Trello copy with everything kept: same title with the original's key, same description with the footer.
  const cardCopies: {copy: TestRecord; source: TrelloCard; issue: JiraIssue}[] = [];
  for (const original of originals) {
    const copy = sent(await lab.driver.trello!.copy(original.card.id, original.card.idList, original.card.name));
    const read = await lab.driver.trello!.card(copy.id);
    assert.equal(read.name, original.card.name, 'A Trello copy keeps the prefixed title');
    assert.equal(read.desc, original.card.desc, 'A Trello copy keeps the description with the engine footer');
    cardCopies.push({copy: record('trello', copy.id, copy.url, copy.name), source: original.card, issue: original.issue});
  }
  // b. Jira clone as the user interface makes it: same project, CLONE prefix, same description and labels.
  const clones: {clone: TestRecord; source: JiraIssue}[] = [];
  for (const original of originals) {
    const summary = `CLONE - ${original.issue.fields.summary}`;
    const created = sent(await lab.driver.jira!.create(summary, original.issue.fields.labels ?? [], original.issue.fields.description ?? undefined));
    clones.push({clone: record('jira', created.id, lab.driver.jira!.url(created.key), summary), source: original.issue});
  }
  // Trello records a copy with a copyCard action naming the source card: the provenance the prefix rule needs.
  for (const {copy, source} of cardCopies) {
    const creation = await lab.driver.trello!.creation(copy.id);
    assert.equal(creation?.type, 'copyCard'); assert.equal(creation?.sourceId, source.id);
  }
  // c. A new card whose title a person starts with the original's key, and a footer pasted from that paired card.
  const footer = a.card.desc.slice(humanCard(a.card.desc).length);
  assert.ok(parseMarkdown(footer).some(link => link.owned && link.id === a.issue.id));
  const ownTitle = `${a.issue.key}${lab.config.titleSeparator}jt-sync-test ${lab.runId} own prefix with pasted footer`;
  const created = sent(await lab.driver.trello!.create(ownTitle, a.card.idList, 'A person pasted this text.' + footer));
  const pasted = record('trello', created.id, created.url, ownTitle);
  // A template card is never paired; a card made from it is an ordinary new card.
  const templateMade = sent(await lab.driver.trello!.create(`jt-sync-test ${lab.runId} template`, a.card.idList, 'Template body', undefined, undefined, true));
  const template = record('trello', templateMade.id, templateMade.url, templateMade.name);
  assert.equal((await lab.driver.trello!.card(template.id)).isTemplate, true);
  const fromTemplateMade = sent(await lab.driver.trello!.copy(template.id, a.card.idList, `jt-sync-test ${lab.runId} made from template`));
  const fromTemplate = record('trello', fromTemplateMade.id, fromTemplateMade.url, fromTemplateMade.name);
  const templateCreation = await lab.driver.trello!.creation(fromTemplate.id);
  assert.equal(templateCreation?.type, 'copyCard'); assert.equal(templateCreation?.sourceId, template.id);

  // The intake budget starts a few new records per cycle, oldest first: wait for each in turn.
  const fresh: Settled[] = [];
  for (const {copy, issue} of cardCopies) fresh.push(await ready(lab, 'trello', copy.id, issue.fields.summary));
  for (const {clone} of clones) fresh.push(await ready(lab, 'jira', clone.id, clone.name));
  fresh.push(await ready(lab, 'trello', pasted.id, ownTitle));
  const madeFromTemplate = await ready(lab, 'trello', fromTemplate.id, fromTemplate.name);
  await t.test('Each copy has its own counterpart; human title and body are kept', () => {
    const originalIds = new Set(originals.flatMap(({pair}) => [pair.card_id, pair.issue_id]));
    for (const result of fresh) {
      assert.ok(!originals.some(({pair}) => pair.id === result.pair.id));
      assert.ok(!originalIds.has(result.pair.card_id) || !originalIds.has(result.pair.issue_id));
      assert.equal(lab.store.pairs(lab.config.flow).filter(pair => pair.card_id === result.pair.card_id || pair.issue_id === result.pair.issue_id).length, 1);
    }
    cardCopies.forEach(({source}, index) => {
      const copy = fresh[index];
      assert.ok(!originalIds.has(copy.pair.issue_id), 'A card copy gets a new issue');
      assert.equal(humanCard(copy.card.desc), humanCard(source.desc));
      assert.ok(copy.card.name.startsWith(copy.issue.key + lab.config.titleSeparator), 'The copy carries its own key');
    });
    clones.forEach(({source}, index) => {
      const clone = fresh[cardCopies.length + index];
      assert.ok(!originalIds.has(clone.pair.card_id), 'A clone gets a new card');
      assert.ok(clone.issue.fields.summary.startsWith('CLONE - '));
      assert.deepEqual(humanIssue(clone.issue.fields.description), humanIssue(source.fields.description));
    });
    const own = fresh.at(-1)!;
    assert.equal(humanCard(own.card.desc), 'A person pasted this text.');
    assert.equal(own.issue.fields.summary, ownTitle, 'A prefix the person wrote stays without copy provenance');
    assert.equal(own.card.name, cardTitle(ownTitle, own.issue.key, lab.config.titleSeparator));
    assert.ok(!originalIds.has(own.pair.issue_id));
    assert.equal(humanCard(madeFromTemplate.card.desc), 'Template body');
  });

  await t.test('The template card is never paired and gets no hold', () => {
    assert.ok(!lab.store.pairs(lab.config.flow).some(pair => pair.card_id === template.id));
    assert.equal(lab.store.intentFor(lab.config.flow, 'trello', template.id), undefined);
    assert.deepEqual((lab.store.heldFields() as Hold[]).filter(row => row.record_id === template.id), []);
  });

  await t.test('The original pairs see no write and no hold because of the copies; all pairs stay quiet', async () => {
    const rows = lab.store.writesAfter(mark);
    assert.deepEqual(rows.filter(row => originals.some(({pair}) => pair.id === row.pair_id)), [], 'No write row for an original pair');
    assert.deepEqual(rows.filter(row => row.outcome !== 'applied'), []);
    // Two cleanup writes per Trello copy (title, description), one per clone and one for the pasted footer.
    assert.equal(rows.filter(row => row.pair_id === null && ['title', 'description'].includes(row.field)).length, 2 * cardCopies.length + clones.length + 1);
    assert.equal(rows.filter(row => row.field === 'create').length, cardCopies.length + clones.length + 2);
    await Promise.all([...originals, ...fresh, madeFromTemplate].map(({pair}) => lab.assertNoWritesForTwoCycles(pair)));
    assert.deepEqual(lab.store.writesAfter(mark).filter(row => originals.some(({pair}) => pair.id === row.pair_id)), []);
    assert.deepEqual(holdsOf(lab, originals), holdsBefore);
    for (const original of originals) {
      const [cardNow, issueNow] = await Promise.all([lab.driver.trello!.card(original.pair.card_id), lab.driver.jira!.issue(original.pair.issue_id)]);
      assert.equal(cardNow.name, original.card.name);
      assert.equal(cardNow.desc, original.card.desc);
      assert.equal(issueNow.fields.summary, original.issue.fields.summary);
      assert.deepEqual(issueNow.fields.description, original.issue.fields.description);
    }
  });
});
