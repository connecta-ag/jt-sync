// Simulated Jira and Trello read APIs for VS3 discovery and VS4 onboarding: the tests and `pnpm ui:dev` pass this
// fetch to providerReader(), so the real GET-only transport runs without a network. Data follows the seeded synthetic
// configurations plus one new list, one new status, one new teammate and four custom fields, so discovery has something
// to propose. Every id, site and credential here is synthetic.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SyncConfig } from '../../sync/config.ts';
import type { ProviderCredentials } from '../server/discovery.ts';
import { SEED_FLOWS, TEST_JIRA_SITE } from './seed.ts';

export const FAKE_CREDENTIALS: ProviderCredentials = {
  jira: { email: 'sync@example.invalid', token: 'fake-jira-token-must-never-leave' },
  trello: { key: 'fake-trello-key-must-never-leave', token: 'fake-trello-token-must-never-leave' }
};
/** VS5: a second (personal) account the fake providers also accept, so whoami groups have two identities. */
export const FAKE_CREDENTIALS_ALT: ProviderCredentials = {
  jira: { email: 'ada@example.invalid', token: 'fake-alt-jira-token-must-never-leave' },
  trello: { key: 'fake-alt-trello-key-must-never-leave', token: 'fake-alt-trello-token-must-never-leave' }
};
/** The env file text of one provider for a set of fake credentials (tests and pnpm ui:dev). */
export const fakeEnv = (provider: 'jira' | 'trello', c: ProviderCredentials = FAKE_CREDENTIALS) => provider === 'jira'
  ? `JIRA_EMAIL=${c.jira.email}\nJIRA_API_TOKEN=${c.jira.token}\n` : `TRELLO_API_KEY=${c.trello.key}\nTRELLO_API_TOKEN=${c.trello.token}\n`;

/** VS4: an unsynced board and project for the onboarding wizard. */
export const NEW_BOARD = { id: 'acacacacacacacacacacac01', shortLink: 'AcMe1234', name: 'ACME Relaunch' };
export const NEW_PROJECT = { id: '20099', key: 'ACME', name: 'ACME Relaunch' };
/** A second unsynced board/project with localized (non-English) Jira status names to test statusCategory fallback. */
export const LOCALIZED_BOARD = { id: 'acacacacacacacacacacac03', shortLink: 'LoCl1234', name: 'Localized Board' };
export const LOCALIZED_PROJECT = { id: '20098', key: 'LOC', name: 'Localized Project' };

const configs: SyncConfig[] = SEED_FLOWS.map(entry => structuredClone(entry.config));
const boardNames: Record<string, string> = Object.fromEntries(SEED_FLOWS.map(entry => [entry.config.flow, entry.label]));
{
  const base = structuredClone(SEED_FLOWS.find(e => e.config.flow === 'staging')!.config);
  base.flow = 'acme';
  Object.assign(base.trello, {
    boardId: NEW_BOARD.id, boardShortLink: NEW_BOARD.shortLink,
    lists: base.trello.lists.map((l, i) => ({ ...l, id: `acacacacacacacacacac${String(i).padStart(4, '0')}` }))
  });
  Object.assign(base.jira, { projectId: NEW_PROJECT.id, projectKey: NEW_PROJECT.key });
  base.users = [
    { trelloMemberId: '0000000000000000000000e1', jiraAccountId: '712020:00000000-0000-4000-8000-0000000000e1', displayName: 'Alice Example', confirmed: false },
    { trelloMemberId: '0000000000000000000000e2', jiraAccountId: '712020:00000000-0000-4000-8000-0000000000e2', displayName: 'Bob Example', confirmed: false },
    { trelloMemberId: 'cccccccccccccccccccc0001', jiraAccountId: '557058:sync-account', displayName: 'Trello Sync', confirmed: false }
  ];
  configs.push(base);
  boardNames.acme = NEW_BOARD.name;

  const localized = structuredClone(base);
  localized.flow = 'localized';
  Object.assign(localized.trello, {
    boardId: LOCALIZED_BOARD.id, boardShortLink: LOCALIZED_BOARD.shortLink,
    lists: [
      { id: 'adadadadadadadadadad0001', name: 'To Do', closed: false },
      { id: 'adadadadadadadadadad0002', name: 'In Progress', closed: false },
      { id: 'adadadadadadadadadad0003', name: 'Done', closed: false }
    ]
  });
  Object.assign(localized.jira, { projectId: LOCALIZED_PROJECT.id, projectKey: LOCALIZED_PROJECT.key });
  localized.status = {
    resolvedAt: '2026-01-05T15:30:00.000Z',
    doneStatusId: '30003',
    statusNames: { '30001': 'Offen', '30002': 'In Arbeit', '30003': 'Fertig' },
    lists: []
  };
  configs.push(localized);
  boardNames.localized = LOCALIZED_BOARD.name;
}

const boardName = (c: SyncConfig) => boardNames[c.flow] ?? c.flow;
const byBoard = (id: string) => configs.find(c => c.trello.boardId === id);
const byProject = (keyOrId: string) => configs.find(c => c.jira.projectKey === keyOrId || c.jira.projectId === keyOrId);

export const NEW_COLLEAGUE = { trello: 'bbbbbbbbbbbbbbbbbbbb0042', jira: '712020:new-teammate', name: 'New Teammate' };
export const TRELLO_FIELDS = [
  { id: 'aaaaaaaaaaaaaaaaaaaa0001', idModel: '', name: 'Priority', type: 'list', options: [
    { id: 'aaaaaaaaaaaaaaaaaaaa0011', value: { text: 'High' } }, { id: 'aaaaaaaaaaaaaaaaaaaa0012', value: { text: 'Medium' } }, { id: 'aaaaaaaaaaaaaaaaaaaa0013', value: { text: 'Low' } }] },
  { id: 'aaaaaaaaaaaaaaaaaaaa0002', idModel: '', name: 'Story Points', type: 'number' },
  { id: 'aaaaaaaaaaaaaaaaaaaa0003', idModel: '', name: 'Billable', type: 'checkbox' },
  { id: 'aaaaaaaaaaaaaaaaaaaa0004', idModel: '', name: 'Customer ref', type: 'text' }
];
/** Synthetic Task owner dropdown on test boards: initials + surname matching seeded users, plus one unmapped option. */
export const TASK_OWNER_FIELD = { id: 'aaaaaaaaaaaaaaaaaaaa0005', idModel: '', name: 'Task owner', type: 'list', options: [
  { id: 'aaaaaaaaaaaaaaaaaaaa0051', value: { text: 'A. Example' } },
  { id: 'aaaaaaaaaaaaaaaaaaaa0052', value: { text: 'B. Example' } },
  { id: 'aaaaaaaaaaaaaaaaaaaa0053', value: { text: 'External' } }] };
export const TASK_OWNER_BOARDS = new Set([SEED_FLOWS.find(e => e.config.flow === 'staging')!.config.trello.boardId, NEW_BOARD.id]);
const select = 'com.atlassian.jira.plugin.system.customfieldtypes:select';
export const JIRA_FIELDS = [
  { fieldId: 'summary', name: 'Summary', schema: { type: 'string', system: 'summary' } },
  { fieldId: 'description', name: 'Description', schema: { type: 'string', system: 'description' } },
  { fieldId: 'priority', name: 'Priority', schema: { type: 'priority', system: 'priority' },
    allowedValues: [{ id: '1', name: 'Highest' }, { id: '2', name: 'High' }, { id: '3', name: 'Medium' }, { id: '4', name: 'Low' }] },
  { fieldId: 'customfield_10016', name: 'Story Points', schema: { type: 'number', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:float' } },
  { fieldId: 'customfield_10050', name: 'Billable', schema: { type: 'option', custom: select }, allowedValues: [{ id: '10100', value: 'Yes' }, { id: '10101', value: 'No' }] },
  { fieldId: 'customfield_10060', name: 'Customer ref', schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield' } },
  { fieldId: 'customfield_10070', name: 'Notes', schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } }
];

export interface FakeProviders { fetch: typeof fetch; requests: { method: string; url: string }[] }
/** fail: answer every request of that provider with this HTTP status. delayMs: wait before answering. */
export function fakeProviders(options: { fail?: { provider: 'jira' | 'trello'; status: number }; delayMs?: number } = {}): FakeProviders {
  const requests: FakeProviders['requests'] = [];
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input)), method = init?.method ?? 'GET';
    requests.push({ method, url: url.origin + url.pathname });
    if (options.delayMs) await new Promise(done => setTimeout(done, options.delayMs));
    const provider = url.origin === 'https://api.trello.com' ? 'trello' : 'jira';
    if (options.fail?.provider === provider) return answer(options.fail.status, { message: `denied for ${url.href}` });
    const auth = new Headers(init?.headers).get('authorization');
    const account = [FAKE_CREDENTIALS, FAKE_CREDENTIALS_ALT].find(c => provider === 'trello'
      ? url.searchParams.get('key') === c.trello.key && url.searchParams.get('token') === c.trello.token
      : auth === `Basic ${Buffer.from(`${c.jira.email}:${c.jira.token}`).toString('base64')}`);
    if (!account) return answer(401, {});
    const alt = account === FAKE_CREDENTIALS_ALT;
    const path = url.pathname;
    let m: RegExpExecArray | null;
    if ((m = /^\/1\/boards\/([a-f0-9]{24})\/lists$/.exec(path))) {
      const c = byBoard(m[1]!);
      if (!c) return answer(404, {});
      const extras = c.flow === 'localized' ? [] : [
        { id: c.trello.boardId.slice(0, 20) + 'f00d', name: 'QA', closed: false, pos: 1536, idBoard: c.trello.boardId },
        { id: c.trello.boardId.slice(0, 20) + 'dead', name: 'Old ideas', closed: true, pos: 99_000, idBoard: c.trello.boardId }
      ];
      return answer(200, [...c.trello.lists.map((l, i) => ({ id: l.id, name: l.name, closed: l.closed, pos: (i + 1) * 1024, idBoard: c.trello.boardId })), ...extras]);
    }
    if ((m = /^\/1\/boards\/([a-f0-9]{24})\/members$/.exec(path))) {
      const c = byBoard(m[1]!);
      return c ? answer(200, [...(c.users ?? []).map(u => ({ id: u.trelloMemberId, fullName: u.displayName })), { id: NEW_COLLEAGUE.trello, fullName: NEW_COLLEAGUE.name }]) : answer(404, {});
    }
    if ((m = /^\/1\/boards\/([a-f0-9]{24})\/customFields$/.exec(path))) return byBoard(m[1]!)
      ? answer(200, [...TRELLO_FIELDS, ...(TASK_OWNER_BOARDS.has(m[1]!) ? [TASK_OWNER_FIELD] : [])].map(f => ({ ...f, idModel: m![1] }))) : answer(404, {});
    if (path === '/1/members/me') return answer(200, alt ? { id: 'cccccccccccccccccccc0002', fullName: 'Ada Example', username: 'adaexample' } : { id: 'cccccccccccccccccccc0001', fullName: 'Trello Sync', username: 'trellosync' });
    if (path === '/1/members/me/boards') return answer(200, [...configs.map(c => ({ id: c.trello.boardId, name: boardName(c), shortLink: c.trello.boardShortLink, url: `https://trello.com/b/${c.trello.boardShortLink}/x`, closed: false })),
      { id: 'acacacacacacacacacacac02', name: 'Archived board', shortLink: 'Arch1234', url: 'https://trello.com/b/Arch1234/x', closed: true }]);
    if (path === '/rest/api/3/project/search') return answer(200, { isLast: true, total: configs.length, values: configs.map(c => ({ id: c.jira.projectId, key: c.jira.projectKey,
      name: c.flow === 'acme' ? NEW_PROJECT.name : c.flow === 'localized' ? LOCALIZED_PROJECT.name : boardName(c),
      issueTypes: [{ id: '10000', name: 'Task', subtask: false }, { id: '10004', name: 'Bug', subtask: false }, { id: '10003', name: 'Sub-task', subtask: true }] })) });
    if (path === '/rest/api/3/myself') return answer(200, alt ? { accountId: '712020:ada', displayName: 'Ada Example', emailAddress: FAKE_CREDENTIALS_ALT.jira.email }
      : { accountId: '557058:sync-account', displayName: 'Trello Sync', emailAddress: FAKE_CREDENTIALS.jira.email });
    if ((m = /^\/rest\/api\/3\/project\/([A-Z0-9_]+)\/statuses$/.exec(path))) {
      const c = byProject(m[1]!);
      if (!c) return answer(404, {});
      const category = (id: string) => id === c.status.doneStatusId ? 'done' : ['3', '10506', '30002'].includes(id) ? 'indeterminate' : 'new';
      const statuses = [
        ...Object.entries(c.status.statusNames).map(([id, name]) => ({ id, name, statusCategory: { key: category(id) } })),
        ...(c.flow === 'localized' ? [] : [{ id: '10200', name: 'Waiting for customer', statusCategory: { key: 'indeterminate' } }])
      ];
      return answer(200, [{ id: c.jira.issueType.id, name: c.jira.issueType.name, statuses }, { id: '10004', name: 'Bug', statuses: statuses.slice(0, 2) }]);
    }
    if (path === '/rest/api/3/user/assignable/search') {
      const c = byProject(url.searchParams.get('project') ?? '');
      if (!c) return answer(404, {});
      if (url.searchParams.get('startAt') !== '0') return answer(200, []);
      return answer(200, [...(c.users ?? []).map(u => ({ accountId: u.jiraAccountId, displayName: u.displayName, accountType: 'atlassian', active: true, emailAddress: 'hidden@example.invalid' })),
        { accountId: NEW_COLLEAGUE.jira, displayName: NEW_COLLEAGUE.name, accountType: 'atlassian', active: true },
        { accountId: '557058:automation', displayName: 'Automation for Jira', accountType: 'app', active: true }]);
    }
    if ((m = /^\/rest\/api\/3\/issue\/createmeta\/(\d+)\/issuetypes\/(\d+)$/.exec(path))) {
      if (!byProject(m[1]!)) return answer(404, {});
      const start = Number(url.searchParams.get('startAt') ?? 0);
      return answer(200, { fields: JIRA_FIELDS.slice(start, start + 100), total: JIRA_FIELDS.length, maxResults: 100 });
    }
    return answer(404, {});
  }) as typeof fetch;
  return { fetch: fetchFn, requests };
}

/**
 * A fake adoption plan and adopt-apply --dry-run output in an adoption directory, shaped as adopt-plan and formatApply
 * write them: 3 mutual pairs (one archived), 1 repairable, a card whose title names an unpaired issue, a description
 * hold (or 0 pairs for a greenfield board when pairs: false). Returns the plan's SHA-256.
 */
export function writeFakeAdoption(dir: string, flow: { board: { id: string; name: string; shortLink: string }; project: { id: string; key: string; name: string }; pairs?: boolean; jiraSite?: string }, now = new Date()): string {
  mkdirSync(dir, { recursive: true });
  const key = flow.project.key, site = flow.jiraSite ?? TEST_JIRA_SITE, card = (n: number) => `Card${String(n).padStart(4, '0')}`;
  const cardId = (n: number) => `cdcdcdcdcdcdcdcdcdcd${String(n).padStart(4, '0')}`;
  const cardRec = (n: number, cls: string, detail: string, extra = {}) => ({ provider: 'trello', id: cardId(n), ref: card(n), title: `Card title ${n}`, url: `https://trello.com/c/${card(n)}`, archived: false, class: cls, detail, links: [], ...extra });
  const issueRec = (n: number, cls: string, detail: string, extra = {}) => ({ provider: 'jira', id: String(50000 + n), ref: `${key}-${n}`, title: `Issue title ${n}`, url: `${site}/browse/${key}-${n}`, class: cls, detail, links: [], ...extra });
  const pairs = flow.pairs !== false;
  const records = pairs ? {
    cards: [cardRec(1, 'mutual', `paired with ${key}-1`, { pairWith: `${key}-1` }), cardRec(2, 'mutual', `paired with ${key}-2`, { pairWith: `${key}-2` }),
      cardRec(3, 'mutual', `paired with ${key}-3`, { pairWith: `${key}-3`, archived: true }), cardRec(4, 'repairable', 'both link each other, but the card footer is not the last block', { pairWith: `${key}-4` }),
      cardRec(5, 'noLink', `no footer link; the title names ${key}-5`, { titleKey: `${key}-5` }), cardRec(6, 'ambiguous', `links several issues: ${key}-6, ${key}-7`)],
    issues: [issueRec(1, 'mutual', `paired with ${card(1)}`), issueRec(2, 'mutual', `paired with ${card(2)}`), issueRec(3, 'mutual', `paired with ${card(3)}`),
      issueRec(4, 'repairable', 'both link each other'), issueRec(5, 'noLink', 'no footer link'), issueRec(6, 'oneSided', `only the issue links: card ${card(6)} links several issues`)]
  } : { cards: [], issues: [] };
  const count = (list: { class: string }[]) => Object.fromEntries(['mutual', 'repairable', 'oneSided', 'ambiguous', 'outside', 'noLink', 'security'].map(k => [k, list.filter(r => r.class === k).length]));
  const plan = {
    generatedAt: now.toISOString(), readAt: now.toISOString(),
    board: { name: flow.board.name, url: `https://trello.com/b/${flow.board.shortLink}`, id: flow.board.id }, project: { key, name: flow.project.name, id: flow.project.id, url: `${site}/browse/${key}` },
    requests: [], counts: { cards: records.cards.length, archivedCards: pairs ? 1 : 0, issues: records.issues.length, mutualPairs: pairs ? 3 : 0, repairablePairs: pairs ? 1 : 0, openPairs: pairs ? 3 : 0, archivedPairs: pairs ? 1 : 0,
      cardClasses: count(records.cards), issueClasses: count(records.issues) },
    repairable: pairs ? [{ card: card(4), issue: `${key}-4`, cardUrl: `https://trello.com/c/${card(4)}`, issueUrl: `${site}/browse/${key}-4`, archived: false, evidence: 'both link each other, but the card footer is not the last block' }] : [],
    records,
    pairs: pairs ? [1, 2, 4].map(n => ({ card: card(n), issue: `${key}-${n}`, cardUrl: `https://trello.com/c/${card(n)}`, issueUrl: `${site}/browse/${key}-${n}`, title: `Card title ${n}`, newer: 'trello',
      prefixRestore: false, fields: [{ field: 'title', state: 'equal' }, n === 2 ? { field: 'description', state: 'different', trello: 'a table', jira: 'text', newer: 'trello', note: 'a write to Jira would be held (Trello content the converter cannot carry)' }
        : n === 4 ? { field: 'description', state: 'different', trello: 'new text', jira: 'old text', newer: 'trello' } : { field: 'description', state: 'equal' }] })) : []
  };
  const text = JSON.stringify(plan, null, 2) + '\n';
  writeFileSync(join(dir, 'adoption-plan.json'), text);
  const stamp = new Date(now.getTime() + 1000).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
  writeFileSync(join(dir, `dry-run-${stamp}.Ab12Cd`), [
    `Read ${pairs ? 6 : 0} cards and ${pairs ? 6 : 0} issues with GET requests only.`,
    'Dry run (nothing stored, nothing written): rule Trello leads, archived pairs suspended.',
    `Pairs: ${pairs ? 2 : 0} would be adopted, 0 already adopted, ${pairs ? 1 : 0} would be stored suspended (archived card), 0 deferred to the next run, 0 skipped, ${pairs ? 1 : 0} held.`,
    `Footers to write: ${pairs ? 2 : 0} on cards, ${pairs ? 2 : 0} on issues; existing attachments shown as link lines: ${pairs ? 1 : 0}.`,
    `Engine writes expected in its first cycle: ${pairs ? 3 : 0} (budget 40).`,
    ...(pairs ? ['  title: 3 equal, 0 to Jira, 0 to Trello, 0 not written (held or kept)', '  description: 1 equal, 1 to Jira, 0 to Trello, 1 not written (held or kept)',
      'Pairs repaired by rule or confirmed manually: 1.', `  repaired ${key}-4 / ${card(4)}: both link each other, but the card footer is not the last block`,
      `  held ${key}-2 / ${card(2)}: description: Trello content the converter cannot carry`] : ['Pairs repaired by rule or confirmed manually: 0.']),
    'Requests: trello 4 (429: 0); jira 3 (429: 0)'].join('\n') + '\n');
  return createHash('sha256').update(text).digest('hex');
}
