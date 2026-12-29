import { footerFieldsOf } from './footer-fields.ts';
import type { CycleContext } from './engine.ts';
import { appendAdf, appendMarkdown, canonicalUrl, FooterError, footerOptions, type AttachmentLink, type FooterOptions } from './footer.ts';
import { cardLink, issueLink, loadPair, perPair, remember } from './pair-records.ts';
import { jiraQuietly } from './quiet.ts';
import { ProviderError } from './http.ts';
import type { Pair } from './store.ts';

/** Keep provider URLs, never a download redirect or credentials. */
export function attachmentUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password
      || [...url.searchParams.keys()].some(key => /token|key|signature|credential|expires|auth|secret|^sig$|^jwt$|^policy$/i.test(key))) return;
    return url.href;
  } catch { return; }
}
export function attachmentLinks(items: AttachmentLink[], counterpart: string, opts: FooterOptions = {}): AttachmentLink[] {
  const files = items.flatMap(item => {
    const url = attachmentUrl(item.url);
    if (!url) throw new FooterError('Attachment has an unsafe or temporary URL; footer held');
    try { if (canonicalUrl(url, opts) === canonicalUrl(counterpart, opts)) return []; } catch { /* File or external link. */ }
    return [{name: item.name.replace(/[\r\n]+/g, ' ').trim() || 'Attachment', url}];
  }).sort((a, b) => a.url.localeCompare(b.url) || a.name.localeCompare(b.name));
  return [...files.slice(0, 20), ...(files.length > 20 ? [{name: `and ${files.length - 20} more on ${counterpart.startsWith('https://trello.com/') ? 'Jira' : 'Trello'}`, url: '', more: true}] : [])];
}

async function syncPair(c: CycleContext, pair: Pair): Promise<void> {
  const loaded = await loadPair(c, pair);
  if (!loaded) return;
  let {card, issue} = loaded;
  if (c.store.holdReason('jira', issue.id, 'footer')?.startsWith('Provider rejected the footer')) return;
  const jira = c.runtime.jira!, trello = c.runtime.trello!, fo = footerOptions(c.config);
  try {
    const onCard = [...await footerFieldsOf(c, card), ...attachmentLinks((card.attachments ?? []).map(file => ({name: file.name, url: file.url})), jira.url(issue.key), fo)];
    const onIssue = attachmentLinks((issue.fields.attachment ?? []).map(file => ({name: file.filename, url: `${c.config.jira.site}/rest/api/3/attachment/content/${encodeURIComponent(file.id)}`})), card.url, fo);
    const desc = appendMarkdown(card.desc, issueLink(c, issue), onIssue, fo);
    if (desc !== card.desc) {
      const result = await trello.setDescription(card.id, desc, {pair: pair.id, expected: card.desc, footerLink: issueLink(c, issue), footerAttachments: onIssue});
      if (!result.sent) return;
      card = remember(c, await trello.card(card.id));
      if (card.desc !== desc) throw new FooterError('Attachment footer read-back differs');
    }
    const description = appendAdf(issue.fields.description, cardLink(card, fo), onCard, fo);
    if (JSON.stringify(description) !== JSON.stringify(issue.fields.description)) {
      const result = await jiraQuietly(c, quiet => jira.setDescription(issue.id, description, {pair: pair.id, expected: issue.fields.description, footerLink: cardLink(card, fo), footerAttachments: onCard, ...(quiet ? {quiet} : {})}));
      if (!result.sent) return;
      issue = remember(c, await jira.issue(issue.id));
      if (JSON.stringify(issue.fields.description) !== JSON.stringify(description)) throw new FooterError('Attachment footer read-back differs');
    }
    c.store.clearHold('jira', issue.id, 'footer');
  } catch (error) {
    if (error instanceof ProviderError && error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 429) {
      c.store.hold('jira', issue.id, 'footer', `Provider rejected the footer (HTTP ${error.status}); reactivate the pair after checking both sides`); return;
    }
    if (!(error instanceof FooterError)) throw error;
    c.store.hold('jira', issue.id, 'footer', error.message);
  }
}
export const attachmentsHandler = perPair('attachments', syncPair);
