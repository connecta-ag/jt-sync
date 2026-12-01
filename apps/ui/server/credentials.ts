// VS5 credentials: who each credential file signs in as (GET whoami over the read-only transport of discovery.ts),
// grouped by fingerprint, and write-only changes. Candidate values are checked in memory (format, then whoami) and go
// to the root helper (host-ui-action.sh set-credentials) on the job's socket line only: never into a response, a log
// line, a job record or a file of this service. No credential file path leaves this module.
import type {
  CredentialAccount, CredentialCandidate, CredentialGroup, CredentialIdentity, CredentialsResponse, CredentialTestResult, FlowCredentials, ProviderName, SharedCredential
} from './api-types.ts';
import { Conflict } from './control.ts';
import { DiscoveryError, providerReader, type Fetch, type ProviderCredentials } from './discovery.ts';
import { BadRequest, discoverFlows, instanceSite, type FlowSource } from './flows.ts';
import { flowCredentialDir, readCredentialFile, sharedCredentialDir, type CredentialFile } from './fingerprint.ts';

export const PROVIDERS = ['jira', 'trello'] as const;
export const SHARED_TARGET = 'shared';
const providerName = (provider: ProviderName) => provider === 'jira' ? 'Jira' : 'Trello';

/** The value rule of set-credentials (host-ui-action.sh checks it again): one token-like line, nothing the parser strips. */
export function credentialValueOk(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,1024}$/.test(value) && !/[#"'`$\\]/.test(value);
}
const valueRule = 'one line of 1 to 1024 printable characters without spaces, quotes, #, $, backslash or backtick';

/** Checks a candidate body ({provider, email, apiToken} or {provider, apiKey, apiToken}); errors never quote a value. */
export function candidateOf(input: Record<string, unknown>): CredentialCandidate {
  const provider = input.provider;
  if (provider !== 'jira' && provider !== 'trello') throw new BadRequest('provider must be jira or trello');
  const fields = provider === 'jira' ? ['email', 'apiToken'] : ['apiKey', 'apiToken'];
  const extra = Object.keys(input).filter(key => key !== 'provider' && !fields.includes(key));
  if (extra.length) throw new BadRequest(`Unknown field for ${providerName(provider)} credentials: ${extra.map(key => key.replace(/[^A-Za-z0-9_]/g, '').slice(0, 32)).join(', ')}`);
  for (const field of fields) if (!credentialValueOk(input[field])) throw new BadRequest(`${field} must be ${valueRule}`);
  if (provider === 'jira') {
    if (!/^[^@]+@[^@]+\.[^@]+$/.test(input.email as string)) throw new BadRequest('email must be the e-mail address of the Jira account');
    return { provider, email: input.email as string, apiToken: input.apiToken as string };
  }
  return { provider, apiKey: input.apiKey as string, apiToken: input.apiToken as string };
}
const valuesOf = (candidate: CredentialCandidate): Record<string, string> => candidate.provider === 'jira'
  ? { JIRA_EMAIL: candidate.email, JIRA_API_TOKEN: candidate.apiToken } : { TRELLO_API_KEY: candidate.apiKey, TRELLO_API_TOKEN: candidate.apiToken };

const text = (value: unknown, max = 200) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '';
/** GET /rest/api/3/myself or /1/members/me with these values, in memory; throws DiscoveryError on a refusal. */
export async function whoami(provider: ProviderName, values: Record<string, string>, fetchFn: Fetch = fetch, jiraSite?: string | null): Promise<CredentialAccount> {
  const credentials: ProviderCredentials = provider === 'jira'
    ? { jira: { email: values.JIRA_EMAIL!, token: values.JIRA_API_TOKEN! }, trello: { key: '', token: '' } }
    : { jira: { email: '', token: '' }, trello: { key: values.TRELLO_API_KEY!, token: values.TRELLO_API_TOKEN! } };
  const reader = providerReader(credentials, fetchFn, jiraSite);
  if (provider === 'jira') {
    const me = await reader.jira<{ accountId?: unknown; displayName?: unknown; emailAddress?: unknown }>('/rest/api/3/myself');
    return { displayName: text(me.displayName), username: text(me.emailAddress) || null, accountId: text(me.accountId, 128) };
  }
  const me = await reader.trello<{ id?: unknown; fullName?: unknown; username?: unknown }>('/1/members/me?fields=fullName,username');
  return { displayName: text(me.fullName), username: text(me.username) || null, accountId: text(me.id, 128) };
}
/** A fixed text with the provider and the HTTP status; the reader's texts speak of a flow's credentials. */
function verifyError(provider: ProviderName, error: unknown): string {
  if (!(error instanceof DiscoveryError)) return `${providerName(provider)} answered unexpectedly`;
  return error.message.replace('refused the flow credentials', 'refused these credentials').replace('does not know this board, project or issue type', 'did not find the account');
}
async function verify(provider: ProviderName, values: Record<string, string>, fetchFn: Fetch | undefined, jiraSite?: string | null): Promise<CredentialTestResult> {
  try { return { ok: true, account: await whoami(provider, values, fetchFn, jiraSite) }; }
  catch (error) { return { ok: false, error: verifyError(provider, error) }; }
}

/** POST /api/v1/credentials/test: the candidate's account, or why the provider refused it. Nothing is kept. */
export async function testCredentials(input: Record<string, unknown>, fetchFn?: Fetch, jiraSite?: string | null): Promise<CredentialTestResult> {
  const candidate = candidateOf(input);
  if (candidate.provider === 'jira' && !jiraSite) {
    throw new Conflict('instance_not_configured', 'No Jira Cloud site configured: set JT_SYNC_JIRA_SITE or configure instance.json');
  }
  return verify(candidate.provider, valuesOf(candidate), fetchFn, jiraSite);
}

/** GET /api/v1/credentials: shared and per-flow identities; one whoami per (provider, site, fingerprint). */
export async function listCredentials(source: FlowSource, fetchFn?: Fetch, now = Date.now()): Promise<CredentialsResponse> {
  const flows = discoverFlows(source);
  const defaultSite = instanceSite(source) ?? null;
  const checks = new Map<string, Promise<CredentialTestResult>>();
  const identity = async (provider: ProviderName, file: CredentialFile, site?: string | null): Promise<CredentialIdentity> => {
    if (file.state === 'missing') return { status: 'missing', fingerprint: null, account: null };
    if (file.state === 'invalid') return { status: 'invalid', fingerprint: null, account: null, error: file.error };
    const key = `${provider}:${provider === 'jira' ? (site ?? '') : ''}:${file.fingerprint}`;
    let check = checks.get(key);
    if (!check) checks.set(key, check = verify(provider, file.values, fetchFn, site));
    const result = await check;
    return result.ok ? { status: 'ok', fingerprint: file.fingerprint, account: result.account }
      : { status: 'invalid', fingerprint: file.fingerprint, account: null, error: result.error };
  };
  const sharedDir = sharedCredentialDir(source.etcDir);
  const [sharedJira, sharedTrello, perFlow] = await Promise.all([
    identity('jira', readCredentialFile(sharedDir, 'jira'), defaultSite), identity('trello', readCredentialFile(sharedDir, 'trello')),
    Promise.all(flows.map(async found => {
      const dir = flowCredentialDir(source.etcDir, found.flow);
      const site = found.config?.jira.site ?? defaultSite;
      const [jira, trello] = await Promise.all([identity('jira', readCredentialFile(dir, 'jira'), site), identity('trello', readCredentialFile(dir, 'trello'))]);
      return { found, jira, trello };
    }))
  ]);
  const same = (a: CredentialIdentity, b: CredentialIdentity) => a.fingerprint !== null && a.fingerprint === b.fingerprint;
  const list: FlowCredentials[] = perFlow.map(({ found, jira, trello }) => ({
    flow: found.flow, label: found.label ?? found.config?.jira.projectKey ?? found.flow, jira, trello,
    usesSharedJira: same(jira, sharedJira), usesSharedTrello: same(trello, sharedTrello)
  }));
  const shared = (provider: ProviderName, id: CredentialIdentity): SharedCredential =>
    ({ provider, ...id, matchingFlows: list.filter(flow => same(flow[provider], id)).map(flow => flow.flow) });
  const groups = new Map<string, CredentialGroup>();
  for (const [provider, id, flow] of [
    ...PROVIDERS.map(provider => [provider, provider === 'jira' ? sharedJira : sharedTrello, null] as const),
    ...list.flatMap(flow => PROVIDERS.map(provider => [provider, flow[provider], flow.flow] as const))
  ]) {
    if (id.fingerprint === null) continue;
    const key = `${provider}:${id.fingerprint}`;
    const group = groups.get(key) ?? { provider, ...id, fingerprint: id.fingerprint, flows: [], shared: false };
    if (flow === null) group.shared = true; else group.flows.push(flow);
    groups.set(key, group);
  }
  return {
    readAt: new Date(now).toISOString(), shared: { jira: shared('jira', sharedJira), trello: shared('trello', sharedTrello) },
    groups: [...groups.values()].sort((a, b) => a.provider.localeCompare(b.provider) || Number(b.shared) - Number(a.shared) || b.flows.length - a.flows.length),
    flows: list
  };
}

/** PUT /api/v1/credentials/:target (shared or a flow): verified by whoami before any job starts. */
export async function credentialChange(input: Record<string, unknown>, fetchFn?: Fetch, jiraSite?: string | null):
  Promise<{ ok: true; candidate: CredentialCandidate } | { ok: false; error: string }> {
  const candidate = candidateOf(input);
  if (candidate.provider === 'jira' && !jiraSite) {
    throw new Conflict('instance_not_configured', 'No Jira Cloud site configured: set JT_SYNC_JIRA_SITE or configure instance.json');
  }
  const result = await verify(candidate.provider, valuesOf(candidate), fetchFn, jiraSite);
  return result.ok ? { ok: true, candidate } : { ok: false, error: result.error };
}

/** POST /api/v1/flows/:flow/credentials/use-shared: the providers to copy; refused while a shared file is missing. */
export function useSharedProviders(source: FlowSource, input: Record<string, unknown>): ProviderName[] {
  const extra = Object.keys(input).filter(key => key !== 'providers');
  if (extra.length) throw new BadRequest('Only providers may be given');
  const requested = input.providers ?? [...PROVIDERS];
  if (!Array.isArray(requested) || !requested.length || requested.some(p => p !== 'jira' && p !== 'trello') || new Set(requested).size !== requested.length)
    throw new BadRequest('providers must be a non-empty list of jira and trello');
  const dir = sharedCredentialDir(source.etcDir);
  for (const provider of requested as ProviderName[]) {
    const file = readCredentialFile(dir, provider);
    if (file.state !== 'ok') throw new Conflict('shared_missing', `No usable shared ${providerName(provider)} credentials yet: set them under Shared default accounts first`);
  }
  return PROVIDERS.filter(provider => (requested as string[]).includes(provider));
}
