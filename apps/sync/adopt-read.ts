import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandPath, loadAdoptConfig, type AdoptConfig, type JiraFieldSchema, type SyncConfig } from './config.ts';
import { readCredentials } from './credentials.ts';
import { Http, ProviderError, settleAll, type HttpOptions, type HttpPacer } from './http.ts';
import { GateRefusal, type WriteGate } from './gate.ts';
import { JiraClient, type JiraField, type JiraUser } from './clients/jira.ts';
import { TrelloClient, type TrelloCustomField, type TrelloCustomItem, type TrelloLabel, type TrelloMember } from './clients/trello.ts';
import type { Adf } from './footer.ts';
import { proposeFields } from './fields/custom-fields.ts';
import type { RequestCounters } from './store.ts';
import { buildPlan, footerLinks, inputFooter, renderReport, safeOutput } from './adopt.ts';

/** Everything adopt-plan reads, reduced at once to what the plan needs: no e-mail address and no user object survives. */
export interface AdoptCard {
  id: string; shortLink: string; name: string; desc: string; closed: boolean; idList: string; idMembers: string[];
  labels: {id: string; name: string; color: string | null}[]; due: string | null; dateLastActivity: string;
  customFieldItems: TrelloCustomItem[]; comments: number; attachments: number;
}
export interface AdoptIssue {
  id: string; key: string; issueType: string; summary: string; description: Adf | null; status: {id: string; name: string; category: string};
  assignee: {accountId: string; displayName: string} | null; labels: string[]; duedate: string | null; priority: {id: string; name: string} | null;
  security: boolean; updated: string; created: string; comments: number; attachments: number;
  /** Values of the candidate custom fields only. */
  fields: Record<string, unknown>;
}
export interface AdoptionInput {
  readAt: string; site: string; titleSeparator: string; timeZone: string;
  /** The configured footer ownership markers (footer.marker, footer.acceptedMarkers); absent: the default marker. */
  footer?: {marker?: string; acceptedMarkers?: string[]};
  board: {id: string; shortLink: string; name: string; closed: boolean};
  project: {id: string; key: string; name: string; issueTypes: {id: string; name: string}[]};
  lists: {id: string; name: string; closed: boolean; pos: number}[];
  members: TrelloMember[]; formerMembers: TrelloMember[]; boardLabels: TrelloLabel[]; customFields: TrelloCustomField[];
  statuses: {id: string; name: string; category: string}[];
  jiraUsers: JiraUser[];
  jiraFields: JiraField[];
  cards: AdoptCard[]; issues: AdoptIssue[];
  /** Links in footers that point outside the board or project, resolved by one read each. null: not readable. */
  resolved: {jira: Record<string, {id: string; key: string; projectId: string} | null>; trello: Record<string, {id: string; shortLink: string; idBoard: string} | null>};
}
export interface RequestSummary {provider: string; requestsSent: number; rateLimited: number; serverErrors: number; readRetries: number}

/** A stand-in for the write gate: adopt-plan never constructs a WriteGate, so any client write method throws here. */
export const refusingGate = {execute: async () => { throw new ProviderError('jira', null, 'adopt-plan has no write gate; writes are impossible'); }} as unknown as WriteGate;

/** Read only transports and clients. The transport refuses every method other than GET before the network. */
export function readOnlyClients(config: AdoptConfig, boardId: string, options: HttpOptions & {pacers?: Partial<Record<'jira' | 'trello', HttpPacer>>} = {}) {
  const {pacers, ...rest} = options;
  const jiraCredentials = readCredentials(config.jira.credentialsFile, ['JIRA_EMAIL', 'JIRA_API_TOKEN'] as const);
  const trelloCredentials = readCredentials(config.trello.credentialsFile, ['TRELLO_API_KEY', 'TRELLO_API_TOKEN'] as const);
  const jiraHttp = new Http('jira', {email: jiraCredentials.JIRA_EMAIL, token: jiraCredentials.JIRA_API_TOKEN}, {...rest, jiraSite: config.jira.site, pacer: pacers?.jira ?? rest.pacer, readOnly: true});
  const trelloHttp = new Http('trello', {key: trelloCredentials.TRELLO_API_KEY, token: trelloCredentials.TRELLO_API_TOKEN}, {...rest, pacer: pacers?.trello ?? rest.pacer, readOnly: true});
  // The clients need only these parts of a full configuration for their read methods.
  const full = config as Partial<SyncConfig>;
  const clientConfig = {...full, jira: {issueType: {id: '', name: ''}, ...config.jira}, trello: {...config.trello, boardId}, customFields: full.customFields ?? []} as unknown as SyncConfig;
  return {jiraHttp, trelloHttp, jira: new JiraClient(clientConfig, jiraHttp, refusingGate), trello: new TrelloClient(clientConfig, trelloHttp, refusingGate)};
}

const cardFields = 'idBoard,idList,name,desc,closed,dateLastActivity,shortLink,idMembers,labels,due,badges';
interface RawCard { id: string; idBoard: string; idList: string; name: string; desc: string; closed: boolean; dateLastActivity: string; shortLink: string; idMembers?: string[]; labels?: TrelloLabel[]; due?: string | null; customFieldItems?: TrelloCustomItem[]; badges?: {comments?: number; attachments?: number} }
interface RawIssue { id: string; key: string; fields: Record<string, unknown> & {
  summary: string; description: Adf | null; status: {id: string; name: string; statusCategory: {key: string}}; assignee?: {accountId: string; displayName: string} | null;
  labels?: string[]; duedate?: string | null; priority?: {id: string; name: string} | null; security?: unknown; updated: string; created: string;
  issuetype?: {name: string}; attachment?: unknown[]; comment?: {total?: number}; project: {id: string};
} }

/** Card and issue footers may link records outside the flow; each is resolved by one read, at most `limit` per side. */
export async function readAdoptionInput(config: AdoptConfig, options: HttpOptions & {log?: (line: string) => void; pacers?: Partial<Record<'jira' | 'trello', HttpPacer>>} = {}): Promise<{input: AdoptionInput; requests: RequestSummary[]}> {
  const log = options.log ?? (() => {});
  const probe = readOnlyClients(config, config.trello.boardId ?? '', options);
  const board = await probe.trelloHttp.read<{id: string; name: string; shortLink: string; closed: boolean}>(`/1/boards/${config.trello.boardShortLink}?fields=name,shortLink,closed`);
  if (config.trello.boardId && board.id !== config.trello.boardId) throw new GateRefusal('Board id in the configuration does not match the board short link');
  const {jiraHttp, trelloHttp, jira, trello} = readOnlyClients(config, board.id, options);
  // Share the probe's counters: the probe transport made one request.
  const counters: RequestCounters[] = [];
  probe.trelloHttp.flushCounters(rows => counters.push(...rows));
  probe.jiraHttp.flushCounters(rows => counters.push(...rows));

  // Live tests plan only their own records; Jira's phrase search narrows the issue read, the exact check follows.
  const filter = config.pairTitleFilter, kept = (title: string) => !filter || title.includes(filter);
  const readTrello = async () => {
    log('reading board metadata');
    const [lists, members, boardLabels, customFields] = await settleAll([
      trello.lists().then(rows => rows.map(({id, name, closed, pos}) => ({id, name, closed, pos}))),
      trello.members(),
      trello.labels().then(rows => rows.map(({id, name, color}) => ({id, name, color}))),
      trello.customFields()
    ]);
    log('reading cards');
    const cards: AdoptCard[] = [];
    for (let before: string | undefined; ; ) {
      const page = await trelloHttp.read<RawCard[]>(`/1/boards/${board.id}/cards?filter=all&fields=${cardFields}&customFieldItems=true&limit=1000${before ? `&before=${before}` : ''}`);
      for (const c of page) if (c.idBoard === board.id && kept(c.name)) cards.push({
        id: c.id, shortLink: c.shortLink, name: c.name, desc: c.desc ?? '', closed: c.closed, idList: c.idList, idMembers: c.idMembers ?? [],
        labels: (c.labels ?? []).map(({id, name, color}) => ({id, name, color})), due: c.due ?? null, dateLastActivity: c.dateLastActivity,
        customFieldItems: c.customFieldItems ?? [], comments: c.badges?.comments ?? 0, attachments: c.badges?.attachments ?? 0
      });
      if (page.length < 1000) break;
      before = page.map(c => c.id).sort()[0];
    }
    return {lists, members, boardLabels, customFields, uniqueCards: [...new Map(cards.map(card => [card.id, card])).values()]};
  };
  const readJiraMeta = async () => {
    log('reading project metadata');
    const project = await jiraHttp.read<{id: string; key: string; name: string; issueTypes: {id: string; name: string}[]}>(`/rest/api/3/project/${encodeURIComponent(config.jira.projectKey)}`);
    if (project.id !== config.jira.projectId) throw new GateRefusal('Project id in the configuration does not match the project key');
    const [types, jiraUsers] = await settleAll([
      jiraHttp.read<{id: string; statuses: {id: string; name: string; statusCategory: {key: string}}[]}[]>(`/rest/api/3/project/${encodeURIComponent(project.key)}/statuses`),
      jira.assignable()
    ]);
    const statuses = [...new Map(types.flatMap(type => type.statuses).map(s => [s.id, {id: s.id, name: s.name, category: s.statusCategory.key}])).values()];
    const fieldMap = new Map<string, JiraField>();
    for (const type of project.issueTypes) {
      for (let startAt = 0; ; ) {
        const page = await jiraHttp.read<{fields: (Omit<JiraField, 'id'> & {fieldId: string})[]; total: number}>(`/rest/api/3/issue/createmeta/${project.id}/issuetypes/${type.id}?startAt=${startAt}&maxResults=100`);
        for (const {fieldId, name, schema, allowedValues, operations, required} of page.fields) if (!fieldMap.has(fieldId)) fieldMap.set(fieldId, {id: fieldId, name, schema: schema as JiraFieldSchema, allowedValues, operations, required});
        startAt += page.fields.length;
        if (!page.fields.length || startAt >= page.total) break;
      }
    }
    return {project, statuses, jiraUsers, jiraFields: [...fieldMap.values()]};
  };
  const [{lists, members, boardLabels, customFields, uniqueCards}, {project, statuses, jiraUsers, jiraFields}] = await settleAll([readTrello(), readJiraMeta()]);
  const candidates = proposeFields(customFields, jiraFields).mappings.map(m => m.jira.id).filter(id => id.startsWith('customfield_'));

  log('reading issues');
  const issues: AdoptIssue[] = [];
  const fields = ['project', 'issuetype', 'summary', 'description', 'status', 'assignee', 'labels', 'duedate', 'priority', 'security', 'updated', 'created', 'attachment', 'comment', ...candidates].join(',');
  for (let token: string | undefined; ; ) {
    const query = new URLSearchParams({jql: `project = ${project.id}${filter ? ` AND summary ~ "\\"${filter.replace(/["\\]/g, '')}\\""` : ''} ORDER BY key ASC`, maxResults: '100', fields});
    if (token) query.set('nextPageToken', token);
    const page = await jiraHttp.read<{issues: RawIssue[]; nextPageToken?: string; isLast?: boolean}>(`/rest/api/3/search/jql?${query}`);
    for (const {id, key, fields: f} of page.issues) {
      if (f.project.id !== project.id || !kept(f.summary)) continue;
      const comment = f.comment as {total?: number; comments?: unknown[]} | undefined;
      issues.push({
        id, key, issueType: f.issuetype?.name ?? '', summary: f.summary, description: f.description ?? null,
        status: {id: f.status.id, name: f.status.name, category: f.status.statusCategory.key},
        assignee: f.assignee ? {accountId: f.assignee.accountId, displayName: f.assignee.displayName} : null,
        labels: f.labels ?? [], duedate: f.duedate ?? null, priority: f.priority ? {id: f.priority.id, name: f.priority.name} : null,
        // Absent counts as present: an unreadable field is treated like a security level (rule 8).
        security: !('security' in f) || f.security !== null, updated: f.updated, created: f.created,
        comments: comment?.total ?? comment?.comments?.length ?? 0, attachments: f.attachment?.length ?? 0,
        fields: Object.fromEntries(candidates.filter(id => id in f).map(id => [id, f[id]]))
      });
    }
    token = page.isLast ? undefined : page.nextPageToken;
    if (!token) break;
  }

  // Former board members still on cards: names only.
  const known = new Set(members.map(m => m.id)), formerMembers: TrelloMember[] = [];
  for (const id of [...new Set(uniqueCards.flatMap(card => card.idMembers))].filter(id => !known.has(id)).slice(0, 50)) {
    try { const {fullName} = await trelloHttp.read<{fullName: string}>(`/1/members/${id}?fields=fullName`); formerMembers.push({id, fullName}); }
    catch (error) { if (!(error instanceof ProviderError)) throw error; formerMembers.push({id, fullName: '(unreadable member)'}); }
  }

  const input: AdoptionInput = {
    readAt: new Date().toISOString(), site: config.jira.site, titleSeparator: config.titleSeparator, timeZone: config.due?.timeZone ?? 'UTC', ...(config.footer ? {footer: config.footer} : {}),
    board, project: {id: project.id, key: project.key, name: project.name, issueTypes: project.issueTypes.map(({id, name}) => ({id, name}))},
    lists, members, formerMembers, boardLabels, customFields, statuses, jiraUsers, jiraFields, cards: uniqueCards, issues,
    resolved: {jira: {}, trello: {}}
  };
  await resolveOutside(input, jiraHttp, trelloHttp, log);
  for (const http of [jiraHttp, trelloHttp]) http.flushCounters(rows => counters.push(...rows));
  const requests = ['trello', 'jira'].map(provider => {
    const rows = counters.filter(row => row.provider === provider);
    const sum = (key: 'requestsSent' | 'rateLimited' | 'serverErrors' | 'readRetries') => rows.reduce((total, row) => total + row[key], 0);
    return {provider, requestsSent: sum('requestsSent'), rateLimited: sum('rateLimited'), serverErrors: sum('serverErrors'), readRetries: sum('readRetries')};
  });
  return {input, requests};
}

async function resolveOutside(input: AdoptionInput, jiraHttp: Http, trelloHttp: Http, log: (line: string) => void, limit = 80): Promise<void> {
  const keys = new Set(input.issues.map(issue => issue.key)), shortLinks = new Set(input.cards.flatMap(card => [card.shortLink, card.id]));
  const jiraTargets = new Set<string>(), trelloTargets = new Set<string>();
  const fo = inputFooter(input);
  for (const card of input.cards) for (const link of footerLinks.card(card.desc, fo)) if (!keys.has(link.target)) jiraTargets.add(link.target);
  for (const issue of input.issues) for (const link of footerLinks.issue(issue.description, fo)) if (!shortLinks.has(link.target)) trelloTargets.add(link.target);
  if (jiraTargets.size || trelloTargets.size) log(`resolving ${jiraTargets.size} issue and ${trelloTargets.size} card links outside the flow`);
  for (const key of [...jiraTargets].slice(0, limit)) {
    try {
      const issue = await jiraHttp.read<{id: string; key: string; fields: {project: {id: string}}}>(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=project`);
      input.resolved.jira[key] = {id: issue.id, key: issue.key, projectId: issue.fields.project.id};
    } catch (error) { if (!(error instanceof ProviderError)) throw error; input.resolved.jira[key] = null; }
  }
  for (const short of [...trelloTargets].slice(0, limit)) {
    try {
      const card = await trelloHttp.read<{id: string; shortLink: string; idBoard: string}>(`/1/cards/${encodeURIComponent(short)}?fields=shortLink,idBoard`);
      input.resolved.trello[short] = {id: card.id, shortLink: card.shortLink, idBoard: card.idBoard};
    } catch (error) { if (!(error instanceof ProviderError)) throw error; input.resolved.trello[short] = null; }
  }
}

/** adopt-plan: reads both sides with GET requests only and writes the plan and the report outside the repository. */
export async function runAdoptPlan(configFile: string, outDir: string, log: (line: string) => void = () => {}, options: HttpOptions = {}): Promise<{plan: string; report: string; requests: RequestSummary[]}> {
  const config = loadAdoptConfig(configFile);
  const out = resolve(expandPath(outDir)), root = fileURLToPath(new URL('../../', import.meta.url));
  // The report names customer records: it must never land in the repository.
  if (out === root.slice(0, -1) || out.startsWith(root)) throw new GateRefusal('The output directory must be outside the repository');
  const {input, requests} = await readAdoptionInput(config, {...options, log});
  const plan = buildPlan(input, requests);
  mkdirSync(out, {recursive: true, mode: 0o700});
  const files = {plan: join(out, 'adoption-plan.json'), report: join(out, 'adoption-report.md')};
  writeFileSync(files.plan, safeOutput(JSON.stringify(plan, null, 2)) + '\n', {mode: 0o600});
  writeFileSync(files.report, renderReport(plan), {mode: 0o600});
  return {...files, requests};
}
