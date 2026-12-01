import assert from 'node:assert/strict';
import test from 'node:test';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { cardBody, issueBody, sameBlocks } from '../fields/description.ts';
import { statusValues } from '../fields/status.ts';
import { appendAdf, appendMarkdown, canonicalUrl, parseAdf, parseMarkdown, type Adf } from '../footer.ts';
import type { Pair } from '../store.ts';
import { cardTitle } from '../title.ts';
import { LiveHarness, sent, waitFor } from './harness.ts';

interface Live { pair: Pair; card: TrelloCard; issue: JiraIssue }
const richMarkdown = '## Rich heading\n\nSome **bold** text with a [link](https://example.com/page) and `inline code`.\n\n- First item\n  - Nested item\n- Second item\n';
const text = (value: string, marks?: {type: string; attrs?: Record<string, unknown>}[]) => ({type: 'text', text: value, ...(marks ? {marks} : {})});
const item = (...content: Adf['content']) => ({type: 'listItem', content});
const richAdf = (heading: string): Adf => ({type: 'doc', version: 1, content: [
  {type: 'heading', attrs: {level: 2}, content: [text(heading)]},
  {type: 'paragraph', content: [text('Some '), text('bold', [{type: 'strong'}]), text(' text with a '), text('link', [{type: 'link', attrs: {href: 'https://example.com/page'}}]), text(' and '), text('inline code', [{type: 'code'}]), text('.')]},
  {type: 'bulletList', content: [item({type: 'paragraph', content: [text('First item')]}, {type: 'bulletList', content: [item({type: 'paragraph', content: [text('Nested item')]})]}), item({type: 'paragraph', content: [text('Second item')]})]}
]});
const cell = (type: string, value: string) => ({type, attrs: {}, content: [{type: 'paragraph', content: [text(value)]}]});
const tableAdf: Adf = {type: 'doc', version: 1, content: [
  {type: 'paragraph', content: [text('Values of the run')]},
  {type: 'table', attrs: {isNumberColumnEnabled: false, layout: 'default'}, content: [
    {type: 'tableRow', content: [cell('tableHeader', 'Name'), cell('tableHeader', 'Value')]},
    {type: 'tableRow', content: [cell('tableCell', 'alpha'), cell('tableCell', '1')]}]}
]};

test('FT2 description, lists and statuses, archive against the running lab engine', {timeout: 900_000}, async t => {
  const lab = new LiveHarness([], {sync: true, pollIntervalMs: 3000});
  t.after(() => lab.finish());
  // The Automation adds the creator to every new card; with a mapped creator the issue is assigned a few seconds later.
  // People are covered by ft3.test.ts; here an empty user map keeps those writes out of the quiet checks.
  lab.config.users = [];
  for (const reason of Object.values(lab.runtime.missing)) assert.fail(reason);
  const jira = lab.driver.jira!, trello = lab.driver.trello!, config = lab.config;
  const listId = (name: string) => config.status.lists.find(list => list.name === name)!.listId;
  const read = async (pair: Pair) => ({pair, card: await trello.card(pair.card_id), issue: await jira.issue(pair.issue_id)});
  const pairOf = (provider: 'jira' | 'trello', id: string) => lab.store.pairs(config.flow).find(pair => provider === 'trello' ? pair.card_id === id : pair.issue_id === id);
  const footers = (v: Live) => parseMarkdown(v.card.desc).some(link => link.owned && link.id === v.issue.id) && parseAdf(v.issue.fields.description).some(link => link.owned && link.id === v.card.id);
  const inStep = (v: Live) => footers(v) && sameBlocks(cardBody(v.card.desc).blocks, issueBody(v.issue.fields.description).blocks)
    && (({trello, jira}) => !!trello && trello === jira)(statusValues(config, v.card, v.issue));
  // Waits until the pair exists and both sides agree, plus an optional extra condition.
  async function settled(provider: 'jira' | 'trello', id: string, extra: (v: Live) => boolean = () => true, message = 'Pair did not settle within 90 seconds'): Promise<Live> {
    const value = await waitFor(async () => {
      lab.assertHealthy();
      assert.equal(lab.store.pauseReason(config.flow), undefined, 'Flow must not pause');
      const pair = pairOf(provider, id);
      return pair ? await read(pair) : undefined;
    }, v => !!v && inStep(v) && extra(v), {message});
    return value!;
  }
  const cardLinkOf = (card: TrelloCard) => ({provider: 'trello' as const, id: card.id, url: canonicalUrl(card.url)});
  const issueLinkOf = (issue: JiraIssue) => ({provider: 'jira' as const, id: issue.id, url: jira.url(issue.key)});
  async function transition(issue: JiraIssue, statusId: string): Promise<void> {
    const found = (await jira.transitions(issue.id)).find(item => item.to.id === statusId);
    assert.ok(found, `No transition to ${statusId}`);
    sent(await jira.transition(issue.id, found.id, {oldValue: issue.fields.status.id}));
  }
  await lab.start();

  await t.test('The configured map matches the live lists and statuses by name', async () => {
    const lists = await trello.lists(), statuses = await jira.statuses();
    for (const entry of config.status.lists) {
      const list = lists.find(item => item.id === entry.listId);
      assert.ok(list && !list.closed && list.name === entry.name, `List ${entry.name}`);
      for (const id of entry.statusIds) assert.ok(statuses.some(status => status.id === id), `Status ${id}`);
      const expected = entry.listId === config.trello.defaultListId ? 'Backlog' : entry.name;
      assert.equal(statuses.find(status => status.id === entry.defaultStatusId)?.name, expected);
    }
    console.log(config.status.lists.map(entry => `${entry.name} -> ${entry.statusIds.map(id => config.status.statusNames[id]).join(' + ')} (default ${config.status.statusNames[entry.defaultStatusId]})`).join('; '));
  });

  let a!: Live, b!: Live;
  await t.test('A rich card gets an issue with the same content and a rich issue gets such a card; both footers intact', async () => {
    const [card, issue] = await Promise.all([lab.createCard('rich card', richMarkdown), lab.createIssue('rich issue', richAdf('Rich issue heading'))]);
    [a, b] = await Promise.all([settled('trello', card.id), settled('jira', issue.id)]);
    assert.equal(cardBody(a.card.desc).blocks.length, 3);
    assert.ok(a.card.desc.startsWith(richMarkdown), 'The origin card text stays as the person wrote it');
    assert.deepEqual(b.issue.fields.description!.content.slice(0, 3), richAdf('Rich issue heading').content, 'The origin issue stays unchanged');
    assert.equal(b.card.idList, config.trello.defaultListId);
    await Promise.all([lab.assertNoWritesForTwoCycles(a.pair), lab.assertNoWritesForTwoCycles(b.pair)]);
  });

  await t.test('A body edit on the card reaches the issue; one on the issue reaches the card; footers stay', async () => {
    const cardEdit = '## Edited on the card\n\nNew **strong** words and `code`.\n\n1. one\n2. two\n';
    sent(await trello.setDescription(a.card.id, appendMarkdown(cardEdit, issueLinkOf(a.issue)), {oldValue: a.card.desc}));
    const issueEdit = richAdf('Edited in Jira');
    sent(await jira.setDescription(b.issue.id, appendAdf(issueEdit, cardLinkOf(b.card)), {oldValue: b.issue.fields.description}));
    [a, b] = await Promise.all([
      settled('trello', a.card.id, v => sameBlocks(issueBody(v.issue.fields.description).blocks, cardBody(cardEdit).blocks)),
      settled('jira', b.issue.id, v => sameBlocks(cardBody(v.card.desc).blocks, issueBody(issueEdit).blocks))]);
    await Promise.all([lab.assertNoWritesForTwoCycles(a.pair), lab.assertNoWritesForTwoCycles(b.pair)]);
  });

  await t.test('A Jira table reaches the card as readable text; a later card edit is held and the table stays', async () => {
    const issue = await lab.createIssue('table issue', tableAdf);
    const v = await settled('jira', issue.id);
    assert.match(cardBody(v.card.desc).blocks.map(block => JSON.stringify(block)).join(''), /Name \| Value/);
    await lab.assertNoWritesForTwoCycles(v.pair);
    const before = (await jira.issue(issue.id)).fields.description;
    sent(await trello.setDescription(v.card.id, appendMarkdown('Edited on the card over a table', issueLinkOf(v.issue)), {oldValue: v.card.desc}));
    await waitFor(async () => {lab.assertHealthy(); return lab.store.heldFields() as {record_id?: string; field: string; reason: string}[];},
      rows => rows.some(row => row.record_id === issue.id && row.field === 'description' && /cannot carry/.test(row.reason)), {message: 'Description hold not shown'});
    const status = lab.store.status(config.flow) as {heldFields: {record_id?: string; field: string}[]};
    assert.ok(status.heldFields.some(row => row.record_id === issue.id && row.field === 'description'), 'status shows the hold');
    await lab.assertNoWritesForTwoCycles(v.pair);
    assert.deepEqual((await jira.issue(issue.id)).fields.description, before, 'The Jira table is untouched');
  });

  await t.test('Moving the card transitions the issue; transitioning the issue moves the card', async () => {
    sent(await trello.move(a.card.id, listId('In Review'), {oldValue: a.card.idList}));
    await transition(b.issue, '10506');
    [a, b] = await Promise.all([
      settled('trello', a.card.id, v => v.issue.fields.status.id === '10102' && v.card.idList === listId('In Review')),
      settled('jira', b.issue.id, v => v.card.idList === listId('Doing') && v.issue.fields.status.id === '10506')]);
    await Promise.all([lab.assertNoWritesForTwoCycles(a.pair), lab.assertNoWritesForTwoCycles(b.pair)]);
  });

  await t.test('A title edit leaves the status alone', async () => {
    const title = `jt-sync-test ${lab.runId} rich card renamed`, before = lab.store.latestWriteId();
    sent(await trello.setName(a.card.id, cardTitle(title, a.issue.key, config.titleSeparator), {oldValue: a.card.name}));
    a = await settled('trello', a.card.id, v => v.issue.fields.summary === title);
    await lab.assertNoWritesForTwoCycles(a.pair);
    a = await read(a.pair);
    assert.equal(a.issue.fields.status.id, '10102');
    assert.equal(a.card.idList, listId('In Review'));
    assert.deepEqual(lab.store.writesAfter(before, a.pair.id).map(row => row.field), ['title'], 'Only the title was written');
  });

  await t.test('A new issue in a non-initial status gets its card in the matching list', async () => {
    await lab.stop(); // So the engine first sees the issue in its final status.
    const record = await lab.createIssue('in review issue');
    await transition(await jira.issue(record.id), '10102');
    await lab.restart();
    const v = await settled('jira', record.id, value => value.card.idList === listId('In Review'));
    assert.deepEqual(lab.store.writesAfter(0, v.pair.id).filter(row => row.field === 'status'), [], 'Created in the list, not moved');
    await lab.assertNoWritesForTwoCycles(v.pair);
  });

  await t.test('Archiving the card sets the issue to Done once and suspends the pair', async () => {
    const record = await lab.createCard('archive card', 'Body before archive');
    const v = await settled('trello', record.id);
    await lab.archive(record);
    await waitFor(async () => {lab.assertHealthy(); return {issue: await jira.issue(v.issue.id), suspended: lab.store.suspension(v.pair.id)};},
      value => value.issue.fields.status.id === config.status.doneStatusId && !!value.suspended, {message: 'Issue not Done or pair not suspended'});
    const after = lab.store.latestWriteId();
    sent(await jira.setSummary(v.issue.id, `jt-sync-test ${lab.runId} renamed after archive`, {oldValue: v.issue.fields.summary}));
    await lab.assertNoWritesForTwoCycles(v.pair);
    assert.equal((await trello.card(v.card.id)).name, v.card.name, 'The archived card keeps its title');
    assert.equal(lab.store.writesAfter(after, v.pair.id).length, 0);
    assert.equal(lab.store.writesAfter(0, v.pair.id).filter(row => row.field === 'status').length, 1, 'Done is set once');
    assert.ok((lab.store.status(config.flow) as {suspendedPairs: {pair_id: number}[]}).suspendedPairs.some(row => row.pair_id === v.pair.id));
  });

  // The owner looks at one rich pair in Doing after the step.
  if (process.env.JT_SYNC_KEEP_EXAMPLE === '1') lab.keep(b.card.id, b.issue.id, {card: canonicalUrl(b.card.url), issue: jira.url(b.issue.key)});
});
