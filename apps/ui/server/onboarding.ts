// VS4 onboarding: discovery of boards and projects, proposed mappings, the candidate configuration of a new flow and
// the adoption dry-run summary. Provider reads run in-process over the GET-only transport of discovery.ts (no
// WriteGate, no engine CLI); every host change (registry, credentials, config.json, adopt-plan, adopt-apply, start,
// removal) is a root helper job (host-ui-action.sh). No credential value or host path leaves this module.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { intakeDefault, intakeLimit, intakeWorstCase, type ApprovedFlow, type ApprovedFlowRegistryEntry, type SyncConfig } from '../../sync/config.ts';
import { redactText } from '../../sync/redact.ts';
import type { AdoptionPlan } from '../../sync/adopt.ts';
import type {
  ActivateRequest, CredentialSource, DraftResponse, DryRunPairLine, DryRunSummary, EditableFlowConfig, ManualCandidate, ManualPair, OnboardingIdentity, OnboardingSources,
  ProposeResponse, StatusDiscovery
} from './api-types.ts';
import { canonical, DEFAULT_DUE, editableOf, ownerOf, pick, pickObj, validate, type Installed } from './config-edit.ts';
import { Conflict } from './control.ts';
import { credentialReader, discoverFields, discoverStatuses, discoverUsers, type ReaderFactory } from './discovery.ts';
import { mappingWarnings, ownerNotice, proposeOwner } from './mapping-rules.ts';
import { approvedOf, BadRequest, discoverFlows, instanceSite, isRegisteredDraft, resolveInstance, validFlowName, type Discovered, type FlowSource } from './flows.ts';

import { CREDENTIAL_FILES, fingerprintFile } from './fingerprint.ts';
export { CREDENTIAL_FILES };
/** The engine's state directory in systemd mode; supervisor mode and development use FlowSource.stateDir. */
export const HOST_STATE_DIR = '/var/lib/jt-sync-engine';
export const SHARED_SOURCE = 'shared';
export const FLOW_DEFAULTS = { pollIntervalMs: 30_000, dryRun: false, titleSeparator: ' ⁃ ', adoption: { rule: 'trello-leads', archived: 'suspended' } } as const;
export const RELEASE_BUDGET = 40;
const MAX_LIST = 200;

// ---- Identity and credential sources ---------------------------------------------------------------
const hex24 = /^[a-f0-9]{24}$/;
const oneLine = (v: unknown, max: number): v is string => typeof v === 'string' && !!v.trim() && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);

/** The credential directories with both files present matching this instance's Jira site: shared, then compatible flows. */
export function credentialSources(source: FlowSource, flows = discoverFlows(source)): (CredentialSource & { dir: string })[] {
  const site = instanceSite(source);
  const complete = (dir: string) => existsSync(join(dir, CREDENTIAL_FILES.jira)) && existsSync(join(dir, CREDENTIAL_FILES.trello));
  const list: (CredentialSource & { dir: string })[] = [];
  const shared = join(source.etcDir, 'shared');
  if (complete(shared)) list.push({ id: SHARED_SOURCE, label: 'Shared sync accounts', dir: shared });
  for (const flow of flows) {
    if (site && flow.config?.jira.site && flow.config.jira.site !== site) continue;
    const dir = join(source.etcDir, 'flows', flow.flow);
    if (complete(dir)) list.push({ id: flow.flow, label: `${flow.label ?? flow.flow} (flow ${flow.flow})`, dir });
  }
  return list;
}
/** A provider reader with the credential files of one source; only fileCredentials (discovery.ts) opens them. */
function sourceReader(dir: string, jiraSite: string, factory: ReaderFactory = credentialReader) {
  return factory({ flow: 'onboarding', jira: { site: jiraSite, credentialsFile: join(dir, CREDENTIAL_FILES.jira) }, trello: { credentialsFile: join(dir, CREDENTIAL_FILES.trello) } } as unknown as SyncConfig);
}
function pickSource(source: FlowSource, flows: Discovered[], requested: unknown) {
  const sources = credentialSources(source, flows);
  if (requested !== undefined && requested !== null && requested !== '') {
    const found = sources.find(s => s.id === requested);
    if (!found) throw new BadRequest('Unknown credential source (shared or a flow with both credential files)');
    return { sources, chosen: found };
  }
  return { sources, chosen: sources.find(s => s.id === SHARED_SOURCE) ?? sources[0] };
}

/** Board and project ids in use: every approved flow (built-in and registry) and every installed configuration. */
function syncedBy(source: FlowSource, flows: Discovered[], approved: readonly ApprovedFlow[], except?: string) {
  const boards = new Map<string, string>(), projects = new Map<string, string>();
  const note = (flow: string, board?: string, short?: string, project?: string, key?: string) => {
    if (flow === except) return;
    for (const id of [board, short]) if (id && !boards.has(id)) boards.set(id, flow);
    for (const id of [project, key]) if (id && !projects.has(id)) projects.set(id, flow);
  };
  for (const entry of approved) note(entry.flow, entry.boardId, entry.boardShortLink, entry.projectId, entry.projectKey);
  for (const found of flows) note(found.flow, found.config?.trello.boardId, found.config?.trello.boardShortLink, found.config?.jira.projectId, found.config?.jira.projectKey);
  return { board: (id: string, short?: string) => boards.get(id) ?? (short ? boards.get(short) : undefined) ?? null, project: (id: string, key?: string) => projects.get(id) ?? (key ? projects.get(key) : undefined) ?? null };
}

/** A web UI draft: listed in the host registry (not built in), installed or not, and never run (no state file). */
export function isDraft(source: FlowSource, flow: string, flows = discoverFlows(source)): boolean {
  let registered = false;
  try { registered = approvedOf(source).some(entry => entry.flow === flow && 'approvedAt' in entry); } catch { return false; }
  const found = flows.find(item => item.flow === flow);
  return registered && (!found?.stateFile || !existsSync(found.stateFile));
}

/** True for an unactivated onboarding draft (never run and has an adoption directory from prepare-dry-run). */
export function isOnboardingDraft(source: FlowSource, flow: string, flows = discoverFlows(source)): boolean {
  return isDraft(source, flow, flows) && existsSync(join(source.stateDir ?? HOST_STATE_DIR, 'adoption', flow));
}

/**
 * A draft the wizard may continue or discard: registered in the host registry and its state, if any, never completed
 * a cycle nor stored a pair. The unit (stopped and disabled) is checked by the routes; the host action checks all again.
 */
export function unusedDraft(found: Discovered): boolean {
  if (!isRegisteredDraft(found)) return false;
  try { return !stateUse(found).started; } catch { return false; }
}

/** What the wizard needs to continue a draft: its identity, the installed mappings and the adoption choices. */
export function draftResume(source: FlowSource, found: Discovered & { approved: ApprovedFlowRegistryEntry }): DraftResponse {
  const entry = found.approved, c = found.config;
  // The account the draft's credentials came from: the first source with the same fingerprints, else shared.
  const own = join(source.etcDir, 'flows', found.flow), sources = credentialSources(source).filter(s => s.id !== found.flow);
  const same = (dir: string) => (['jira', 'trello'] as const).every(p => { const f = fingerprintFile(own, p); return !!f && f === fingerprintFile(dir, p); });
  const credentialSource = (sources.find(s => same(s.dir)) ?? sources.find(s => s.id === SHARED_SOURCE) ?? sources[0])?.id ?? SHARED_SOURCE;
  const identity: OnboardingIdentity = {
    flowName: found.flow, label: entry.label, credentialSource,
    boardId: c?.trello.boardId ?? entry.boardId, boardShortLink: c?.trello.boardShortLink ?? entry.boardShortLink,
    projectId: c?.jira.projectId ?? entry.projectId, projectKey: c?.jira.projectKey ?? entry.projectKey,
    issueTypeId: c?.jira.issueType.id ?? entry.issueType?.id ?? '', issueTypeName: c?.jira.issueType.name ?? entry.issueType?.name ?? ''
  };
  let config: EditableFlowConfig | null = null, manualPairs: ManualPair[] = [];
  if (c) {
    try {
      const raw = JSON.parse(readFileSync(join(source.etcDir, 'flows', found.flow, 'config.json'), 'utf8')) as SyncConfig;
      config = editableOf(raw, resolveInstance(source).defaultTimeZone);
      manualPairs = (raw.adoption?.manualPairs ?? []).map(({ cardId, issueKey }) => ({ cardId, issueKey }));
    } catch { config = null; }
  }
  return { identity, config, manualPairs, approvedAt: entry.approvedAt, approvedBy: entry.approvedBy,
    hasPlan: !!found.stateFile && existsSync(join(adoptionDir(found), 'adoption-plan.json')) };
}

/** Checks step 1; the flow name may be new or a draft of the web UI (prepared again). */
export function checkIdentity(source: FlowSource, input: Record<string, unknown>): { identity: OnboardingIdentity; flows: Discovered[]; dir: string } {
  const flows = discoverFlows(source);
  const flow = input.flowName;
  // "new" is the wizard's own address (/flows/new), so a flow by that name would have no page.
  if (typeof flow !== 'string' || !validFlowName(flow)) throw new BadRequest('Flow name: lower-case letters, digits and dashes, at most 32 characters, starting with a letter or digit; not soak, shared or new');
  if (!oneLine(input.label, 80)) throw new BadRequest('Display label: one line of 1 to 80 characters');
  if (typeof input.boardId !== 'string' || !hex24.test(input.boardId) || typeof input.boardShortLink !== 'string' || !/^[A-Za-z0-9]{8}$/.test(input.boardShortLink)) throw new BadRequest('Choose a Trello board');
  if (typeof input.projectId !== 'string' || !/^\d{1,12}$/.test(input.projectId) || typeof input.projectKey !== 'string' || !/^[A-Z][A-Z0-9_]{0,19}$/.test(input.projectKey)) throw new BadRequest('Choose a Jira project');
  if (typeof input.issueTypeId !== 'string' || !/^\d{1,12}$/.test(input.issueTypeId) || !oneLine(input.issueTypeName, 60)) throw new BadRequest('Choose a Jira issue type');
  const draft = isDraft(source, flow, flows);
  if (flows.some(item => item.flow === flow) && !draft) throw new Conflict('flow_exists', `A flow named ${flow} exists already; choose another name`);
  // A removed flow keeps its state file: the host refuses to start a new flow on top of one that ran.
  const kept = stateUse({ flow, unit: '', stateFile: join(source.stateDir ?? HOST_STATE_DIR, `${flow}.sqlite`) });
  if (kept.cycles || kept.pairs) throw new Conflict('flow_state_exists', `A removed flow named ${flow} left its state (${kept.cycles} completed cycles, ${kept.pairs} pairs); choose another name`);
  let approved: readonly ApprovedFlow[];
  try { approved = approvedOf(source); } catch { throw new Conflict('registry_invalid', 'The approved flows registry on the host is malformed; fix it before adding flows'); }
  if (approved.some(entry => entry.flow === flow) && !draft) throw new Conflict('flow_exists', `The flow name ${flow} is already approved for another board; choose another name`);
  const used = syncedBy(source, flows, approved, flow);
  const board = used.board(input.boardId, input.boardShortLink), project = used.project(input.projectId, input.projectKey);
  if (board) throw new Conflict('board_synced', `This Trello board is already synced by flow ${board}`);
  if (project) throw new Conflict('project_synced', `This Jira project is already synced by flow ${project}`);
  const { chosen } = pickSource(source, flows, input.credentialSource);
  if (!chosen) throw new Conflict('credentials_unavailable', 'No credential source configured yet: set shared Jira and Trello credentials first');
  return {
    identity: { flowName: flow, label: input.label.trim(), credentialSource: chosen.id, boardId: input.boardId, boardShortLink: input.boardShortLink,
      projectId: input.projectId, projectKey: input.projectKey, issueTypeId: input.issueTypeId, issueTypeName: input.issueTypeName.trim() },
    flows, dir: chosen.dir
  };
}

// ---- Step 1: boards and projects -------------------------------------------------------------------
interface TrelloBoard { id: string; name: string; shortLink: string; url: string; closed?: boolean }
interface JiraProjectPage { values: { id: string; key: string; name: string; issueTypes?: { id: string; name: string; subtask?: boolean }[] }[]; isLast?: boolean; total?: number }

export async function onboardingSources(source: FlowSource & { discovery?: ReaderFactory }, requested: string | null): Promise<OnboardingSources> {
  const flows = discoverFlows(source);
  const { sources, chosen } = pickSource(source, flows, requested);
  const credentialSources = sources.map(({ id, label }) => ({ id, label }));
  if (!chosen) return { readAt: new Date().toISOString(), credentialSource: null, credentialSources, boards: [], projects: [] };
  const jiraSite = siteOf(source);
  const approved = approvedOf(source);
  const used = syncedBy(source, flows, approved);
  const drafts = new Set(flows.filter(unusedDraft).map(found => found.flow));
  const reader = sourceReader(chosen.dir, jiraSite, source.discovery);
  const projects: JiraProjectPage['values'] = [];
  const [boards] = await Promise.all([
    reader.trello<TrelloBoard[]>('/1/members/me/boards?filter=open&fields=id,name,shortLink,url,closed'),
    (async () => {
      for (let startAt = 0; startAt < 2000;) {
        const page = await reader.jira<JiraProjectPage>(`/rest/api/3/project/search?expand=issueTypes&startAt=${startAt}&maxResults=50&orderBy=key`);
        projects.push(...page.values);
        startAt += page.values.length;
        if (!page.values.length || page.isLast !== false) break;
      }
    })()
  ]);
  const synced = (flow: string | null) => ({ alreadySyncedBy: flow, draft: !!flow && drafts.has(flow) });
  return {
    readAt: new Date().toISOString(), credentialSource: chosen.id, credentialSources,
    boards: boards.filter(b => !b.closed && hex24.test(b.id)).map(b => ({ id: b.id, shortLink: b.shortLink, name: b.name, url: `https://trello.com/b/${b.shortLink}`, ...synced(used.board(b.id, b.shortLink)) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    projects: projects.map(p => ({ id: p.id, key: p.key, name: p.name, ...synced(used.project(p.id, p.key)),
      issueTypes: (p.issueTypes ?? []).filter(type => !type.subtask).map(({ id, name }) => ({ id, name })) })).sort((a, b) => a.key.localeCompare(b.key))
  };
}

// ---- Step 2: proposed mappings ---------------------------------------------------------------------
/** Generic English list ↔ status defaults, with Jira statusCategory fallbacks for localized workflows. */
export const STATUS_GROUPS = [
  { lists: ['backlog'], statuses: ['backlog'], category: 'new' },
  { lists: ['to do', 'todo', 'selected for development'], statuses: ['to do', 'selected for development'], category: 'new' },
  { lists: ['in progress', 'doing'], statuses: ['in progress', 'doing'], category: 'indeterminate' },
  { lists: ['blocked'], statuses: ['blocked'], category: null },
  { lists: ['in review', 'review'], statuses: ['in review', 'review'], category: null },
  { lists: ['done', 'completed', 'closed'], statuses: ['done', 'completed', 'closed'], category: 'done' }
] as const;
const norm = (name: string) => name.toLowerCase().replace(/[^a-z0-9+]+/g, ' ').trim();

/**
 * Lists and statuses mapped by English defaults plus statusCategory fallback. The Done status: the status named Done
 * (or Completed/Closed), else the statuses of the "done" category; none chosen when neither exists. What stays unmapped
 * comes back as warnings, worded as the wizard shows them while the draft changes (mapping-rules.ts).
 */
export function proposeStatus(found: StatusDiscovery): { trello: EditableFlowConfig['trello']; status: EditableFlowConfig['status']; warnings: string[] } {
  const open = found.lists.filter(l => !l.closed);
  const byName = (names: readonly string[]) => names.flatMap(name => found.statuses.filter(s => norm(s.name) === name).map(s => s.id));
  const doneCategory = found.statuses.filter(s => s.category === 'done').map(s => s.id);
  // Pass 1: exact normalized name matches.
  const matched = open.map(list => {
    const group = STATUS_GROUPS.find(g => (g.lists as readonly string[]).includes(norm(list.name)));
    const ids = group ? [...new Set(byName(group.statuses))] : [];
    return { list, group, ids };
  });
  const claimed = new Set(matched.flatMap(m => m.ids));
  // Pass 2: Jira statusCategory fallback for standard lists that got no name match (e.g. localized Jira workflows).
  for (const m of matched) {
    if (m.ids.length || !m.group?.category) continue;
    const fallback = found.statuses.filter(s => s.category === m.group!.category && !claimed.has(s.id)).map(s => s.id);
    if (fallback.length) {
      m.ids = fallback;
      for (const id of fallback) claimed.add(id);
    }
  }
  const lists = matched.flatMap(({ list, ids }) => ids.length ? [{ listId: list.id, name: list.name, statusIds: ids, defaultStatusId: ids[0]! }] : []);
  const mapped = new Set(lists.flatMap(l => l.statusIds));
  const first = (ids: string[]) => ids.find(id => mapped.has(id)) ?? ids[0];
  const done = first(byName(['done', 'completed', 'closed'])) ?? first(doneCategory) ?? '';
  const backlog = open.find(l => norm(l.name) === 'backlog' && lists.some(m => m.listId === l.id));
  const trello = { lists: found.lists.map(({ id, name, closed }) => ({ id, name, closed })), listsResolvedAt: found.readAt, defaultListId: backlog?.id ?? lists[0]?.listId ?? open[0]?.id ?? '' };
  const status = { resolvedAt: found.readAt, doneStatusId: done, statusNames: Object.fromEntries(found.statuses.map(s => [s.id, s.name])), lists };
  return { trello, status, warnings: mappingWarnings({ trello, status }) };
}

/** A skeleton configuration with only the identity: enough for the VS3 discovery reads. */
const skeleton = (i: OnboardingIdentity, jiraSite: string) => ({
  flow: i.flowName, users: [],
  jira: { site: jiraSite, projectKey: i.projectKey, projectId: i.projectId, issueType: { id: i.issueTypeId, name: i.issueTypeName } },
  trello: { boardId: i.boardId, boardShortLink: i.boardShortLink }
}) as unknown as SyncConfig;

export async function propose(source: FlowSource & { discovery?: ReaderFactory }, input: Record<string, unknown>): Promise<ProposeResponse> {
  const { identity, dir } = checkIdentity(source, input);
  const instance = resolveInstance(source), jiraSite = siteOf(source);
  const reader = sourceReader(dir, jiraSite, source.discovery), c = skeleton(identity, jiraSite);
  const [statusDiscovery, userDiscovery, fieldDiscovery] = await Promise.all([discoverStatuses(c, reader), discoverUsers(c, reader), discoverFields(c, reader)]);
  const { trello, status, warnings } = proposeStatus(statusDiscovery);
  // Name matches are confirmed by default, except the sync account itself (which would get assigned to every record).
  const users = userDiscovery.users.map(({ trelloMemberId, jiraAccountId, displayName }) => ({ trelloMemberId, jiraAccountId, displayName,
    confirmed: displayName !== userDiscovery.tokenOwner }));
  const draft: EditableFlowConfig = {
    pollIntervalMs: FLOW_DEFAULTS.pollIntervalMs, dryRun: FLOW_DEFAULTS.dryRun, titleSeparator: FLOW_DEFAULTS.titleSeparator, intakePerCycle: intakeDefault,
    trello, status, users, labels: { map: [], createMissingBoardLabels: false }, due: { timeZone: instance.defaultTimeZone, time: DEFAULT_DUE.time },
    customFields: [], footerFields: [], adoption: { ...FLOW_DEFAULTS.adoption }
  };
  // The board's "Task owner" dropdown leads the Jira assignee; options are matched to confirmed people by name.
  const owner = proposeOwner(fieldDiscovery.trello, users);
  if (owner) {
    draft.owner = owner;
    const notice = ownerNotice(owner, fieldDiscovery.trello);
    if (notice) warnings.push(notice);
  }
  if (userDiscovery.noMatch.trello.length) warnings.push(`Board members without a unique Jira match (not synced): ${userDiscovery.noMatch.trello.join(', ')}`);
  if (fieldDiscovery.proposals.length) warnings.push(`${fieldDiscovery.proposals.length} custom field ${fieldDiscovery.proposals.length === 1 ? 'match' : 'matches'} found: add them on the Custom & footer fields tab if this board needs them`);
  const worst = intakeWorstCase({ ...draft, users } as never);
  if (draft.intakePerCycle * worst > intakeLimit) warnings.push(`Write budget: ${draft.intakePerCycle} × ${worst} worst-case writes per new record exceeds ${intakeLimit}; lower the intake per cycle`);
  return { identity, draft, statusDiscovery, userDiscovery: { ...userDiscovery, users: userDiscovery.users.map(u => ({ ...u, confirmed: users.find(x => x.trelloMemberId === u.trelloMemberId)!.confirmed })) }, fieldDiscovery, warnings };
}

// ---- Step 2 → 3: the candidate configuration --------------------------------------------------------
/** The Jira site of a new flow: this host's configured instance site (or an existing flow's site). */
function siteOf(source: FlowSource): string {
  const site = instanceSite(source);
  if (!site) throw new Conflict('instance_not_configured', 'No Jira Cloud site configured: set JT_SYNC_JIRA_SITE or configure instance.json');
  return site;
}
export function candidateConfig(source: FlowSource, identity: OnboardingIdentity, config: EditableFlowConfig): Record<string, unknown> {
  const instance = resolveInstance(source), jiraSite = siteOf(source);
  const flow = identity.flowName, files = join(source.etcDir, 'flows', flow);
  const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const rawAdoption = pickObj(config.adoption, ['rule', 'archived', 'manualPairs']);
  const adoption = obj(rawAdoption) ? Object.fromEntries(Object.entries(rawAdoption)
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([k, v]) => [k, k === 'manualPairs' ? pick(v, ['cardId', 'issueKey']) : v])) : {};
  const status = obj(config.status) ? { ...pickObj(config.status, ['resolvedAt', 'doneStatusId', 'statusNames', 'lists']) as Record<string, unknown>, lists: pick(config.status.lists, ['listId', 'name', 'statusIds', 'defaultStatusId']) } : config.status;
  const labels = obj(config.labels) ? { ...pickObj(config.labels, ['map', 'createMissingBoardLabels']) as Record<string, unknown>, map: pick(config.labels.map, ['trello', 'jira']) } : config.labels;
  const due = obj(config.due) ? { timeZone: config.due.timeZone ?? instance.defaultTimeZone, time: config.due.time ?? DEFAULT_DUE.time } : { timeZone: instance.defaultTimeZone, time: DEFAULT_DUE.time };
  const footer = {
    marker: instance.footerMarker,
    ...(instance.acceptedFooterMarkers.length ? { acceptedMarkers: [...instance.acceptedFooterMarkers] } : {})
  };
  const customFields = Array.isArray(config.customFields)
    ? config.customFields.map(item => {
        const p = pickObj(item, ['trelloFieldId', 'jiraFieldId', 'trelloType', 'jiraSchema', 'direction', 'jiraClearable', 'optionMap', 'valueMap']);
        if (obj(p) && obj(p.jiraSchema)) p.jiraSchema = pickObj(p.jiraSchema, ['type', 'custom', 'system', 'items']);
        return p;
      })
    : config.customFields;
  return {
    flow, titleSeparator: config.titleSeparator,
    jira: { site: jiraSite, projectKey: identity.projectKey, projectId: identity.projectId, issueType: { id: identity.issueTypeId, name: identity.issueTypeName },
      credentialsFile: join(files, CREDENTIAL_FILES.jira) },
    trello: { boardShortLink: identity.boardShortLink, boardId: identity.boardId, lists: pick(config.trello?.lists, ['id', 'name', 'closed']), listsResolvedAt: config.trello?.listsResolvedAt,
      defaultListId: config.trello?.defaultListId, credentialsFile: join(files, CREDENTIAL_FILES.trello) },
    status,
    allowlist: { boardIds: [identity.boardId], projectIds: [identity.projectId] },
    footer,
    pollIntervalMs: config.pollIntervalMs, stateFile: join(source.stateDir ?? HOST_STATE_DIR, `${flow}.sqlite`), dryRun: config.dryRun,
    ...(config.intakePerCycle !== intakeDefault ? { intakePerCycle: config.intakePerCycle } : {}),
    users: pick(config.users, ['trelloMemberId', 'jiraAccountId', 'displayName', 'confirmed']),
    labels, due, customFields, footerFields: pick(config.footerFields, ['trelloFieldId', 'label']),
    ...(ownerOf(config.owner) ? { owner: ownerOf(config.owner) } : {}),
    ...(Object.keys(adoption).length ? { adoption } : {})
  };
}
/** The approved entry the helper derives from the same identity (validated together with the configuration). */
export const proposedEntry = (i: OnboardingIdentity, jiraSite: string): ApprovedFlow =>
  ({ flow: i.flowName, label: i.label, jiraSite, boardId: i.boardId, boardShortLink: i.boardShortLink, projectId: i.projectId, projectKey: i.projectKey, issueType: { id: i.issueTypeId, name: i.issueTypeName } });

export function prepareRequest(source: FlowSource, input: Record<string, unknown>) {
  const { identity } = checkIdentity(source, input);
  const config = input.config as EditableFlowConfig | undefined;
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new BadRequest('config must be the reviewed mapping (a JSON object)');
  const candidate = candidateConfig(source, identity, config);
  const jiraSite = (candidate.jira as { site: string }).site;
  const result = validate(candidate as never, [...approvedOf(source).filter(entry => entry.flow !== identity.flowName), proposedEntry(identity, jiraSite)]);
  return { identity, candidate, result };
}

// ---- Step 3: the dry-run summary ------------------------------------------------------------------
export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export const adoptionDir = (found: Discovered) => join(dirname(found.stateFile!), 'adoption', found.flow);
export function planOf(found: Discovered): { bytes: Buffer; sha: string } | null {
  if (!found.stateFile) return null;
  try { const bytes = readFileSync(join(adoptionDir(found), 'adoption-plan.json')); return { bytes, sha: sha256(bytes) }; } catch { return null; }
}
/** Total adoptable pairs in a plan plus confirmed manual pairs; > 0 requires priorSyncOffConfirmed. */
export function adoptablePairCount(planBytes: Buffer, manualPairsCount: number): number {
  let p: AdoptionPlan;
  try { p = JSON.parse(planBytes.toString('utf8')) as AdoptionPlan; } catch { throw new Conflict('plan_unreadable', 'The adoption plan on the host is not valid JSON; run the dry run again'); }
  if (!p?.counts) throw new Conflict('plan_unreadable', 'The adoption plan on the host is incomplete; run the dry run again');
  return (p.counts.mutualPairs ?? 0) + (p.counts.repairablePairs ?? 0) + manualPairsCount;
}

const num = (text: string | undefined) => Number(text ?? 0);
const stampOf = (name: string) => /^dry-run-(\d{8}T\d{6}Z)\.[A-Za-z0-9]{6}$/.exec(name)?.[1];
const isoStamp = (stamp: string) => `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`;

/** The formatApply lines of adopt-apply --dry-run (apps/sync/adopt-apply.ts), parsed back. */
export function parseDryRun(text: string, ranAt: string, links: Map<string, string>): DryRunSummary['dryRun'] {
  const head = /^Dry run \(nothing stored, nothing written\): rule (Trello leads|changed last wins), archived pairs (suspended|skip)\.$/m.exec(text);
  const pairs = /^Pairs: (\d+) would be adopted, (\d+) already adopted, (\d+) would be stored suspended \(archived card\), (\d+) deferred to the next run, (\d+) skipped, (\d+) held\.$/m.exec(text);
  const footers = /^Footers to write: (\d+) on cards, (\d+) on issues; existing attachments shown as link lines: (\d+)\.$/m.exec(text);
  const writes = /^Engine writes expected in its first cycle: (\d+) \(budget (\d+)\)\.$/m.exec(text);
  const repaired = /^Pairs repaired by rule or confirmed manually: (\d+)\.$/m.exec(text);
  if (!head || !pairs || !footers || !writes) return null;
  const fields = [...text.matchAll(/^ {2}(.+): (\d+) equal, (\d+) to Jira, (\d+) to Trello, (\d+) not written \(held or kept\)$/gm)]
    .map(m => ({ field: m[1]!, equal: num(m[2]), toJira: num(m[3]), toTrello: num(m[4]), notWritten: num(m[5]) }));
  const lines = (kind: string): DryRunPairLine[] => [...text.matchAll(new RegExp(`^ {2}${kind} (\\S+) / (\\S+): (.*)$`, 'gm'))]
    .slice(0, MAX_LIST).map(m => ({ issue: m[1]!, card: m[2]!, issueUrl: links.get(m[1]!) ?? null, cardUrl: links.get(m[2]!) ?? null, text: m[3]! }));
  return {
    ranAt, rule: head[1] === 'Trello leads' ? 'trello-leads' : 'last-change-wins', archived: head[2]!,
    pairs: { adopt: num(pairs[1]), alreadyAdopted: num(pairs[2]), suspended: num(pairs[3]), deferred: num(pairs[4]), skipped: num(pairs[5]), held: num(pairs[6]), repaired: num(repaired?.[1]) },
    footers: { cards: num(footers[1]), issues: num(footers[2]), attachmentLines: num(footers[3]) },
    firstCycleWrites: num(writes[1]), budget: num(writes[2]) || RELEASE_BUDGET, fields,
    repaired: lines('repaired'), skipped: lines('skipped'), held: lines('held'), deferred: lines('deferred')
  };
}

export function dryRunSummary(found: Discovered): DryRunSummary | null {
  const plan = planOf(found);
  if (!plan) return null;
  let p: AdoptionPlan;
  try { p = JSON.parse(plan.bytes.toString('utf8')) as AdoptionPlan; } catch { throw new Conflict('plan_unreadable', 'The adoption plan on the host is not valid JSON; run the dry run again'); }
  if (!p?.counts || !p.records) throw new Conflict('plan_unreadable', 'The adoption plan on the host is incomplete; run the dry run again');
  const records = [...p.records.cards, ...p.records.issues];
  const links = new Map(records.map(r => [r.ref, r.url]));
  const adopted = new Set(['mutual', 'repairable']);
  const tally = (list: typeof p.records.cards) => list.filter(r => !adopted.has(r.class)).reduce<Record<string, number>>((t, r) => ({ ...t, [r.class]: (t[r.class] ?? 0) + 1 }), {});
  // The newest dry-run output written after this plan (host-adopt.sh keeps one file per run, named with its UTC start).
  const dir = adoptionDir(found), planned = p.generatedAt.slice(0, 19).replace(/[-:]/g, '') + 'Z';
  let file: string | undefined, stamp: string | undefined;
  try {
    for (const name of readdirSync(dir)) { const s = stampOf(name); if (s && s >= planned && (!stamp || s > stamp)) { stamp = s; file = name; } }
  } catch { /* no outputs */ }
  const fullText = file ? redactText(readFileSync(join(dir, file), 'utf8')) : '';
  const dryRun = stamp ? parseDryRun(fullText, isoStamp(stamp), links) : null;
  const activeRule = dryRun?.rule ?? 'trello-leads';
  const issueByKey = new Map(p.records.issues.map(r => [r.ref, r]));
  const manualCandidates: ManualCandidate[] = p.records.cards.flatMap(card => {
    if (adopted.has(card.class) || card.class === 'security') return [];
    const key = card.titleKey ?? card.links.find(link => /^[A-Z][A-Z0-9_]*-\d+$/.test(link));
    const issue = key ? issueByKey.get(key) : undefined;
    if (!issue || adopted.has(issue.class) || issue.class === 'security') return [];
    return [{ cardId: card.id, card: card.ref, cardTitle: card.title, cardUrl: card.url, issueKey: issue.ref, issueTitle: issue.title, issueUrl: issue.url, reason: card.detail, archived: !!card.archived }];
  }).slice(0, MAX_LIST);
  const descriptions = p.pairs.flatMap(pair => pair.fields.filter(f => f.field === 'description' && f.state !== 'equal').map(f => {
    const target = activeRule === 'trello-leads' || f.newer === 'trello' ? 'Jira' : 'Trello';
    const held = f.state === 'unreadable' || (f.note?.includes(`write to ${target} would be held`) ?? false);
    return {
      issue: pair.issue, card: pair.card, issueUrl: pair.issueUrl, cardUrl: pair.cardUrl, title: pair.title,
      action: held ? 'hold' as const : 'rewrite' as const,
      reason: f.note ?? (f.newer ? `the descriptions differ; newer side: ${f.newer === 'trello' ? 'Trello' : 'Jira'}` : 'the descriptions differ')
    };
  })).slice(0, MAX_LIST);
  const attention = (['trello', 'jira'] as const).flatMap(side => (side === 'trello' ? p.records.cards : p.records.issues).filter(r => !adopted.has(r.class) && r.class !== 'noLink').slice(0, MAX_LIST)
    .map(r => ({ provider: side, ref: r.ref, title: r.title, url: r.url, class: r.class, detail: r.detail, archived: !!r.archived })));
  return {
    flow: found.flow, planSha256: plan.sha, plannedAt: p.generatedAt, readAt: p.readAt,
    board: { name: p.board.name, url: p.board.url }, project: { key: p.project.key, name: p.project.name, url: p.project.url },
    counts: { cards: p.counts.cards, archivedCards: p.counts.archivedCards, issues: p.counts.issues, mutualPairs: p.counts.mutualPairs, repairablePairs: p.counts.repairablePairs,
      openPairs: p.counts.openPairs, archivedPairs: p.counts.archivedPairs },
    untouched: { cards: tally(p.records.cards), issues: tally(p.records.issues) },
    dryRun,
    descriptions, attention, manualCandidates, reportText: fullText.slice(0, 64 * 1024)
  };
}

// ---- Step 4: activation, discard, removal -------------------------------------------------------------
/** The installed draft with the operator's last adoption choices; configJson only when it differs from the installed file. */
export function activationConfig(source: FlowSource, installed: Installed, input: ActivateRequest['adoptionOptions']): string | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequest('adoptionOptions must be an object');
  const next = structuredClone(installed.raw) as SyncConfig;
  const adoption: NonNullable<SyncConfig['adoption']> = { ...(next.adoption ?? {}) };
  if (input.rule !== undefined) adoption.rule = input.rule;
  if (input.archived !== undefined) adoption.archived = input.archived;
  if (input.manualPairs !== undefined) {
    if (!Array.isArray(input.manualPairs)) throw new BadRequest('manualPairs must be a list');
    if (input.manualPairs.length) adoption.manualPairs = input.manualPairs.map(pair => ({ cardId: pair?.cardId, issueKey: pair?.issueKey })); else delete adoption.manualPairs;
  }
  next.adoption = adoption;
  if (canonical(next) === canonical(installed.raw)) return undefined;
  const result = validate(next as never, approvedOf(source));
  if (!result.valid) throw new BadRequest(`Adoption options refused: ${result.errors.map(e => e.message).join('; ')}`);
  return JSON.stringify(next);
}

/** Completed cycles, pairs and whether the flow has ever started (enabledAt or create intents), read only. */
export function stateUse(found: Discovered): { cycles: number; pairs: number; started: boolean } {
  if (!found.stateFile || !existsSync(found.stateFile)) return { cycles: 0, pairs: 0, started: false };
  const db = new DatabaseSync(found.stateFile, { readOnly: true });
  try {
    const read = <T>(sql: string, pick: (row: Record<string, unknown> | undefined) => T, zero: T): T => {
      try { return pick(db.prepare(sql).get(found.flow) as Record<string, unknown> | undefined); } catch (error) { if (/no such table/.test(String(error))) return zero; throw error; }
    };
    const cycles = read("SELECT value FROM cursors WHERE flow=? AND name='completedCycles'", row => Number(JSON.parse(String(row?.value ?? '0'))) || 0, 0);
    const pairs = read('SELECT count(*) AS n FROM pairs WHERE flow=?', row => Number(row?.n ?? 0), 0);
    const intents = read('SELECT count(*) AS n FROM create_intents WHERE flow=?', row => Number(row?.n ?? 0), 0);
    const enabled = read("SELECT value FROM cursors WHERE flow=? AND name='enabledAt'", row => Boolean(row?.value), false);
    return { cycles, pairs, started: cycles > 0 || pairs > 0 || intents > 0 || enabled };
  } finally { db.close(); }
}

