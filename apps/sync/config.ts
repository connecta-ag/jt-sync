import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { intakeDefault, intakeLimit, intakeWorstCase } from './intake.ts';

export interface SyncConfig {
  flow: string;
  jira: {
    /** The Jira Cloud site: an https origin without path, query or credentials, e.g. https://your-org.atlassian.net. */
    site: string;
    projectKey: string;
    projectId: string;
    issueType: { id: string; name: string };
    credentialsFile: string;
  };
  trello: {
    boardShortLink: string;
    boardId: string;
    lists: { id: string; name: string; closed: boolean }[];
    listsResolvedAt: string | null;
    defaultListId: string;
    credentialsFile: string;
  };
  /** Each mapped list owns a group of Jira statuses; the default is the transition target. */
  status: {
    resolvedAt: string; doneStatusId: string; statusNames: Record<string, string>;
    lists: { listId: string; name: string; statusIds: string[]; defaultStatusId: string }[];
  };
  allowlist: { boardIds: string[]; projectIds: string[] };
  /** Optional: only records whose title contains this text get a counterpart (live test isolation). */
  pairTitleFilter?: string;
  /** Optional: a record whose title contains this text never becomes a new origin (live tests and a service share a test board). */
  pairTitleExclude?: string;
  /** Soak driver: its own state file; it runs only when allowBoardId and allowProjectId name this flow's board and project (soak.ts). */
  soak?: { stateFile: string; allowBoardId: string; allowProjectId: string; runId?: string };
  /** The ownership marker the engine writes into its footer links (default jt-sync-v1) and older markers it still reads as its own. */
  footer?: FooterConfig;
  /** New records whose intake starts per cycle (default 3); refused when this times the worst case exceeds 40 of the gate's 50 writes. */
  intakePerCycle?: number;
  pollIntervalMs: number;
  stateFile: string;
  dryRun: boolean;
  titleSeparator: string;
  customFields?: CustomFieldMapping[];
  footerFields?: FooterField[];
  /** FT3: only confirmed entries are used. */
  users?: UserMapEntry[];
  /** A board dropdown that names the responsible person (e.g. "Task owner"): it leads the Jira assignee. */
  owner?: OwnerField;
  /** FT3: explicit pairs override the name rule; board labels are created only when the switch is on. */
  labels?: { map?: { trello: string; jira: string }[]; createMissingBoardLabels?: boolean };
  /** FT3: a Jira date becomes this wall time in this zone on the card. */
  due?: { timeZone?: string; time?: string };
  /** adopt-apply: pairs the planner could not prove, confirmed by the owner. Accepted only with evidence. */
  adoption?: { rule?: 'trello-leads' | 'last-change-wins'; archived?: 'suspended' | 'skip'; manualPairs?: { cardId: string; issueKey: string }[] };
}
export interface FooterField { trelloFieldId: string; label?: string }
export interface FooterConfig { marker?: string; acceptedMarkers?: string[] }
export interface JiraFieldSchema { type: string; custom?: string; system?: string; items?: string }
export type CustomFieldType = 'text' | 'number' | 'date' | 'checkbox' | 'list';
export type CustomDirection = 'both' | 'trelloToJira' | 'jiraToTrello';
export interface CustomFieldMapping {
  trelloFieldId: string; jiraFieldId: string; trelloType: CustomFieldType; jiraSchema: JiraFieldSchema;
  direction: CustomDirection;
  /** False: an empty card value has no Jira counterpart; later real values still sync. */
  jiraClearable?: boolean;
  /** Trello option id to Jira option id or exact option value. Unlisted options have no counterpart. */
  optionMap?: Record<string, string>;
  /** Checkbox true and false to Jira option id/value or boolean; false may mean an empty checkbox array. */
  valueMap?: {true: string | boolean; false: string | boolean | null};
}

/** Only known plain text and single-value Jira schemas are safe targets. Textarea is ADF in API v3. */
export function jiraFieldType(schema: JiraFieldSchema): 'text' | 'number' | 'date' | 'datetime' | 'boolean' | 'select' | 'checkbox' | 'priority' | undefined {
  const custom = schema.custom?.split(':').at(-1);
  if (custom === 'textarea' || schema.system === 'description') return;
  if (schema.type === 'string' && (custom === 'textfield' || !custom && schema.system === 'summary')) return 'text';
  if (schema.type === 'array' && custom === 'multicheckboxes' && schema.items === 'option') return 'checkbox';
  if (schema.type === 'option' && custom === 'select') return 'select';
  if (schema.type === 'priority') return 'priority';
  if (['number', 'date', 'datetime', 'boolean'].includes(schema.type)) return schema.type as 'number' | 'date' | 'datetime' | 'boolean';
}
export function compatibleCustomField(type: CustomFieldType, schema: JiraFieldSchema): boolean {
  const jira = jiraFieldType(schema);
  return type === 'text' ? jira === 'text' : type === 'number' ? jira === 'number' : type === 'date' ? jira === 'date' || jira === 'datetime'
    : type === 'checkbox' ? jira === 'select' || jira === 'checkbox' || jira === 'boolean' : type === 'list' && (jira === 'select' || jira === 'priority');
}

function validateCustomFields(mappings: unknown): void {
  if (mappings === undefined) return;
  if (!Array.isArray(mappings)) throw new ConfigError('Invalid custom field mappings');
  const seenT = new Set<string>(), seenJ = new Set<string>();
  for (const m of mappings as CustomFieldMapping[]) {
    if (!m || typeof m.trelloFieldId !== 'string' || typeof m.jiraFieldId !== 'string' || !/^[a-f0-9]{24}$/.test(m.trelloFieldId) || !/^(?:[a-z][a-zA-Z0-9]*|customfield_\d+)$/.test(m.jiraFieldId)
      || !['both', 'trelloToJira', 'jiraToTrello'].includes(m.direction) || !m.jiraSchema || !compatibleCustomField(m.trelloType, m.jiraSchema)
      || m.jiraClearable !== undefined && typeof m.jiraClearable !== 'boolean'
      || seenT.has(m.trelloFieldId) || seenJ.has(m.jiraFieldId)) throw new ConfigError('Invalid or unsupported custom field mapping (rich text is unsupported)');
    seenT.add(m.trelloFieldId); seenJ.add(m.jiraFieldId);
    if (m.optionMap !== undefined && (m.trelloType !== 'list' || !m.optionMap || typeof m.optionMap !== 'object' || Array.isArray(m.optionMap)
      || !Object.entries(m.optionMap).every(([id, value]) => /^[a-f0-9]{24}$/.test(id) && typeof value === 'string' && !!value)
      || new Set(Object.values(m.optionMap)).size !== Object.values(m.optionMap).length)) throw new ConfigError('Invalid custom field option map');
    if (m.trelloType === 'checkbox') {
      const values = m.valueMap, jira = jiraFieldType(m.jiraSchema);
      const nonempty = (v: unknown) => typeof v === 'string' && !!v;
      if (!values || (jira === 'boolean' ? typeof values.true !== 'boolean' || typeof values.false !== 'boolean'
        : !nonempty(values.true) || !(nonempty(values.false) || jira === 'checkbox' && values.false === null))
        || values.true === values.false) throw new ConfigError('Checkbox requires an explicit, reversible value map');
    } else if (m.valueMap !== undefined) throw new ConfigError('Value map is only supported for a checkbox');
  }
}
function validateFooterFields(fields: unknown, mappings: CustomFieldMapping[] = []): void {
  if (fields === undefined) return;
  if (!Array.isArray(fields)) throw new ConfigError('Invalid footer fields');
  const seen = new Set<string>();
  for (const field of fields as FooterField[]) {
    if (!field || typeof field.trelloFieldId !== 'string' || !/^[a-f0-9]{24}$/.test(field.trelloFieldId)
      || field.label !== undefined && (typeof field.label !== 'string' || !field.label.trim() || /[\r\n]/.test(field.label))
      || seen.has(field.trelloFieldId)) throw new ConfigError('Invalid or duplicate footer field');
    if (mappings.some(mapping => mapping.trelloFieldId === field.trelloFieldId)) throw new ConfigError('A footer field cannot also be mapped in customFields');
    seen.add(field.trelloFieldId);
  }
}
export interface UserMapEntry { trelloMemberId: string; jiraAccountId: string; displayName: string; confirmed: boolean }
/** One board dropdown field; each mapped option stands for one confirmed person of `users` (by Trello member id). */
export interface OwnerField { trelloFieldId: string; options: { optionId: string; trelloMemberId: string }[] }
function validateOwner(owner: unknown, users: UserMapEntry[] = [], mappings: CustomFieldMapping[] = []): void {
  if (owner === undefined) return;
  const o = owner as OwnerField, id = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{24}$/.test(v);
  if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).some(key => key !== 'trelloFieldId' && key !== 'options')
    || !id(o.trelloFieldId) || !Array.isArray(o.options) || !o.options.length) throw new ConfigError('Invalid owner field');
  if (mappings.some(mapping => mapping.trelloFieldId === o.trelloFieldId)) throw new ConfigError('The owner field cannot also be mapped in customFields');
  const confirmed = new Set(users.filter(user => user.confirmed).map(user => user.trelloMemberId)), options = new Set<string>(), members = new Set<string>();
  for (const option of o.options) {
    if (!option || !id(option.optionId) || !id(option.trelloMemberId) || Object.keys(option).some(key => key !== 'optionId' && key !== 'trelloMemberId')
      || options.has(option.optionId) || members.has(option.trelloMemberId)) throw new ConfigError('Invalid or duplicate owner option');
    if (!confirmed.has(option.trelloMemberId)) throw new ConfigError('An owner option must name a confirmed person of the user map');
    options.add(option.optionId); members.add(option.trelloMemberId);
  }
}

export function expandPath(value: string): string {
  return resolve(value.startsWith('~/') ? homedir() + value.slice(1) : value);
}

export class DraftConfigError extends Error {}
/** A configuration refused by validateConfig; its message is a fixed text without values. */
export class ConfigError extends Error {}

export function loadConfig(filename: string, dryRun = false, approved: readonly ApprovedFlow[] | undefined = configuredApprovedFlows()): SyncConfig {
  const value: unknown = JSON.parse(readFileSync(filename, 'utf8'));
  // A draft (adoption proposals not yet confirmed by the owner) is never usable by a command that can write.
  if (value && typeof value === 'object' && 'draft' in value) throw new DraftConfigError('Draft configuration: only adopt-plan may read it');
  normalizeSite(value);
  validateConfig(value, approved);
  const config = structuredClone(value);
  config.dryRun ||= dryRun;
  config.stateFile = expandPath(config.stateFile);
  config.jira.credentialsFile = expandPath(config.jira.credentialsFile);
  config.trello.credentialsFile = expandPath(config.trello.credentialsFile);
  if (config.soak) config.soak.stateFile = expandPath(config.soak.stateFile);
  return config;
}

/** One flow the owner has approved: a board and a project that the engine may keep in step, nothing else. */
export interface ApprovedFlow {
  flow: string; label: string; jiraSite: string; boardId: string; boardShortLink: string; projectId: string; projectKey: string;
  /** The Jira issue type of the counterparts. */
  issueType: { id: string; name: string };
}

/**
 * The approved flows registry of a managed host (the web UI writes it). Its path is JT_SYNC_APPROVED_FLOWS, else this
 * default; when either is present, every configuration must match one of its entries.
 */
export const approvedFlowsFile = '/etc/jt-sync-engine/approved-flows.json';
export interface ApprovedFlowRegistryEntry extends ApprovedFlow { approvedBy: string; approvedAt: string }
export interface ApprovedFlowRegistry { version: 1; flows: ApprovedFlowRegistryEntry[] }
const registryKeys = ['flow', 'label', 'jiraSite', 'boardId', 'boardShortLink', 'projectId', 'projectKey', 'issueType', 'approvedBy', 'approvedAt'];
/** Flow names a registry entry may not take: the soak and the host's own directories. */
const reservedFlows = ['soak', 'shared', 'new'];
const text = (value: unknown, max: number) => typeof value === 'string' && !!value.trim() && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const plainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** One registry entry, refused with a fixed text naming its position; every id has the engine's own form. */
function registryEntry(value: unknown, at: number): ApprovedFlowRegistryEntry {
  const e = value as Record<string, unknown>, type = e?.issueType as Record<string, unknown> | undefined;
  if (!plainObject(e) || Object.keys(e).some(key => !registryKeys.includes(key))
    || typeof e.flow !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(e.flow) || reservedFlows.includes(e.flow)
    || !text(e.label, 80) || !validJiraSite(e.jiraSite) || e.jiraSite !== normalizeJiraSite(e.jiraSite)
    || typeof e.boardId !== 'string' || !/^[a-f0-9]{24}$/.test(e.boardId)
    || typeof e.boardShortLink !== 'string' || !/^[A-Za-z0-9]{8}$/.test(e.boardShortLink)
    || typeof e.projectId !== 'string' || !/^\d{1,12}$/.test(e.projectId) || typeof e.projectKey !== 'string' || !/^[A-Z][A-Z0-9_]{0,19}$/.test(e.projectKey)
    || !plainObject(type) || Object.keys(type).some(key => key !== 'id' && key !== 'name') || typeof type.id !== 'string' || !/^\d{1,12}$/.test(type.id) || !text(type.name, 60)
    || typeof e.approvedBy !== 'string' || !/^[A-Za-z0-9._@+-]{1,64}$/.test(e.approvedBy)
    || typeof e.approvedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(e.approvedAt) || Number.isNaN(Date.parse(e.approvedAt))) {
    throw new ConfigError(`Invalid approved flows registry: entry ${at + 1} is malformed`);
  }
  return Object.freeze({...e, issueType: Object.freeze({id: type.id as string, name: type.name as string})}) as ApprovedFlowRegistryEntry;
}

/**
 * The registry text as approved entries: {"version": 1, "flows": [...]}. Refused (ConfigError) when malformed or when
 * any flow name, board id, board short link, project id or project key repeats within the file.
 */
export function parseApprovedFlows(source: string): readonly ApprovedFlowRegistryEntry[] {
  let value: unknown;
  try { value = JSON.parse(source); } catch { throw new ConfigError('Invalid approved flows registry: not JSON'); }
  if (!plainObject(value) || value.version !== 1 || !Array.isArray(value.flows) || Object.keys(value).some(key => key !== 'version' && key !== 'flows')) {
    throw new ConfigError('Invalid approved flows registry: expected {"version": 1, "flows": [...]}');
  }
  const entries = value.flows.map(registryEntry);
  for (const key of ['flow', 'boardId', 'boardShortLink', 'projectId', 'projectKey'] as const) {
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry[key])) throw new ConfigError(`Invalid approved flows registry: ${key} of flow ${entry.flow} is already approved for another flow`);
      seen.add(entry[key]);
    }
  }
  return Object.freeze(entries);
}

/** The entries of one registry file; a missing file approves nothing. A malformed registry is refused, never skipped. */
export function loadApprovedFlows(file: string): readonly ApprovedFlow[] {
  let source: string;
  try { source = readFileSync(file, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([]);
    throw new ConfigError('Approved flows registry unreadable');
  }
  return parseApprovedFlows(source);
}

/**
 * The registry this process enforces: JT_SYNC_APPROVED_FLOWS when set (a missing file then approves nothing), else
 * the default file when it exists. undefined: standalone mode, where a configuration needs only to pass validateConfig
 * (one board, one project, both on the allowlist).
 */
export function configuredApprovedFlows(env: NodeJS.ProcessEnv = process.env): readonly ApprovedFlow[] | undefined {
  if (env.JT_SYNC_APPROVED_FLOWS) return loadApprovedFlows(env.JT_SYNC_APPROVED_FLOWS);
  return existsSync(approvedFlowsFile) ? loadApprovedFlows(approvedFlowsFile) : undefined;
}

/** The approved entry whose name, Jira site and every id match the configuration exactly, else undefined. */
export function approvedFlowOf(c: Pick<SyncConfig, 'flow' | 'jira' | 'trello'> | undefined, approved: readonly ApprovedFlow[]): ApprovedFlow | undefined {
  const entry = approved.find(item => item.flow === c?.flow);
  return entry && c?.jira?.site === entry.jiraSite && c.jira.projectKey === entry.projectKey && c.jira.projectId === entry.projectId
    && !!entry.issueType && c.jira.issueType?.id === entry.issueType.id && c.jira.issueType.name === entry.issueType.name
    && c.trello?.boardShortLink === entry.boardShortLink && c.trello.boardId === entry.boardId ? entry : undefined;
}

/** A Jira Cloud site: an https origin with a host name, without credentials, path, query or fragment. */
export function validJiraSite(value: unknown): value is string {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && (url.pathname === '/' || url.pathname === '')
      && !url.search && !url.hash && !value.includes('?') && !value.includes('#') && value.replace(/\/$/, '').toLowerCase() === url.origin.toLowerCase();
  } catch { return false; }
}
/** The site as its origin, without a trailing slash: the form every engine URL is built from. */
export const normalizeJiraSite = (site: string): string => new URL(site).origin;
/** The loaders accept a trailing slash or upper case host; the configuration in memory always holds the normalized origin. */
function normalizeSite(value: unknown): void {
  const jira = plainObject(value) && plainObject(value.jira) ? value.jira : undefined;
  if (jira && validJiraSite(jira.site)) jira.site = normalizeJiraSite(jira.site);
}

/** A footer ownership marker: lower case letters, digits and hyphens, 3 to 32 characters (default jt-sync-v1); never a provider name. */
export const footerMarkerPattern = /^[a-z0-9][a-z0-9-]{2,31}$/;
const validMarkerName = (marker: unknown): marker is string => typeof marker === 'string' && footerMarkerPattern.test(marker) && marker !== 'jira' && marker !== 'trello';
function validFooterConfig(footer: unknown): boolean {
  if (footer === undefined) return true;
  if (!plainObject(footer) || Object.keys(footer).some(key => key !== 'marker' && key !== 'acceptedMarkers')) return false;
  const markers = footer.acceptedMarkers;
  return (footer.marker === undefined || validMarkerName(footer.marker))
    && (markers === undefined || Array.isArray(markers) && markers.length <= 8 && new Set(markers).size === markers.length
      && markers.every(validMarkerName));
}

/** An absolute or home-relative path without control characters (a newline would forge the host's check-config records). */
export function safePath(p: unknown): p is string {
  return typeof p === 'string' && (isAbsolute(p) || p.startsWith('~/')) && !/[\u0000-\u001f\u007f]/.test(p);
}

// The write budget per new record lives in intake.ts (pure: the web UI imports it too).
export { intakeDefault, intakeLimit, intakeWorstCase, intakeWrites } from './intake.ts';


/**
 * The whole configuration: one board and one project, both on the allowlist, the Jira site, paths, mappings and
 * limits. With an approved list (a registry), the flow must also match one of its entries exactly.
 */
export function validateConfig(value: unknown, approved: readonly ApprovedFlow[] | undefined = configuredApprovedFlows()): asserts value is SyncConfig {
  const c = value as SyncConfig | undefined;
  validateCustomFields(c?.customFields);
  validateFooterFields(c?.footerFields, c?.customFields);
  validateOwner(c?.owner, c?.users, c?.customFields);
  const only = (values: unknown, expected: string) => Array.isArray(values) && values.length === 1 && values[0] === expected;
  if (!c || typeof c.flow !== 'string' || !/^[a-z0-9-]+$/.test(c.flow)
    || !validJiraSite(c.jira?.site) || c.jira.site !== normalizeJiraSite(c.jira.site)
    || typeof c.jira.projectId !== 'string' || !/^\d{1,12}$/.test(c.jira.projectId)
    || typeof c.jira.projectKey !== 'string' || !/^[A-Z][A-Z0-9_]{0,19}$/.test(c.jira.projectKey)
    || !plainObject(c.jira.issueType) || typeof c.jira.issueType.id !== 'string' || !/^\d{1,12}$/.test(c.jira.issueType.id) || !text(c.jira.issueType.name, 60)
    || typeof c.trello?.boardId !== 'string' || !/^[a-f0-9]{24}$/.test(c.trello.boardId)
    || typeof c.trello?.boardShortLink !== 'string' || !/^[A-Za-z0-9]{8}$/.test(c.trello.boardShortLink)
    || approved !== undefined && !approvedFlowOf(c, approved) || !validFooterConfig(c.footer)
    || !only(c.allowlist?.boardIds, c.trello.boardId) || !only(c.allowlist?.projectIds, c.jira.projectId)
    || !Number.isSafeInteger(c.pollIntervalMs) || c.pollIntervalMs < 1000
    || typeof c.dryRun !== 'boolean'
    || typeof c.titleSeparator !== 'string' || !c.titleSeparator.trim() || /[\r\n]/.test(c.titleSeparator)
    || !Array.isArray(c.trello.lists)
    || !c.trello.lists.every(l => /^[a-f0-9]{24}$/.test(l.id) && typeof l.name === 'string' && typeof l.closed === 'boolean')
    || !c.trello.lists.some(l => l.id === c.trello.defaultListId && !l.closed)
    || !(c.trello.listsResolvedAt === null || typeof c.trello.listsResolvedAt === 'string')
    || !validStatusMap(c) || !validFt3(c) || !validAdoption(c.adoption)
    || !(c.intakePerCycle === undefined || Number.isSafeInteger(c.intakePerCycle) && c.intakePerCycle >= 1)
    || !(c.pairTitleFilter === undefined || typeof c.pairTitleFilter === 'string' && c.pairTitleFilter.trim().length >= 8)
    || !(c.pairTitleExclude === undefined || typeof c.pairTitleExclude === 'string' && c.pairTitleExclude.trim().length >= 4)
    || !(c.soak === undefined || safePath(c.soak?.stateFile) && c.soak.allowBoardId === c.trello.boardId && c.soak.allowProjectId === c.jira.projectId
      && (c.soak.runId === undefined || typeof c.soak.runId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(c.soak.runId)))
    || ![c.stateFile, c.jira.credentialsFile, c.trello.credentialsFile].every(safePath)) {
    throw new ConfigError(approved === undefined ? 'Invalid configuration' : `Invalid configuration or not an approved flow (approved: ${approved.map(item => item.label).join(', ') || 'none'})`);
  }
  if ((c.intakePerCycle ?? intakeDefault) * intakeWorstCase(c) > intakeLimit) {
    throw new Error(`intakePerCycle ${c.intakePerCycle ?? intakeDefault} times ${intakeWorstCase(c)} worst case writes per new record exceeds ${intakeLimit} of the 50 writes per cycle`);
  }
  const root = fileURLToPath(new URL('../../', import.meta.url));
  for (const file of [c.stateFile, ...(c.soak ? [c.soak.stateFile] : [])]) {
    const state = expandPath(file);
    if (state === root.slice(0, -1) || state.startsWith(root)) throw new ConfigError('State file must be outside the repository');
  }
  if (c.soak && expandPath(c.soak.stateFile) === expandPath(c.stateFile)) throw new ConfigError('The soak needs its own state file');
}

function validStatusMap(c: SyncConfig): boolean {
  const s = c.status, open = new Set(c.trello.lists.filter(l => !l.closed).map(l => l.id));
  const ids = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every(id => typeof id === 'string' && /^\d+$/.test(id));
  return !!s && typeof s.resolvedAt === 'string' && typeof s.statusNames === 'object' && Array.isArray(s.lists)
    && s.lists.every(l => open.has(l.listId) && typeof l.name === 'string' && ids(l.statusIds) && l.statusIds.includes(l.defaultStatusId))
    && new Set(s.lists.map(l => l.listId)).size === s.lists.length
    && s.lists.some(l => l.statusIds.includes(s.doneStatusId));
}

function validAdoption(adoption: SyncConfig['adoption']): boolean {
  if (adoption === undefined) return true;
  const pairs = adoption?.manualPairs ?? [];
  return !!adoption && typeof adoption === 'object' && Array.isArray(pairs)
    && (adoption.rule === undefined || ['trello-leads', 'last-change-wins'].includes(adoption.rule))
    && (adoption.archived === undefined || ['suspended', 'skip'].includes(adoption.archived))
    && pairs.every(p => /^[a-f0-9]{24}$/.test(p?.cardId ?? '') && /^[A-Z][A-Z0-9_]*-\d+$/.test(p?.issueKey ?? ''))
    && new Set(pairs.map(p => p.cardId)).size === pairs.length && new Set(pairs.map(p => p.issueKey)).size === pairs.length;
}

function validFt3(c: SyncConfig): boolean {
  const users = c.users ?? [], confirmed = users.filter(u => u.confirmed);
  const unique = (values: string[]) => new Set(values).size === values.length;
  let zone = true;
  try { new Intl.DateTimeFormat('en', {timeZone: c.due?.timeZone ?? 'UTC'}); } catch { zone = false; }
  return Array.isArray(users) && users.every(u => /^[a-f0-9]{24}$/.test(u.trelloMemberId) && /^[A-Za-z0-9:_-]+$/.test(u.jiraAccountId) && typeof u.displayName === 'string' && typeof u.confirmed === 'boolean')
    && unique(confirmed.map(u => u.trelloMemberId)) && unique(confirmed.map(u => u.jiraAccountId))
    && (c.labels === undefined || (c.labels.createMissingBoardLabels === undefined || typeof c.labels.createMissingBoardLabels === 'boolean')
      && (c.labels.map ?? []).every(m => typeof m.trello === 'string' && !!m.trello && typeof m.jira === 'string' && !!m.jira && !/\s/.test(m.jira))
      && unique((c.labels.map ?? []).map(m => m.trello)) && unique((c.labels.map ?? []).map(m => m.jira)))
    && zone && /^([01]\d|2[0-3]):[0-5]\d$/.test(c.due?.time ?? '17:00');
}

/** What adopt-plan needs: the two containers and the credential files. A draft has empty write allowlists. */
export interface AdoptConfig {
  flow: string; draft?: true; titleSeparator: string;
  jira: { site: string; projectKey: string; projectId: string; credentialsFile: string };
  trello: { boardShortLink: string; boardId?: string | null; credentialsFile: string };
  allowlist: { boardIds: string[]; projectIds: string[] };
  due?: { timeZone?: string; time?: string };
  footer?: FooterConfig;
  /** Live tests: only records whose title contains this text are planned. */
  pairTitleFilter?: string;
}

/** A draft configuration, or a complete one that loadConfig accepts. */
export function loadAdoptConfig(filename: string): AdoptConfig {
  const value = JSON.parse(readFileSync(filename, 'utf8')) as AdoptConfig | undefined;
  if (!value || typeof value !== 'object' || !('draft' in value)) return loadConfig(filename, true);
  normalizeSite(value);
  const path = safePath;
  if (value.draft !== true || typeof value.flow !== 'string' || !/^[a-z0-9-]+$/.test(value.flow)
    || !validJiraSite(value.jira?.site) || !validFooterConfig(value.footer) || !/^[A-Z][A-Z0-9_]*$/.test(value.jira.projectKey ?? '') || !/^\d+$/.test(value.jira.projectId ?? '')
    || !/^[A-Za-z0-9]{8}$/.test(value.trello?.boardShortLink ?? '') || !(value.trello.boardId == null || /^[a-f0-9]{24}$/.test(value.trello.boardId))
    || !path(value.jira.credentialsFile) || !path(value.trello.credentialsFile)
    || typeof value.titleSeparator !== 'string' || !value.titleSeparator.trim()
    || !Array.isArray(value.allowlist?.boardIds) || !Array.isArray(value.allowlist.projectIds)
    || value.allowlist.boardIds.length || value.allowlist.projectIds.length) throw new DraftConfigError('Invalid draft configuration: a draft names one board and one project and has empty write allowlists');
  const config = structuredClone(value);
  config.jira.credentialsFile = expandPath(config.jira.credentialsFile);
  config.trello.credentialsFile = expandPath(config.trello.credentialsFile);
  return config;
}
