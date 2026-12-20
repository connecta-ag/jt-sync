import type { SyncConfig } from './config.ts';
import { CredentialsError, readCredentials } from './credentials.ts';
import { Store, type Provider } from './store.ts';
import { Http, type HttpOptions } from './http.ts';
import { WriteGate } from './gate.ts';
import { JiraClient } from './clients/jira.ts';
import { TrelloClient } from './clients/trello.ts';

export function createRuntime(config: SyncConfig, store: Store, options: HttpOptions & {log?: (message: string) => void; pauseReason?: () => string | undefined} = {}) {
  const missing: Partial<Record<Provider, string>> = {};
  const httpOptions: HttpOptions = {
    ...options,
    onRateLimit: options.onRateLimit ?? (options.log ? ({provider, waitMs}) => options.log?.(`${provider} 429: waiting ${Math.ceil(waitMs / 1000)}s`) : undefined)
  };
  let jiraHttp: Http | undefined;
  let trelloHttp: Http | undefined;
  try {
    const credentials = readCredentials(config.jira.credentialsFile, ['JIRA_EMAIL', 'JIRA_API_TOKEN'] as const);
    jiraHttp = new Http('jira', {email: credentials.JIRA_EMAIL, token: credentials.JIRA_API_TOKEN}, {...httpOptions, jiraSite: config.jira.site});
  } catch (error) { if (!(error instanceof CredentialsError)) throw error; missing.jira = error.message; }
  try {
    const credentials = readCredentials(config.trello.credentialsFile, ['TRELLO_API_KEY', 'TRELLO_API_TOKEN'] as const);
    trelloHttp = new Http('trello', {key: credentials.TRELLO_API_KEY, token: credentials.TRELLO_API_TOKEN}, httpOptions);
  } catch (error) { if (!(error instanceof CredentialsError)) throw error; missing.trello = error.message; }
  const gate = new WriteGate(config, store, {jira: jiraHttp, trello: trelloHttp}, {now: options.now, log: options.log, pauseReason: options.pauseReason});
  return {
    gate, missing,
    flushCounters: () => {for (const http of [jiraHttp, trelloHttp]) http?.flushCounters(rows => store.addRequestCounters(rows));},
    jira: jiraHttp ? new JiraClient(config, jiraHttp, gate) : undefined,
    trello: trelloHttp ? new TrelloClient(config, trelloHttp, gate) : undefined
  };
}
export type Runtime = ReturnType<typeof createRuntime>;
export function requireClients(runtime: Runtime): {jira: JiraClient; trello: TrelloClient} {
  if (!runtime.jira || !runtime.trello) throw new CredentialsError(Object.values(runtime.missing).join('; '));
  return {jira: runtime.jira, trello: runtime.trello};
}
