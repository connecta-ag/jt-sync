import assert from 'node:assert/strict';
import test from 'node:test';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { customItem, customKey, customPayload, customValues, optionPairs, type CustomValue } from '../fields/custom-fields.ts';
import { canonicalUrl, parseAdf, parseMarkdown } from '../footer.ts';
import type { Pair } from '../store.ts';
import { cardTitle } from '../title.ts';
import { LiveHarness, sent, waitFor } from './harness.ts';

interface Live { pair: Pair; card: TrelloCard; issue: JiraIssue }

test('FT5 configured custom fields against the running lab engine', {timeout: 1_200_000}, async t => {
  const lab = new LiveHarness([], {sync: true, pollIntervalMs: 3000});
  t.after(() => lab.finish());
  for (const reason of Object.values(lab.runtime.missing)) assert.fail(reason);
  lab.config.users = []; // People have their own tests; Task owner Automation writes only its Jira footer line here.
  const config = lab.config, jira = lab.driver.jira!, trello = lab.driver.trello!;
  const board = await trello.customFields(), fields = await jira.availableFields();
  const mappings = config.customFields!;
  assert.ok(mappings.length, 'The lab must have a configured mapping');
  const definitions = (m: typeof mappings[number]) => ({board: board.find(f => f.id === m.trelloFieldId)!, jira: fields.find(f => f.id === m.jiraFieldId)!});
  const choices = (m: typeof mappings[number]) => {
    const d = definitions(m), values = [...optionPairs(m, d.board, d.jira).keys()];
    assert.ok(values.length >= 2, 'The configured lab dropdown needs two mapped values');
    return values;
  };
  const read = async (pair: Pair): Promise<Live> => ({pair, card: await trello.card(pair.card_id), issue: await jira.issue(pair.issue_id)});
  const valueOf = (m: typeof mappings[number], v: Live) => {const d = definitions(m); return customValues(m, d.board, d.jira, v.card, v.issue);};
  const agrees = (v: Live, values: CustomValue[]) => mappings.every((m, index) => {const value = valueOf(m, v); return value.trello === values[index] && value.jira === values[index];});
  async function ready(provider: 'jira' | 'trello', id: string, condition: (v: Live) => boolean): Promise<Live> {
    const v = await waitFor(async () => {
      lab.assertHealthy();
      assert.equal(lab.store.pauseReason(config.flow), undefined);
      const pair = lab.store.pairs(config.flow).find(p => provider === 'jira' ? p.issue_id === id : p.card_id === id);
      return pair ? await read(pair) : undefined;
    }, v => !!v && parseMarkdown(v.card.desc).some(link => link.owned && link.id === v.issue.id)
      && parseAdf(v.issue.fields.description).some(link => link.owned && link.id === v.card.id) && condition(v),
    {message: 'FT5 pair or custom values did not settle within 90 seconds'});
    return v!;
  }
  async function set(provider: 'jira' | 'trello', id: string, m: typeof mappings[number], value: CustomValue) {
    const d = definitions(m), payload = customPayload(m, d.board, d.jira, provider, value);
    sent(provider === 'jira' ? await jira.setCustomField(id, m.jiraFieldId, payload) : await trello.setCustomField(id, m.trelloFieldId, payload));
  }
  const first = mappings.map(m => choices(m)[0]), second = mappings.map(m => choices(m)[1]);
  await lab.start();
  await lab.stop(); // The first cycle must see all origin values already set.
  const fromCard = await lab.createCard('FT5 custom field origin');
  for (let n = 0; n < mappings.length; n++) await set('trello', fromCard.id, mappings[n], first[n]);
  const fromJira = await lab.createIssue('FT5 custom field issue');
  for (let n = 0; n < mappings.length; n++) await set('jira', fromJira.id, mappings[n], second[n]);
  const automation = await lab.createIssue('FT5 unmapped Automation');
  for (const m of mappings.filter(m => m.jiraClearable !== false)) await set('jira', automation.id, m, null);
  await lab.restart();
  let a!: Live, b!: Live;

  await t.test('New counterparts inherit mapped custom values from both origins', async () => {
    a = await ready('trello', fromCard.id, v => agrees(v, first));
    b = await ready('jira', fromJira.id, v => agrees(v, second));
    await lab.assertNoWritesForTwoCycles(a.pair);
    await lab.assertNoWritesForTwoCycles(b.pair);
  });

  for (let n = 0; n < mappings.length; n++) {
    const m = mappings[n];
    for (const source of ['trello', 'jira'] as const) {
      if (m.direction === (source === 'trello' ? 'jiraToTrello' : 'trelloToJira')) continue;
      await t.test(`${definitions(m).board.name}: ${source} sets and changes; supported clears or an empty-value status`, async () => {
        const current = valueOf(m, await read(a.pair))[source];
        const next = first[n] === current ? second[n] : first[n];
        for (const value of [next, next === first[n] ? second[n] : first[n]]) {
          await set(source, source === 'trello' ? a.card.id : a.issue.id, m, value);
          a = await ready('trello', a.card.id, v => valueOf(m, v).trello === value && valueOf(m, v).jira === value);
          await lab.assertNoWritesForTwoCycles(a.pair);
        }
        if (m.jiraClearable !== false) {
          await set(source, source === 'trello' ? a.card.id : a.issue.id, m, null);
          a = await ready('trello', a.card.id, v => valueOf(m, v).trello === null && valueOf(m, v).jira === null);
          await lab.assertNoWritesForTwoCycles(a.pair);
        } else if (source === 'trello') {
          const before = lab.store.latestWriteId(), oldJira = a.issue.fields[m.jiraFieldId];
          await set('trello', a.card.id, m, null);
          await waitFor(async () => lab.store.heldFields() as {record_id?: string; field: string; reason: string}[],
            held => held.some(row => row.record_id === a.issue.id && row.field === customKey(m) && row.reason === 'Jira field cannot be empty'));
          await lab.assertNoWritesForTwoCycles(a.pair);
          a = await read(a.pair);
          assert.equal(customItem(a.card, m.trelloFieldId), null);
          assert.deepEqual(a.issue.fields[m.jiraFieldId], oldJira);
          assert.deepEqual(lab.store.writesAfter(before, a.pair.id), [], 'An unsupported clear sends no write');
          // A real value from the card works immediately, without reactivate.
          const value = valueOf(m, a).jira === first[n] ? second[n] : first[n];
          await set('trello', a.card.id, m, value);
          a = await ready('trello', a.card.id, v => valueOf(m, v).trello === value && valueOf(m, v).jira === value);
          await lab.assertNoWritesForTwoCycles(a.pair);
          // Clear again, so the following Jira scenario proves the other recovery direction.
          await set('trello', a.card.id, m, null);
          await lab.assertNoWritesForTwoCycles(a.pair);
          a = await read(a.pair);
        }
      });
    }
  }

  await t.test('An existing dropdown option without a counterpart writes nothing and appears in status', async () => {
    const m = mappings.find(m => m.trelloType === 'list')!, d = definitions(m);
    const extra = d.jira.allowedValues!.find(option => ![...optionPairs(m, d.board, d.jira).values()].some(mapped => mapped.id === option.id));
    assert.ok(extra?.id, 'The lab has an existing Jira priority with no Trello option');
    const before = lab.store.latestWriteId(), beforeCard = customItem((await read(a.pair)).card, m.trelloFieldId);
    sent(await jira.setCustomField(a.issue.id, m.jiraFieldId, {id: extra.id}));
    await waitFor(async () => {lab.assertHealthy(); return (lab.store.status(config.flow) as {heldFields: {field: string; reason: string}[]}).heldFields;},
      held => held.some(row => row.field === customKey(m) && row.reason.includes('no mapped counterpart')));
    await lab.assertNoWritesForTwoCycles(a.pair);
    assert.deepEqual(lab.store.writesAfter(before, a.pair.id), []);
    assert.deepEqual(customItem((await read(a.pair)).card, m.trelloFieldId), beforeCard);
    // A subsequent mapped source value releases this temporary hold.
    await set('jira', a.issue.id, m, first[mappings.indexOf(m)]);
    a = await ready('trello', a.card.id, v => valueOf(m, v).trello === first[mappings.indexOf(m)]);
    await lab.assertNoWritesForTwoCycles(a.pair);
  });

  await t.test('The Automation sets Task owner with exactly one footer write and no custom field write', async () => {
    const taskOwner = board.find(field => field.name === 'Task owner')!;
    assert.ok(taskOwner && !mappings.some(m => m.trelloFieldId === taskOwner.id));
    const v = await ready('jira', automation.id, v => !!customItem(v.card, taskOwner.id) && mappings.every(m => customItem(v.card, m.trelloFieldId) === null));
    await lab.assertNoWritesForTwoCycles(v.pair);
    for (const m of mappings.filter(m => m.jiraClearable === false)) assert.ok((lab.store.heldFields() as {record_id?: string; field: string; reason: string}[]).some(row => row.record_id === v.issue.id && row.field === customKey(m) && row.reason === 'Jira field cannot be empty'));
    assert.deepEqual(lab.store.writesAfter(0, v.pair.id).filter(row => row.field.startsWith('custom:')), []);
    assert.equal(lab.store.writesAfter(0, v.pair.id).filter(row => row.field === 'footer' && JSON.parse(row.old_value)?.type === 'doc').length, 1, 'Automation adds exactly one Jira footer line');
    // The initial default stays in Jira only. A later real Jira edit reaches the card.
    for (let n = 0; n < mappings.length; n++) await set('jira', v.issue.id, mappings[n], first[n]);
    await ready('jira', v.issue.id, next => agrees(next, first));
    await lab.assertNoWritesForTwoCycles(v.pair);
  });

  await t.test('A title edit changes no custom field', async () => {
    b = await read(b.pair);
    const snapshot = (v: Live) => ({trello: v.card.customFieldItems, jira: mappings.map(m => v.issue.fields[m.jiraFieldId])});
    const expected = snapshot(b), before = lab.store.latestWriteId();
    const title = `jt-sync-test ${lab.runId} FT5 title only`;
    sent(await trello.setName(b.card.id, cardTitle(title, b.issue.key, config.titleSeparator)));
    b = await ready('jira', b.issue.id, v => v.issue.fields.summary === title);
    await lab.assertNoWritesForTwoCycles(b.pair);
    assert.deepEqual(snapshot(await read(b.pair)), expected);
    assert.deepEqual(lab.store.writesAfter(before, b.pair.id).map(row => row.field), ['title']);
  });

  await t.test('The owner example has every configured custom field set in To Do', async () => {
    const toDo = config.status.lists.find(list => list.name === 'To Do')!;
    sent(await trello.move(b.card.id, toDo.listId));
    b = await ready('jira', b.issue.id, v => v.card.idList === toDo.listId && v.issue.fields.status.id === toDo.defaultStatusId && agrees(v, second));
    await lab.assertNoWritesForTwoCycles(b.pair);
    if (process.env.JT_SYNC_KEEP_FT5_EXAMPLE === '1') lab.keep(b.card.id, b.issue.id, {card: canonicalUrl(b.card.url), issue: jira.url(b.issue.key)});
  });
});
