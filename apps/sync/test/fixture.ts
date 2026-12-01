import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { loadConfig } from '../config.ts';
import { WriteGate } from '../gate.ts';
import { Http, type Fetch } from '../http.ts';
import { Store } from '../store.ts';

/** The synthetic flow every unit test runs on: example.atlassian.net, project DEMO (20001), board AbCd1234. */
export const demoConfigFile = fileURLToPath(new URL('./demo-flow.json', import.meta.url));
/** The demo configuration as loadConfig returns it; approved: an explicit registry, else standalone mode. */
export const demoConfig = (dryRun = false, approved?: Parameters<typeof loadConfig>[2]) => loadConfig(demoConfigFile, dryRun, approved);
/** The registry entry of the demo flow, for tests that enforce an approved list. */
export const demoEntry = Object.freeze({flow: 'demo-flow', label: 'the demo flow', jiraSite: 'https://example.atlassian.net', boardId: '000000000000000000000001', boardShortLink: 'AbCd1234', projectId: '20001', projectKey: 'DEMO', issueType: Object.freeze({id: '10000', name: 'Task'})});

export const cardId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
export const issueId = '123456';
export const json = (value: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(value), {status, headers});

export function fixture(t: TestContext, fetchStub?: Fetch) {
  const directory = mkdtempSync(join(tmpdir(), 'jt-sync-unit-'));
  const config = demoConfig();
  config.footerFields = []; // Provider stubs opt in to footer metadata explicitly.
  config.stateFile = join(directory, 'state.sqlite');
  const store = new Store(config.stateFile);
  store.acquireLock();
  const requests: {method: string; path: string; body?: unknown}[] = [];
  let time = 2_000_000;
  const sleeps: number[] = [];
  const fetchFn: Fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({method: init?.method ?? 'GET', path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined});
    if (fetchStub) return fetchStub(input, init);
    return json({id: url.pathname.startsWith('/rest/') ? issueId : cardId, idBoard: config.trello.boardId, fields: {project: {id: config.jira.projectId}, security: null}});
  };
  const options = {fetch: fetchFn, now: () => time, sleep: async (ms: number) => { sleeps.push(ms); time += ms; }};
  const jira = new Http('jira', {email: 'unit@example.invalid', token: 'unit-jira-secret'}, {...options, jiraSite: config.jira.site});
  const trello = new Http('trello', {key: 'unit-key-secret', token: 'unit-token-secret'}, options);
  const messages: string[] = [];
  const gate = new WriteGate(config, store, {jira, trello}, {now: () => time, log: line => messages.push(line)});
  t.after(() => { store.close(); rmSync(directory, {recursive: true, force: true}); });
  return {config, store, gate, jira, trello, requests, sleeps, messages, directory, now: () => time, advance: (ms: number) => {time += ms;}, writes: () => requests.filter(request => request.method !== 'GET')};
}
