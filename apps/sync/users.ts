import type { UserMapEntry } from './config.ts';
import type { JiraUser } from './clients/jira.ts';
import type { TrelloMember } from './clients/trello.ts';

/** Case, accents, spacing and word order do not matter ("Example Alice" matches "Alice Example"). */
export const nameKey = (name: string) => name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/\s+/).filter(Boolean).sort().join(' ');

export interface UserProposal { users: UserMapEntry[]; noMatch: {trello: string[]; jira: string[]}; tokenOwner?: string }

/** Matches board members and assignable Jira users by name. Existing confirmations are kept; everything else stays unconfirmed. */
export function proposeUsers(members: TrelloMember[], users: JiraUser[], existing: UserMapEntry[] = [], owner?: {trello: TrelloMember; jira: JiraUser}): UserProposal {
  const result: UserMapEntry[] = [], matchedJira = new Set<string>();
  for (const member of members) {
    const key = nameKey(member.fullName);
    const jira = users.filter(user => nameKey(user.displayName) === key);
    // A name shared by several people on either side is not a match.
    if (jira.length !== 1 || members.filter(other => nameKey(other.fullName) === key).length !== 1) continue;
    matchedJira.add(jira[0].accountId);
    const confirmed = existing.some(entry => entry.confirmed && entry.trelloMemberId === member.id && entry.jiraAccountId === jira[0].accountId);
    result.push({trelloMemberId: member.id, jiraAccountId: jira[0].accountId, displayName: member.fullName, confirmed});
  }
  const matched = new Set(result.map(entry => entry.trelloMemberId));
  const tokenOwner = owner && result.some(entry => entry.trelloMemberId === owner.trello.id && entry.jiraAccountId === owner.jira.accountId) ? owner.trello.fullName : undefined;
  return {users: result, noMatch: {trello: members.filter(m => !matched.has(m.id)).map(m => m.fullName), jira: users.filter(u => !matchedJira.has(u.accountId)).map(u => u.displayName)}, ...(tokenOwner ? {tokenOwner} : {})};
}
