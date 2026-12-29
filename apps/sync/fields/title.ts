import type { CycleContext } from '../engine.ts';
import { appendAdf, appendMarkdown, footerOptions, parseAdf, parseMarkdown, FooterError } from '../footer.ts';
import { syncField } from '../field-sync.ts';
import { changedAt, cardLink, issueLink, loadPair, perPair, remember } from '../pair-records.ts';
import { jiraQuietly } from '../quiet.ts';
import type { Pair } from '../store.ts';
import { cardTitle, humanTitle, validTitle } from '../title.ts';

async function syncPair(c: CycleContext, pair: Pair): Promise<void> {
  const jira = c.runtime.jira!, trello = c.runtime.trello!;
  const loaded = await loadPair(c, pair);
  if (!loaded) return;
  let {card, issue} = loaded;
  const base = c.store.baseline(pair.id, 'title');
  if (!base || base.heldReason) return;
  const ct = humanTitle(card.name, issue.key, c.config.titleSeparator), jt = issue.fields.summary;
  if (!validTitle(ct) || !validTitle(jt)) {c.store.hold('trello', card.id, 'title', 'Title is empty, multiline or longer than 255 characters'); return;}
  c.store.clearHold('trello', card.id, 'title');
  const result = await syncField({
    baseline: base.value as string, jiraBaseline: base.jiraValue as string,
    trello: {value: ct, updatedAt: changedAt(c, card)}, jira: {value: jt, updatedAt: changedAt(c, issue)},
    async write(target, value) {
      const response = target === 'jira'
        ? await jira.setSummary(issue.id, value, {pair: pair.id, oldValue: issue.fields.summary, expected: issue.fields.summary})
        : await trello.setName(card.id, cardTitle(value, issue.key, c.config.titleSeparator), {pair: pair.id, oldValue: card.name, expected: card.name});
      return response.sent;
    },
    async readBack(target) {
      if (target === 'jira') {issue = remember(c, await jira.issue(issue.id)); return issue.fields.summary;}
      card = remember(c, await trello.card(card.id)); return humanTitle(card.name, issue.key, c.config.titleSeparator);
    },
    store: value => c.store.setBaseline(pair.id, 'title', value)
  });
  if (!result.settled) return;
  // Restore only the exact current prefix, even when a person removed/damaged it.
  const expected = cardTitle(result.value, issue.key, c.config.titleSeparator);
  if (card.name !== expected) {
    const response = await trello.setName(card.id, expected, {pair: pair.id, oldValue: card.name, expected: card.name});
    if (!response.sent) return;
    card = remember(c, await trello.card(card.id));
    if (card.name !== expected) return;
    c.store.setBaseline(pair.id, 'title', humanTitle(card.name, issue.key, c.config.titleSeparator));
  }
  if (c.store.holdReason('jira', issue.id, 'footer')?.startsWith('Provider rejected the footer')) return;
  const fo = footerOptions(c.config);
  try {
    const desc = appendMarkdown(card.desc, issueLink(c, issue), undefined, fo);
    if (desc !== card.desc) {
      const response = await trello.setDescription(card.id, desc, {pair: pair.id, oldValue: card.desc, expected: card.desc, footerLink: issueLink(c, issue)});
      if (!response.sent) return;
      if (!parseMarkdown(remember(c, await trello.card(card.id)).desc, fo).some(link => link.owned && link.id === issue.id)) throw new FooterError('Card footer read-back differs');
    }
    const description = appendAdf(issue.fields.description, cardLink(card, fo), undefined, fo);
    if (JSON.stringify(description) !== JSON.stringify(issue.fields.description)) {
      const response = await jiraQuietly(c, quiet => jira.setDescription(issue.id, description, {pair: pair.id, oldValue: issue.fields.description, expected: issue.fields.description, footerLink: cardLink(card, fo), ...(quiet ? {quiet} : {})}));
      if (!response.sent) return;
      if (!parseAdf(remember(c, await jira.issue(issue.id)).fields.description, fo).some(link => link.owned && link.id === card.id)) throw new FooterError('Issue footer read-back differs');
    }
    c.store.clearHold('jira', issue.id, 'footer');
    c.store.setCursor(c.config.flow, `pairSettled:${pair.id}`, {title: result.value, cardName: expected});
  } catch (error) {
    if (!(error instanceof FooterError)) throw error;
    c.store.hold('jira', issue.id, 'footer', error.message);
  }
}

export const titleHandler = perPair('title', syncPair);
