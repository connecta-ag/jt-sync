import assert from 'node:assert/strict';
import test from 'node:test';
import type { JiraIssue } from '../clients/jira.ts';
import type { TrelloCard } from '../clients/trello.ts';
import { cardBody, issueBody, sameBlocks } from '../fields/description.ts';
import { cardDate, zonedTime } from '../fields/due.ts';
import { statusValues } from '../fields/status.ts';
import { canonicalUrl, parseAdf, parseMarkdown } from '../footer.ts';
import type { Pair } from '../store.ts';
import { cardTitle } from '../title.ts';
import { LiveHarness, sent, waitFor } from './harness.ts';

interface Live { pair: Pair; card: TrelloCard; issue: JiraIssue }

// Shared helpers: a pair counts as settled when footers, body and status agree and the scenario's own condition holds.
function helpers(lab: LiveHarness) {
  const jira = lab.driver.jira!, trello = lab.driver.trello!, config = lab.config;
  const read = async (pair: Pair): Promise<Live> => ({pair, card: await trello.card(pair.card_id), issue: await jira.issue(pair.issue_id)});
  const pairOf = (provider: 'jira' | 'trello', id: string) => lab.store.pairs(config.flow).find(pair => provider === 'trello' ? pair.card_id === id : pair.issue_id === id);
  const inStep = (v: Live) => parseMarkdown(v.card.desc).some(link => link.owned && link.id === v.issue.id) && parseAdf(v.issue.fields.description).some(link => link.owned && link.id === v.card.id)
    && sameBlocks(cardBody(v.card.desc).blocks, issueBody(v.issue.fields.description).blocks) && (({trello, jira}) => !!trello && trello === jira)(statusValues(config, v.card, v.issue));
  const cycles = () => lab.store.cursor<number>(config.flow, 'completedCycles') ?? 0;
  async function settled(provider: 'jira' | 'trello', id: string, extra: (v: Live) => boolean, message: string): Promise<Live> {
    const check = (v: Live | undefined) => !!v && inStep(v) && extra(v);
    const current = async () => {
      lab.assertHealthy();
      assert.equal(lab.store.pauseReason(config.flow), undefined, 'Flow must not pause');
      const pair = pairOf(provider, id);
      return pair ? await read(pair) : undefined;
    };
    await waitFor(current, check, {message});
    // The provider shows a write before the engine logs it; let the running cycle finish, then confirm again.
    const seen = cycles();
    await waitFor(async () => cycles(), count => count > seen, {message: 'Engine cycle did not finish'});
    return (await waitFor(current, check, {message}))!;
  }
  return {jira, trello, config, read, settled};
}

test('FT3 people, labels and due date against the running lab engine', {timeout: 1_200_000}, async t => {
  const lab = new LiveHarness([], {sync: true, pollIntervalMs: 3000});
  t.after(() => lab.finish());
  for (const reason of Object.values(lab.runtime.missing)) assert.fail(reason);
  const {jira, trello, config, read, settled} = helpers(lab);
  const owner = await trello.account();
  const me = config.users!.find(user => user.confirmed && user.trelloMemberId === owner.id)!;
  assert.ok(me, 'The Trello token owner has a confirmed entry in the user map');
  assert.equal((await jira.account()).accountId, me.jiraAccountId, 'The confirmed entry is the Jira token owner');
  const generic = (await trello.members()).find(member => member.fullName === 'Trello')!;
  assert.ok(generic && !config.users!.some(user => user.confirmed && user.trelloMemberId === generic.id), 'The shared Trello account is a board member without a confirmed mapping');
  const boardLabel = async (name: string) => (await trello.labels()).find(label => label.name === name)!.id;
  const assignee = (v: Live) => v.issue.fields.assignee?.accountId ?? null;
  const members = (v: Live) => v.card.idMembers ?? [];
  const labelNames = (v: Live) => (v.card.labels ?? []).map(label => label.name).sort();
  // Every new card gets the creator from the Automation, so its issue is assigned before a scenario starts.
  const ready = (v: Live) => assignee(v) === me.jiraAccountId && members(v).includes(me.trelloMemberId);
  await lab.start();

  await t.test('A new card: the Automation adds the creator, the issue gets that person as assignee', async () => {
    const card = await lab.createCard('people card');
    const v = await settled('trello', card.id, v => members(v).includes(me.trelloMemberId) && assignee(v) === me.jiraAccountId, 'Issue of a new card was not assigned to the creator');
    await lab.assertNoWritesForTwoCycles(v.pair);
  });

  // Records prepared while the engine is stopped, so their first sight is the final state of the origin (step D).
  await lab.stop();
  const bare = await lab.createCard('unassigned card');
  // The Automation adds the creator shortly after creation; remove it so this pair starts without a mapped member.
  await waitFor(() => trello.card(bare.id), card => !!card.idMembers?.includes(me.trelloMemberId), {message: 'Automation did not add the creator'});
  sent(await trello.removeMember(bare.id, me.trelloMemberId, {oldValue: [me.trelloMemberId]}));
  const assigned = await lab.createIssue('assigned issue', undefined, ['jt-sync-test', 'Frontend_Development']);
  sent(await jira.setAssignee(assigned.id, me.jiraAccountId));
  sent(await jira.setDueDate(assigned.id, '2027-03-28')); // The night summer time starts in 2027.
  const example = await lab.createCard('example');
  await waitFor(() => trello.card(example.id), card => !!card.idMembers?.includes(me.trelloMemberId), {message: 'Automation did not add the creator'});
  const toDo = config.status.lists.find(list => list.name === 'To Do')!.listId;
  sent(await trello.move(example.id, toDo));
  for (const name of ['Feedback required', 'Konzept']) sent(await trello.addLabel(example.id, await boardLabel(name)));
  sent(await trello.setDue(example.id, '2026-11-27T13:30:00.000Z'));
  await lab.restart();

  let p3!: Live;
  await t.test('Counterparts of new records get assignee or member, labels and due date of their origin', async () => {
    const [i2, e] = await Promise.all([
      settled('jira', assigned.id, v => members(v).includes(me.trelloMemberId) && labelNames(v).includes('Frontend Development') && v.card.due === zonedTime('2027-03-28', '17:00', 'Europe/Berlin'), 'Card of an assigned issue did not get member, label and due'),
      settled('trello', example.id, v => assignee(v) === me.jiraAccountId && v.issue.fields.duedate === '2026-11-27' && ['Feedback_required', 'Konzept'].every(label => v.issue.fields.labels?.includes(label)) && v.issue.fields.status.id === '10000', 'Issue of the example card did not get assignee, labels and due')]);
    assert.equal(i2.card.due, '2027-03-28T15:00:00.000Z', '17:00 Europe/Berlin on the first day of summer time');
    assert.deepEqual(i2.issue.fields.labels?.sort(), ['Frontend_Development', 'jt-sync-test'], 'The unmapped Jira label stays on the issue only');
    // Jira Automation assigns from the Task owner footer; the people handler then restores that card member.
    // Reset only this fixture after those expected outside writes, with the engine stopped.
    const assignedBare = await settled('trello', bare.id, ready, 'Task owner Automation did not assign the bare fixture');
    await lab.stop();
    sent(await jira.setAssignee(assignedBare.issue.id, null));
    sent(await trello.removeMember(bare.id, me.trelloMemberId));
    await lab.restart();
    p3 = await settled('trello', bare.id, v => assignee(v) === null && members(v).length === 0, 'Bare card pair did not settle');
    await Promise.all([lab.assertNoWritesForTwoCycles(i2.pair), lab.assertNoWritesForTwoCycles(e.pair), lab.assertNoWritesForTwoCycles(p3.pair)]);
    const status = lab.store.status(config.flow) as {unmappedLabels: {name: string}[]};
    assert.ok(status.unmappedLabels.some(row => row.name === 'jt-sync-test'), 'status lists the unmapped Jira label');
  });

  await t.test('Unassigned issue: adding the mapped member assigns it, removing it clears the assignee, a Jira assignment adds the member and keeps another', async () => {
    sent(await trello.addMember(bare.id, me.trelloMemberId));
    p3 = await settled('trello', bare.id, v => assignee(v) === me.jiraAccountId, 'Adding the member did not assign the issue');
    await lab.assertNoWritesForTwoCycles(p3.pair);
    sent(await trello.removeMember(bare.id, me.trelloMemberId));
    p3 = await settled('trello', bare.id, v => assignee(v) === null, 'Removing the member did not clear the assignee');
    await lab.assertNoWritesForTwoCycles(p3.pair);
    sent(await trello.addMember(bare.id, generic.id)); // Unmapped: changes nothing.
    sent(await jira.setAssignee(p3.issue.id, me.jiraAccountId));
    p3 = await settled('trello', bare.id, v => members(v).includes(me.trelloMemberId), 'A Jira assignment did not add the member');
    assert.ok(members(p3).includes(generic.id), 'The other member stays');
    assert.equal(assignee(p3), me.jiraAccountId);
    await lab.assertNoWritesForTwoCycles(p3.pair);
    const status = lab.store.status(config.flow) as {unmappedPeople: {name: string}[]};
    assert.equal(status.unmappedPeople.filter(row => row.name === 'Trello').length, 1, 'status lists the unmapped person once');
  });

  await t.test('A board label added and removed on the card reaches Jira; an unrelated Jira label stays', async () => {
    const card = await lab.createCard('label card');
    let v = await settled('trello', card.id, ready, 'Label card pair did not settle');
    sent(await jira.updateLabels(v.issue.id, ['jt-sync-test'], [])); // Maps to no board label.
    await lab.assertNoWritesForTwoCycles(v.pair);
    const feedback = await boardLabel('Feedback required');
    sent(await trello.addLabel(card.id, feedback));
    v = await settled('trello', card.id, v => !!v.issue.fields.labels?.includes('Feedback_required'), 'Card label did not reach Jira');
    assert.ok(v.issue.fields.labels?.includes('jt-sync-test'));
    await lab.assertNoWritesForTwoCycles(v.pair);
    sent(await trello.removeLabel(card.id, feedback));
    v = await settled('trello', card.id, v => !v.issue.fields.labels?.includes('Feedback_required'), 'Card label removal did not reach Jira');
    assert.deepEqual(v.issue.fields.labels, ['jt-sync-test']);
    await lab.assertNoWritesForTwoCycles(v.pair);
  });

  await t.test('A Jira label that matches a board label is added to and removed from the card', async () => {
    const issue = await lab.createIssue('label issue');
    let v = await settled('jira', issue.id, ready, 'Label issue pair did not settle');
    sent(await jira.updateLabels(issue.id, ['Design_&_Grafik'], []));
    v = await settled('jira', issue.id, v => labelNames(v).includes('Design & Grafik'), 'Jira label did not reach the card');
    await lab.assertNoWritesForTwoCycles(v.pair);
    sent(await jira.updateLabels(issue.id, [], ['Design_&_Grafik']));
    v = await settled('jira', issue.id, v => !labelNames(v).includes('Design & Grafik'), 'Jira label removal did not reach the card');
    assert.deepEqual(v.issue.fields.labels, ['jt-sync-test'], 'The unrelated Jira label stays');
    await lab.assertNoWritesForTwoCycles(v.pair);
  });

  await t.test('Due date: Jira sets 17:00 Berlin, a time change on the card writes nothing, a date change follows, clearing clears', async () => {
    const issue = await lab.createIssue('due issue');
    let v = await settled('jira', issue.id, ready, 'Due issue pair did not settle');
    sent(await jira.setDueDate(issue.id, '2026-12-03'));
    v = await settled('jira', issue.id, v => v.card.due === '2026-12-03T16:00:00.000Z', 'Jira due date did not reach the card at 17:00 Berlin');
    await lab.assertNoWritesForTwoCycles(v.pair);
    sent(await trello.setDue(v.card.id, '2026-12-03T07:15:00.000Z'));
    await lab.assertNoWritesForTwoCycles(v.pair);
    v = await read(v.pair);
    assert.equal(v.issue.fields.duedate, '2026-12-03');
    assert.equal(v.card.due, '2026-12-03T07:15:00.000Z', 'The card keeps its own time');
    sent(await trello.setDue(v.card.id, '2026-12-05T22:30:00.000Z')); // 23:30 in Berlin, still the 5th.
    v = await settled('jira', issue.id, v => v.issue.fields.duedate === '2026-12-05', 'Card date change did not reach Jira');
    assert.equal(v.card.due, '2026-12-05T22:30:00.000Z');
    await lab.assertNoWritesForTwoCycles(v.pair);
    sent(await jira.setDueDate(issue.id, null));
    v = await settled('jira', issue.id, v => v.card.due === null, 'Clearing in Jira did not clear the card');
    await lab.assertNoWritesForTwoCycles(v.pair);
  });

  await t.test('A title edit changes none of people, labels and due date', async () => {
    let v = await read(lab.store.pairs(config.flow).find(pair => pair.card_id === example.id)!);
    const before = lab.store.latestWriteId(), title = `jt-sync-test ${lab.runId} example for the owner`;
    const snapshot = (v: Live) => ({members: members(v), assignee: assignee(v), cardLabels: labelNames(v), labels: v.issue.fields.labels?.sort(), due: [v.card.due, v.issue.fields.duedate]});
    const expected = snapshot(v);
    sent(await trello.setName(example.id, cardTitle(title, v.issue.key, config.titleSeparator)));
    v = await settled('trello', example.id, v => v.issue.fields.summary === title, 'Title edit did not reach Jira');
    await lab.assertNoWritesForTwoCycles(v.pair);
    v = await read(v.pair);
    assert.deepEqual(snapshot(v), expected);
    assert.deepEqual(lab.store.writesAfter(before, v.pair.id).map(row => row.field), ['title'], 'Only the title was written');
    assert.equal(cardDate(config, v.card), '2026-11-27');
    if (process.env.JT_SYNC_KEEP_FT3_EXAMPLE === '1') lab.keep(v.card.id, v.issue.id, {card: canonicalUrl(v.card.url), issue: jira.url(v.issue.key)});
  });
});

test('FT3 createMissingBoardLabels: a Jira label without a board label creates one without colour', {timeout: 300_000}, async t => {
  const lab = new LiveHarness([], {sync: true, pollIntervalMs: 3000});
  t.after(() => lab.finish());
  for (const reason of Object.values(lab.runtime.missing)) assert.fail(reason);
  lab.config.labels = {...lab.config.labels, createMissingBoardLabels: true};
  const {trello, settled} = helpers(lab);
  // One fixed name, so repeated runs reuse the label instead of adding one per run. It stays on the board.
  const name = 'jt-sync-test-created';
  const existed = (await trello.labels()).some(label => label.name === name);
  await lab.start();
  const issue = await lab.createIssue('created label issue', undefined, [name]);
  const ownerId = (await trello.account()).id;
  const me = lab.config.users!.find(user => user.confirmed && user.trelloMemberId === ownerId)!;
  const v = await settled('jira', issue.id, v => (v.card.labels ?? []).some(label => label.name === name) && v.issue.fields.assignee?.accountId === me.jiraAccountId, 'The board label was not created or not added');
  const created = (await trello.labels()).filter(label => label.name === name);
  assert.equal(created.length, 1, 'Exactly one board label of that name');
  assert.equal(created[0].color, null, 'Created without colour');
  assert.equal(lab.store.writesAfter(0).filter(row => row.field === 'board-label').length, existed ? 0 : 1);
  await lab.assertNoWritesForTwoCycles(v.pair);
});
