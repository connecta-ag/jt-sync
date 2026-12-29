// The intake write budget: pure, so the web UI's settings editor computes the same number as validateConfig.
import type { SyncConfig } from './config.ts';

export const intakeLimit = 40;
export const intakeDefault = 3;
/**
 * Worst case writes one new record causes in the cycle that creates its counterpart, by origin, from the handlers'
 * write paths and without a human edit in between.
 * Card origin: copy cleanup 2 (title, description); create 1; title handler 2 (card prefix and card footer; the issue
 * is created with its footer, so no issue footer write); description 1; status 1 (transition); people 1 when users are
 * mapped; labels 1 (one Jira label update); due 1; footer rows 1 (issue side; the new issue has no attachments, so no
 * card rows); custom fields 1 per mapping.
 * Issue origin: cleanup 1; create 1; title handler 1 (issue footer; the card is created with prefix and footer);
 * description 1; status 0 (the card is created in the list of the issue status); people 1 when mapped; labels
 * 1 per mapped Jira label, 2 with board label creation; due 1; footer rows 1 (card side; the new card has no
 * attachments or field values); custom fields 1 per mapping.
 * Owner field, either origin: 1 more. The people handler writes once per pair and cycle, and the owner rule's write
 * follows a member it added first (the owner, or the assignee whose owner option fills the new card), so a new record
 * can carry one people write into the next cycle, next to that cycle's own intake.
 */
export function intakeWrites(c: Pick<SyncConfig, 'users' | 'customFields' | 'labels'> & {owner?: unknown}, origin: 'trello' | 'jira', jiraLabels = 1): number {
  const people = (c.users?.some(user => user.confirmed) ? 1 : 0) + (c.owner ? 1 : 0), custom = c.customFields?.length ?? 0;
  return origin === 'trello' ? 2 + 1 + 2 + 1 + 1 + people + 1 + 1 + 1 + custom
    : 1 + 1 + 1 + 1 + 0 + people + jiraLabels * (c.labels?.createMissingBoardLabels ? 2 : 1) + 1 + 1 + custom;
}
/** The configuration's worst case per record: an issue counted with one label write; more labels take more intake slots. */
export const intakeWorstCase = (c: Pick<SyncConfig, 'users' | 'customFields' | 'labels'> & {owner?: unknown}) => Math.max(intakeWrites(c, 'trello'), intakeWrites(c, 'jira'));
