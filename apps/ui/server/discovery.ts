// VS3 live discovery: Trello lists, members and custom fields, Jira statuses, assignable users and create fields,
// read in-process with the flow's own credentials over a GET-only transport. No WriteGate, no Store, no engine CLI:
// every method other than GET is refused before it reaches the network. No URL, credential value or host path
// leaves this module; errors are fixed texts with the provider and the HTTP status.
import { compatibleCustomField, jiraFieldType, normalizeJiraSite, validJiraSite, type SyncConfig } from '../../sync/config.ts';
import { CredentialsError, readCredentials } from '../../sync/credentials.ts';
import { proposeFields, optionName } from '../../sync/fields/propose.ts';
import { proposeUsers } from '../../sync/users.ts';
import type { JiraField, JiraUser } from '../../sync/clients/jira.ts';
import type { TrelloCustomField, TrelloMember } from '../../sync/clients/trello.ts';
import type { FieldDiscovery, StatusDiscovery, UserDiscovery } from './api-types.ts';

export type Fetch = typeof fetch;
type Provider = 'jira' | 'trello';
export interface ProviderCredentials { jira: { email: string; token: string }; trello: { key: string; token: string } }
/** GET reads of one flow's provider routes (Jira /rest/api/3/..., Trello /1/...). */
export interface ProviderReader { jira<T>(route: string): Promise<T>; trello<T>(route: string): Promise<T> }
export type ReaderFactory = (config: SyncConfig) => ProviderReader;

export class DiscoveryError extends Error {
  constructor(readonly code: 'provider_error' | 'credentials_unavailable' | 'discovery_refused' | 'instance_not_configured', message: string) { super(message); }
}

const TRELLO_ORIGIN = 'https://api.trello.com';
const prefixes: Record<Provider, string> = { jira: '/rest/api/3/', trello: '/1/' };
const TIMEOUT_MS = 20_000;

/** Wraps fetch so that any method other than GET (or a request body) throws before the inner fetch is called. */
export function readOnlyFetch(inner: Fetch): Fetch {
  return (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'GET' || init?.body != null || (input instanceof Request && input.body !== null)) {
      return Promise.reject(new DiscoveryError('discovery_refused', `Discovery is read-only: ${method} refused before sending`));
    }
    return inner(input, init);
  };
}

const failure = (provider: Provider, status: number) => {
  const name = provider === 'jira' ? 'Jira' : 'Trello';
  const text = status === 401 || status === 403 ? 'refused the flow credentials' : status === 404 ? 'does not know this board, project or issue type'
    : status === 429 ? 'rate limited the read; try again in a minute' : status >= 500 ? 'is unavailable' : 'refused the read';
  return new DiscoveryError('provider_error', `${name} ${text} (HTTP ${status})`);
};

/** GET-only reader with the given credentials; fetch and jiraSite are injectable for tests and pnpm ui:dev. */
export function providerReader(credentials: ProviderCredentials, fetchFn: Fetch = fetch, jiraSite?: string | null): ProviderReader {
  const guarded = readOnlyFetch(fetchFn);
  const read = async <T>(provider: Provider, route: string): Promise<T> => {
    let origin: string;
    if (provider === 'trello') {
      origin = TRELLO_ORIGIN;
    } else {
      if (!jiraSite || !validJiraSite(jiraSite)) {
        throw new DiscoveryError('instance_not_configured', 'No Jira Cloud site configured: set JT_SYNC_JIRA_SITE or configure instance.json');
      }
      origin = normalizeJiraSite(jiraSite);
    }
    const url = new URL(route, origin);
    if (!route.startsWith('/') || route.startsWith('//') || url.origin !== origin || !url.pathname.startsWith(prefixes[provider])) throw new DiscoveryError('discovery_refused', 'Invalid provider route');
    const headers: Record<string, string> = { Accept: 'application/json' };
    // English names whatever the account's language, as the engine reads them: the wizard matches statuses by name.
    if (provider === 'jira') Object.assign(headers, { Authorization: `Basic ${Buffer.from(`${credentials.jira.email}:${credentials.jira.token}`).toString('base64')}`, 'Accept-Language': 'en', 'X-Force-Accept-Language': 'true' });
    else { url.searchParams.set('key', credentials.trello.key); url.searchParams.set('token', credentials.trello.token); }
    let response: Response;
    try {
      response = await guarded(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      if (error instanceof DiscoveryError) throw error;
      throw new DiscoveryError('provider_error', `${provider === 'jira' ? 'Jira' : 'Trello'} read failed (no answer within ${TIMEOUT_MS / 1000} s or no connection)`);
    }
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw failure(provider, response.status); }
    try { return await response.json() as T; } catch { throw new DiscoveryError('provider_error', `${provider === 'jira' ? 'Jira' : 'Trello'} answered with invalid JSON`); }
  };
  return { jira: route => read('jira', route), trello: route => read('trello', route) };
}

/** Production: the flow's credential files, read only when a discovery runs. The file name never leaves. */
export function fileCredentials(config: SyncConfig): ProviderCredentials {
  try {
    const jira = readCredentials(config.jira.credentialsFile, ['JIRA_EMAIL', 'JIRA_API_TOKEN'] as const);
    const trello = readCredentials(config.trello.credentialsFile, ['TRELLO_API_KEY', 'TRELLO_API_TOKEN'] as const);
    return { jira: { email: jira.JIRA_EMAIL, token: jira.JIRA_API_TOKEN }, trello: { key: trello.TRELLO_API_KEY, token: trello.TRELLO_API_TOKEN } };
  } catch (error) {
    if (error instanceof CredentialsError) throw new DiscoveryError('credentials_unavailable', 'The credential files of this flow are missing, unreadable or incomplete on the host');
    throw error;
  }
}
export const credentialReader: ReaderFactory = config => providerReader(fileCredentials(config), fetch, config.jira.site);

// ---- Reads -------------------------------------------------------------------------------------
const board = (c: SyncConfig) => encodeURIComponent(c.trello.boardId);
const project = (c: SyncConfig) => encodeURIComponent(c.jira.projectKey);

async function assignable(c: SyncConfig, r: ProviderReader): Promise<JiraUser[]> {
  const result: JiraUser[] = [];
  for (let start = 0; start < 5000; start += 100) {
    const page = await r.jira<JiraUser[]>(`/rest/api/3/user/assignable/search?project=${project(c)}&startAt=${start}&maxResults=100`);
    result.push(...page.filter(user => user.accountType === 'atlassian' && user.active !== false).map(({ accountId, displayName }) => ({ accountId, displayName })));
    if (page.length < 100) break;
  }
  return result;
}
async function createFields(c: SyncConfig, r: ProviderReader): Promise<JiraField[]> {
  const fields: JiraField[] = [];
  for (let startAt = 0; startAt < 5000; ) {
    const page = await r.jira<{ fields: (Omit<JiraField, 'id'> & { fieldId: string })[]; total: number }>(
      `/rest/api/3/issue/createmeta/${encodeURIComponent(c.jira.projectId)}/issuetypes/${encodeURIComponent(c.jira.issueType.id)}?startAt=${startAt}&maxResults=100`);
    fields.push(...page.fields.map(({ fieldId, name, schema, allowedValues }) => ({ id: fieldId, name, schema, allowedValues })));
    startAt += page.fields.length;
    if (!page.fields.length || startAt >= page.total) break;
  }
  return fields;
}

export async function discoverStatuses(c: SyncConfig, r: ProviderReader): Promise<StatusDiscovery> {
  const [lists, types] = await Promise.all([
    r.trello<{ id: string; name: string; closed: boolean; pos: number }[]>(`/1/boards/${board(c)}/lists?filter=all&fields=name,closed,pos`),
    r.jira<{ id: string; statuses: { id: string; name: string; statusCategory?: { key?: string } }[] }[]>(`/rest/api/3/project/${project(c)}/statuses`)
  ]);
  const type = types.find(item => item.id === c.jira.issueType.id);
  if (!type) throw new DiscoveryError('provider_error', `Jira project ${c.jira.projectKey} has no statuses for issue type ${c.jira.issueType.name}`);
  return {
    readAt: new Date().toISOString(),
    lists: [...lists].sort((a, b) => a.pos - b.pos).map(({ id, name, closed }) => ({ id, name, closed })),
    statuses: type.statuses.map(s => ({ id: s.id, name: s.name, category: s.statusCategory?.key ?? 'undefined' }))
  };
}

export async function discoverUsers(c: SyncConfig, r: ProviderReader): Promise<UserDiscovery> {
  const [members, users, me, myself] = await Promise.all([
    r.trello<TrelloMember[]>(`/1/boards/${board(c)}/members?fields=fullName`).then(list => list.map(({ id, fullName }) => ({ id, fullName }))),
    assignable(c, r),
    r.trello<TrelloMember>('/1/members/me?fields=fullName'),
    r.jira<JiraUser>('/rest/api/3/myself')
  ]);
  const existing = c.users ?? [];
  const proposal = proposeUsers(members, users, existing, { trello: { id: me.id, fullName: me.fullName }, jira: { accountId: myself.accountId, displayName: myself.displayName } });
  const onBoard = new Set(members.map(m => m.id));
  const known = new Set(existing.map(u => u.trelloMemberId));
  return {
    readAt: new Date().toISOString(),
    users: [
      ...existing.map(u => ({ ...u, isNew: false, onBoard: onBoard.has(u.trelloMemberId) })),
      ...proposal.users.filter(u => !known.has(u.trelloMemberId)).map(u => ({ ...u, confirmed: false, isNew: true, onBoard: true }))
    ],
    members: members.map(m => ({ id: m.id, name: m.fullName })),
    jiraUsers: users.map(u => ({ id: u.accountId, name: u.displayName })),
    noMatch: proposal.noMatch, tokenOwner: proposal.tokenOwner ?? null
  };
}

export async function discoverFields(c: SyncConfig, r: ProviderReader): Promise<FieldDiscovery> {
  const [trello, jira] = await Promise.all([r.trello<TrelloCustomField[]>(`/1/boards/${board(c)}/customFields`), createFields(c, r)]);
  const proposal = proposeFields(trello, jira);
  const option = (value: { id?: string; name?: string; value?: string }) => ({ id: value.id ?? optionName(value) ?? '', name: optionName(value) ?? value.id ?? '' });
  return {
    readAt: new Date().toISOString(),
    trello: trello.map(f => ({ id: f.id, name: f.name, type: f.type, options: (f.options ?? []).map(o => ({ id: o.id, name: o.value.text })) })),
    jira: jira.map(f => ({ id: f.id, name: f.name, schema: f.schema, kind: jiraFieldType(f.schema) ?? null, options: (f.allowedValues ?? []).map(option) })),
    compatible: Object.fromEntries(trello.map(t => [t.id, jira.filter(j => compatibleCustomField(t.type, j.schema)).map(j => j.id)])),
    proposals: proposal.mappings.map(m => ({ trello: m.trello, jira: m.jira, options: m.options.map(o => ({ trello: o.trello, jira: o.jira.map(option) })) })),
    unmapped: proposal.unmapped
  };
}

export const discoveryKinds = { statuses: discoverStatuses, users: discoverUsers, fields: discoverFields } as const;
export type DiscoveryKind = keyof typeof discoveryKinds;
