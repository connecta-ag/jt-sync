import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptionOptions, applyAdoption, archivedSuspension, type AdoptRule, type ApplyResult } from '../adopt-apply.ts';
import { buildPlan } from '../adopt.ts';
import { readAdoptionInput } from '../adopt-read.ts';
import type { AdoptConfig } from '../config.ts';
import { cardBody, issueBody, sameBlocks } from '../fields/description.ts';
import { listFor } from '../fields/status.ts';
import { adoptionSuspension } from '../gate.ts';
import { parseAdf, parseMarkdown, type Adf } from '../footer.ts';
import type { Pair } from '../store.ts';
import { LiveHarness, sent, waitFor } from './harness.ts';

const grey = [{type: 'textColor', attrs: {color: '#707070'}}];
const para = (text: string) => ({type: 'paragraph', content: [{type: 'text', text}]});
const unitoIssue = (short: string, rows: string[] = []) => ({type: 'paragraph', content: [
  {type: 'text', text: '┆'}, {type: 'text', text: 'Issue is synchronized with a ', marks: grey},
  {type: 'text', text: 'Trello card', marks: [{type: 'link', attrs: {href: `https://trello.com/c/${short}`}}, ...grey]},
  ...rows.flatMap(row => [{type: 'hardBreak'}, {type: 'text', text: '┆'}, {type: 'text', text: row, marks: grey}])
]});
const doc = (...content: Adf['content']): Adf => ({type: 'doc', version: 1, content});
const plainComment = (body: Adf) => JSON.stringify(body);

async function scenario(t: test.TestContext, rule: AdoptRule): Promise<void> {
  const lab = new LiveHarness([], {sync: true, pollIntervalMs: 3000});
  t.after(() => lab.finish());
  for (const reason of Object.values(lab.runtime.missing)) assert.fail(reason);
  // People are isolated: the lab Automations add members and assign issues on their own.
  lab.config.users = [];
  const jira = lab.driver.jira!, trello = lab.driver.trello!, config = lab.config, sep = config.titleSeparator, site = config.jira.site;
  const ownerField = (await trello.customFields()).find(field => field.name === 'Task owner')!;
  const label = async (name: string) => (await trello.labels()).find(l => l.name === name)!.id;
  const unitoCard = (key: string, title = '') => `┆Card is synchronized with this [Jira Task](${site}/browse/${key}${title})`;

  // Couples prepared without an engine: an issue, then its card (title with the key prefix), then the issue footer.
  async function couple(name: string, body: {card: string; issue: string}, options: {cardFooter?: 'plain' | 'divider' | 'titled' | 'none' | 'top'; rows?: string[]; closed?: boolean; issueLabels?: string[]} = {}) {
    const record = await lab.createIssue(name, doc(para(body.issue)), ['jt-sync-test', ...options.issueLabels ?? []]);
    const issue = await jira.issue(record.id);
    const list = listFor(config, issue.fields.status.id) ?? config.trello.defaultListId;
    const desc = options.cardFooter === 'top' ? `${unitoCard(issue.key, ' "\u200c"')}\n\n${body.card}` : undefined;
    const footer = options.cardFooter === 'none' ? '' : options.cardFooter === 'divider' ? `\n\n---\n\n${unitoCard(issue.key)}` : options.cardFooter === 'titled' ? `\n\n${unitoCard(issue.key, ' "‌"')}` : `\n\n${unitoCard(issue.key)}\n`;
    const card = sent(await trello.create(`${issue.key}${sep}${issue.fields.summary}`, list, desc ?? body.card + footer, undefined, options.closed));
    lab.records.push({provider: 'trello', id: card.id, url: card.url, name: card.name, cleaned: false});
    return {issue, card, body, rows: options.rows ?? []};
  }
  const equal = await couple('equal', {card: `Equal body ${lab.runId}`, issue: `Equal body ${lab.runId}`});
  const differ = await couple('differ', {card: 'Card body text', issue: 'Issue body text'}, {cardFooter: 'divider', issueLabels: ['Frontend_Development']});
  const titled = await couple('titled', {card: 'Titled body', issue: 'Titled body'}, {cardFooter: 'titled', rows: ['Task owner: A. Example']});
  const archived = await couple('archived', {card: 'Archived body', issue: 'Archived body'}, {closed: true});
  // Repairable by rule (a): the card has no footer, its title carries the key, only the issue links. Rule (b): the card footer is not last.
  const bare = await couple('bare', {card: 'Bare body', issue: 'Bare body'}, {cardFooter: 'none'});
  const inline = await couple('inline', {card: 'Inline body', issue: 'Inline body'}, {cardFooter: 'top'});
  // Planned as mutual; after the plan its card footer names another issue while the pair waits suspended (as an interrupted run leaves it).
  const contra = await couple('contra', {card: 'Contra body', issue: 'Contra body'});
  // A Jira attachment: the engine card footer gets an attachment row, which the readers and the gate must accept.
  const attached = await couple('attached', {card: 'Attached body', issue: 'Attached body'});
  sent(await jira.attachFile(attached.issue.id, 'jt-sync-test.txt', 'adoption attachment row'));
  sent(await trello.addLabel(differ.card.id, await label('Konzept')));
  const open = [equal, differ, titled, bare, inline, attached];
  // The Trello Automation sets the creator and Task owner on new cards; let it finish before anything is planned.
  await waitFor(() => Promise.all(open.map(c => trello.card(c.card.id))), cards => cards.every(card => card.customFieldItems?.some(item => item.idCustomField === ownerField.id && item.idValue)), {message: 'Automation did not set Task owner'});
  // Comments made before the adoption must never be copied.
  const oldCard = `Old card comment ${lab.runId}`, oldIssue = `Old issue comment ${lab.runId}`;
  sent(await trello.addComment(equal.card.id, oldCard));
  sent(await jira.addComment(equal.issue.id, doc(para(oldIssue))));
  // The issue footers come last, so every issue changed after its card (the changed-last rule lets Jira win).
  for (const c of [equal, differ, titled, archived, bare, inline, contra, attached]) sent(await jira.setDescription(c.issue.id, doc(para(c.body.issue), unitoIssue(c.card.shortLink, c.rows))));

  const {input} = await waitFor(() => readAdoptionInput(config as unknown as AdoptConfig), read => read.input.issues.length === 8 && read.input.cards.length === 8, {message: 'Jira search did not index the eight issues'});
  const plan = buildPlan(input);
  assert.deepEqual([plan.counts.mutualPairs, plan.counts.repairablePairs], [6, 2]);
  lab.store.acquireLock();
  const contraPair = lab.store.importPair(config.flow, contra.card.id, contra.issue.id, contra.issue.key, `https://trello.com/c/${contra.card.shortLink}`, adoptionSuspension);
  lab.store.releaseLock();
  // The new footer names an issue key that does not exist in the project.
  const contraDesc = `${contra.body.card}\n\n${unitoCard('DEMO-9999999')}\n`;
  sent(await trello.setDescription(contra.card.id, contraDesc));
  assert.deepEqual(plan.repairable.map(r => r.issue).sort(), [bare.issue.key, inline.issue.key].sort());

  const apply = async (): Promise<ApplyResult> => {
    lab.store.acquireLock();
    try {
      const {jira: j, trello: tr} = lab.runtime;
      // The archived handling comes from the application default (suspended).
      return await applyAdoption(config, plan, {...adoptionOptions(config, {rule: rule === 'trelloLeads' ? 'trello-leads' : 'last-change-wins'}), dryRun: false, store: lab.store, gate: lab.runtime.gate, jira: j!, trello: tr!,
        read: async () => (await readAdoptionInput(config as unknown as AdoptConfig)).input, clockOffsets: () => ({jira: j!.clockOffsetMs, trello: tr!.clockOffsetMs})});
    } finally { lab.store.releaseLock(); }
  };
  const result = await apply();
  assert.deepEqual([result.adopted.length, result.suspended.length, result.held], [6, 1, []]);
  assert.deepEqual(result.skipped.map(r => r.issue), [contra.issue.key]);
  assert.match(result.skipped[0].reason, /^changed since the plan/);
  assert.equal(lab.store.suspension(contraPair.id), adoptionSuspension, 'The contradicting pair stays suspended');
  assert.equal((await trello.card(contra.card.id)).desc, contraDesc, 'The contradicting footer is never overwritten');
  assert.deepEqual(result.repaired.map(r => r.issue).sort(), [bare.issue.key, inline.issue.key].sort());
  assert.deepEqual([result.footers.trello, result.footers.jira, result.footers.quietJira, result.quietRefused], [6, 6, 6, 0], 'Every issue footer was written with notifyUsers=false and accepted');
  const attachedCard = await trello.card(attached.card.id);
  assert.match(attachedCard.desc, /┆ \[jt-sync-test\.txt\]\(</, 'The card footer carries the Jira attachment row');
  const afterAdoption = lab.store.latestWriteId();
  const pairOf = (c: typeof equal) => lab.store.pairs(config.flow).find(p => p.card_id === c.card.id)!;
  for (const c of open) {
    const card = await trello.card(c.card.id), issue = await jira.issue(c.issue.id);
    assert.ok(parseMarkdown(card.desc).some(l => l.owned && l.id === issue.id) && parseAdf(issue.fields.description).some(l => l.owned && l.id === card.id), 'Engine footers on both sides');
    assert.equal(parseMarkdown(card.desc).length, 1, 'The Unito card footer is gone');
    assert.ok(sameBlocks(cardBody(card.desc).blocks, cardBody(c.body.card).blocks), 'Card body unchanged');
    assert.ok(sameBlocks(issueBody(issue.fields.description).blocks, issueBody(doc(para(c.body.issue))).blocks), 'Issue body unchanged');
    assert.deepEqual(lab.store.writesAfter(0, pairOf(c).id).map(w => w.field), ['footer', 'footer']);
    assert.deepEqual(lab.store.writesAfter(0, contraPair.id), []);
  }
  const archivedPair = pairOf(archived);
  assert.equal(lab.store.suspension(archivedPair.id), archivedSuspension);
  assert.deepEqual(lab.store.writesAfter(0, archivedPair.id), []);
  assert.ok((await trello.card(archived.card.id)).desc.includes(unitoCard(archived.issue.key)), 'The archived card keeps its Unito footer');

  await lab.start();
  const target = rule === 'trelloLeads' ? 'jira' : 'trello';
  const read = async (p: Pair) => ({card: await trello.card(p.card_id), issue: await jira.issue(p.issue_id)});
  const winnerBody = rule === 'trelloLeads' ? differ.body.card : differ.body.issue;
  const v = await waitFor(async () => { lab.assertHealthy(); return read(pairOf(differ)); }, v => sameBlocks(cardBody(v.card.desc).blocks, cardBody(winnerBody).blocks) && sameBlocks(issueBody(v.issue.fields.description).blocks, cardBody(winnerBody).blocks)
    && (rule === 'trelloLeads' ? !!v.issue.fields.labels?.includes('Konzept') && !v.issue.fields.labels.includes('Frontend_Development') : (v.card.labels ?? []).map(l => l.name).join() === 'Frontend Development'), {message: `The ${rule} winner did not reach the other side`});
  assert.equal(lab.store.pauseReason(config.flow), undefined);
  await Promise.all([...open, archived].map(c => lab.assertNoWritesForTwoCycles(pairOf(c))));
  const engineWrites = (c: typeof equal) => lab.store.writesAfter(afterAdoption, pairOf(c).id);
  assert.deepEqual(engineWrites(differ).map(w => w.provider).filter(p => p !== target), [], `Every engine write of the differing pair went to ${target}`);
  assert.deepEqual([...new Set(engineWrites(differ).map(w => w.field))].sort(), ['description', 'labels']);
  for (const c of [equal, titled, bare, inline, archived]) assert.deepEqual(engineWrites(c), [], 'Nothing written for equal fields or the archived pair');
  assert.equal(lab.store.suspension(archivedPair.id), archivedSuspension);
  void v;

  // Comments: a new one on each side is copied, the old ones are not.
  const newCard = `New card comment ${lab.runId}`, newIssue = `New issue comment ${lab.runId}`;
  sent(await trello.addComment(equal.card.id, newCard));
  sent(await jira.addComment(equal.issue.id, doc(para(newIssue))));
  await waitFor(() => jira.comments(equal.issue.id), list => list.some(c => plainComment(c.body).includes(newCard)), {message: 'New card comment not copied'});
  await waitFor(() => trello.comments(equal.card.id), list => list.some(c => c.data.text.includes(newIssue)), {message: 'New issue comment not copied'});
  // The lab's Trello Automation answers every comment without a mention with a comment of its own, also the engine's copy
  // of the issue comment. Those answers are copied like any comment; wait until the last one is before the quiet check.
  await waitFor(async () => ({list: await trello.comments(equal.card.id), links: lab.store.commentLinks(pairOf(equal).id)}), ({list, links}) => {
    const fresh = list.filter(c => Date.parse(c.date) >= Date.parse(list.find(item => item.data.text.includes(newCard))!.date));
    const known = new Set(links.flatMap(link => link.origin_provider === 'trello' ? [link.origin_id] : [link.destination_id]));
    return fresh.every(c => known.has(c.id)) && Date.now() - Math.max(...fresh.map(c => Date.parse(c.date))) > 10_000;
  }, {message: 'Comments of the lab Automation were not copied before the quiet check'});
  await lab.assertNoWritesForTwoCycles(pairOf(equal));
  assert.ok(!(await jira.comments(equal.issue.id)).some(c => plainComment(c.body).includes(oldCard)) && !(await trello.comments(equal.card.id)).some(c => c.data.text.includes(oldIssue)), 'Comments from before the adoption are not copied');
  // The lab Automations post comments of their own after the adoption; they are copied like any new comment, so no count is asserted.

  // A second run changes nothing.
  await lab.stop();
  const before = lab.store.latestWriteId();
  const again = await apply();
  assert.deepEqual([again.adopted.length, again.alreadyAdopted.length, again.suspended.length, again.held.length, again.skipped.length, lab.store.latestWriteId()], [0, 7, 0, 0, 1, before]);
  assert.equal(lab.store.suspension(contraPair.id), adoptionSuspension);
}

test('adopt-apply on the lab: Trello leads', {timeout: 1_200_000}, t => scenario(t, 'trelloLeads'));
test('adopt-apply on the lab: changed last wins', {timeout: 1_200_000}, t => scenario(t, 'lastChanged'));
