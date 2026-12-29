// Read-only flow discovery and state queries. Flows come only from the engine's configuration files; state files
// are opened with { readOnly: true } and never created. The Trello credential file is read only for its fingerprint
// (VS5, hashed in memory); no value and no host path (state file, credential file, configuration file) leaves this module.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { approvedFlowOf, ConfigError, DraftConfigError, intakeDefault, loadApprovedFlows, loadConfig, type ApprovedFlow, type ApprovedFlowRegistryEntry, type SyncConfig } from '../../sync/config.ts';
import { redactText } from '../../sync/redact.ts';
import type {
  ConfigView, FlowDetail, FlowSummary, Health, HeldField, IntakeRow, LastCycle, PairItem, PairState, PairsResponse,
  ProviderCounters, ProviderName, RecordHold, ServiceState, SuspendedPair, WriteItem, WritesResponse
} from './api-types.ts';
import { fingerprintFile, flowCredentialDir } from './fingerprint.ts';
import { DEFAULT_INSTANCE, DEFAULT_TIME_ZONE, loadInstanceConfig, type InstanceConfig } from './instance.ts';

export interface FlowSource {
  /** The engine's configuration directory: flows/<flow>/config.json, approved-flows.json and instance.json. */
  etcDir: string;
  /** Supervisor mode and development: state files are looked up by their base name in this directory. */
  stateDir?: string;
  /** False: no systemctl calls; every unit is reported as unknown (unless unitStates is given). */
  systemctl: boolean;
  /** Unit states from another backend (the built-in supervisor); replaces the systemctl queries when given. */
  unitStates?: UnitStateProvider;
  now?: () => number;
  /** Resolved instance configuration (instance.json merged with environment overrides). */
  instance?: InstanceConfig;
  /** Convenience override for the Jira Cloud site when instance is omitted. */
  jiraSite?: string;
}
/** Resolves the instance configuration for a FlowSource (uses options.instance, else <etcDir>/instance.json, else defaults). */
export function resolveInstance(source: FlowSource): InstanceConfig {
  if (source.instance) return source.instance;
  try { return loadInstanceConfig(source.etcDir, { env: {}, allowLocalHttp: true }).config; } catch { return DEFAULT_INSTANCE; }
}
/** The Jira site configured for this instance (explicit instance.json / env override only, never guessed from a flow). */
export function instanceSite(source: FlowSource): string | undefined {
  return source.instance?.jiraSite ?? source.jiraSite ?? resolveInstance(source).jiraSite ?? undefined;
}
export interface Discovered {
  flow: string; unit: string; config?: SyncConfig; stateFile?: string; error?: string;
  /** The approved entry of this flow name (host registry) and its label. */
  approved?: ApprovedFlow; label?: string;
}

/** Valid flow name: lower-case slug, never reserved host directories ("soak", "shared") or the wizard route ("new"). */
export const validFlowName = (name: string) => /^[a-z0-9][a-z0-9-]{0,31}$/.test(name) && name !== 'soak' && name !== 'shared' && name !== 'new';
const unitOf = (flow: string) => `jt-sync-engine@${flow}.service`;
/** Fixed texts only: file system errors would carry host paths. */
function configError(error: unknown): string {
  if (error instanceof ConfigError || error instanceof DraftConfigError) return redactText(error.message);
  if (error instanceof SyntaxError) return 'Configuration is not valid JSON';
  const code = (error as {code?: unknown})?.code;
  return typeof code === 'string' ? `Configuration unreadable (${code})` : 'Configuration refused';
}
/**
 * The built-in approved flows plus the host registry next to the flow configurations (VS4): in production
 * /etc/jt-sync-engine/approved-flows.json, the file the engine reads; in development and tests the fixture's own.
 */
export const approvedOf = (source: Pick<FlowSource, 'etcDir'>): readonly ApprovedFlow[] => loadApprovedFlows(join(source.etcDir, 'approved-flows.json'));
/** Approved through the web UI (a host registry entry carries approvedAt). */
export const isRegisteredDraft = (found: Discovered): found is Discovered & {approved: ApprovedFlowRegistryEntry} =>
  !!found.approved && 'approvedAt' in found.approved;

function loadOne(file: string, flow: string, source: FlowSource, approved: readonly ApprovedFlow[]): Discovered {
  const unit = unitOf(flow), entry = approved.find(item => item.flow === flow), label = entry?.label;
  try {
    const config = loadConfig(file, false, approved);
    if (config.flow !== flow) return {flow, unit, approved: entry, label, error: `The configuration names the flow ${config.flow}, expected ${flow}`};
    const stateFile = source.stateDir ? join(source.stateDir, basename(config.stateFile)) : config.stateFile;
    return {flow, unit, config, stateFile, approved: entry, label: approvedFlowOf(config, approved)?.label ?? label};
  } catch (error) { return {flow, unit, approved: entry, label, error: configError(error)}; }
}

/** Every flow directory under <etcDir>/flows/ with a valid name, in name order. Never globs state files. */
export function discoverFlows(source: FlowSource): Discovered[] {
  const found: Discovered[] = [];
  // A malformed registry refuses every configuration in the engine as well: shown on every flow, never skipped.
  let approved: readonly ApprovedFlow[], registryError: string | undefined;
  try { approved = approvedOf(source); } catch (error) { approved = []; registryError = configError(error); }
  const load = (file: string, flow: string): Discovered =>
    registryError ? {flow, unit: unitOf(flow), error: registryError} : loadOne(file, flow, source, approved);
  const dir = join(source.etcDir, 'flows');
  let entries: import('node:fs').Dirent[] = [];
  try { entries = readdirSync(dir, {withFileTypes: true}); } catch { /* no flows directory */ }
  for (const entry of entries.filter(entry => entry.isDirectory() && validFlowName(entry.name)).sort((a, b) => a.name < b.name ? -1 : 1)) {
    const file = join(dir, entry.name, 'config.json');
    found.push(existsSync(file) ? load(file, entry.name) : {flow: entry.name, unit: unitOf(entry.name), error: 'Configuration file missing'});
  }
  return found;
}

// ---- systemd (unprivileged queries) ------------------------------------------------------------
function systemctl(args: string[]): Promise<string[] | undefined> {
  return new Promise(done => {
    execFile('systemctl', args, {timeout: 3000, encoding: 'utf8'}, (error, stdout) => {
      // is-active and is-enabled exit non-zero when any unit is not active or enabled; the lines still answer.
      const lines = String(stdout ?? '').split('\n').filter(Boolean);
      done(lines.length === args.length - 1 ? lines : (error ? undefined : lines));
    });
  });
}
function serviceState(value: string | undefined): ServiceState {
  switch (value) {
    case 'active': case 'reloading': case 'activating': case 'refreshing': return 'active';
    case 'inactive': case 'deactivating': return 'inactive';
    case 'failed': return 'failed';
    default: return 'unknown';
  }
}
export type UnitStates = Map<string, {state: ServiceState; enabled: boolean | null}>;
export type UnitStateProvider = (units: string[]) => Promise<UnitStates>;
/** systemd mode: is-active and is-enabled of each unit; every unit unknown when systemctl is off. */
export async function systemdUnitStates(units: string[], enabled: boolean): Promise<UnitStates> {
  const result = new Map(units.map(unit => [unit, {state: 'unknown' as ServiceState, enabled: null as boolean | null}]));
  if (!enabled || !units.length) return result;
  const [active, enabledLines] = await Promise.all([systemctl(['is-active', ...units]), systemctl(['is-enabled', ...units])]);
  units.forEach((unit, index) => result.set(unit, {
    state: active?.length === units.length ? serviceState(active[index]) : 'unknown',
    enabled: enabledLines?.length === units.length ? ['enabled', 'enabled-runtime'].includes(enabledLines[index]!) : null
  }));
  return result;
}
/** The unit states of a source: its own provider (supervisor mode), else systemctl when enabled, else unknown. */
export function unitStates(source: Pick<FlowSource, 'systemctl' | 'unitStates'>, units: string[]): Promise<UnitStates> {
  return source.unitStates ? source.unitStates(units) : systemdUnitStates(units, source.systemctl);
}
/** The state of one unit, unknown when the provider does not report it. */
export async function unitState(source: Pick<FlowSource, 'systemctl' | 'unitStates'>, unit: string): Promise<{state: ServiceState; enabled: boolean | null}> {
  return (await unitStates(source, [unit])).get(unit) ?? {state: 'unknown', enabled: null};
}

// ---- SQLite (read only) ------------------------------------------------------------------------
function withDb<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, {readOnly: true});
  try { db.exec('PRAGMA busy_timeout = 2000'); return read(db); } finally { db.close(); }
}
const num = (value: unknown) => Number(value ?? 0);
const parse = <T>(value: unknown): T | undefined => { try { return typeof value === 'string' ? JSON.parse(value) as T : undefined; } catch { return undefined; } };
export const staleAfterMs = (pollIntervalMs: number) => Math.max(4 * pollIntervalMs, 240_000);
export const jiraBrowse = (site: string, key: string | null | undefined) => key && /^[A-Z][A-Z0-9_]*-\d+$/.test(key) ? `${site}/browse/${key}` : null;
/** Only Trello card links leave the server; anything else falls back to the card id link. */
export const trelloCard = (url: string | null | undefined, cardId: string | null | undefined) =>
  url && /^https:\/\/trello\.com\/c\/[A-Za-z0-9]+(\/[^\s"'<>]*)?$/.test(url) ? url : cardId && /^[A-Za-z0-9]{8,24}$/.test(cardId) ? `https://trello.com/c/${cardId}` : null;
const short = (value: string, max = 120) => redactText(value.length > max ? value.slice(0, max - 3) + '...' : value);
const emptyCounters = (): ProviderCounters => ({requestsSent: 0, rateLimited: 0, serverErrors: 0, timeouts: 0, readRetries: 0, failedConnections: 0});

/**
 * Unified health: a broken configuration, a failed unit or a failed last cycle is an error; an active unit whose
 * last cycle is older than max(4 * pollIntervalMs, 240 s) is stale. Without systemctl (development) the cycle data alone decides.
 */
export function deriveHealth(input: {serviceState: ServiceState; paused: boolean; lastCycle: LastCycle | null; pollIntervalMs: number; now: number}): Health {
  const {serviceState: state, paused, lastCycle, now} = input;
  if (state === 'failed') return 'error';
  if (state === 'inactive') return 'stopped';
  if (paused) return 'paused';
  if (lastCycle?.status === 'failed') return 'error';
  const reference = Date.parse(lastCycle?.finishedAt ?? lastCycle?.startedAt ?? '');
  return Number.isNaN(reference) || now - reference > staleAfterMs(input.pollIntervalMs) ? 'stale' : 'active';
}

interface StateRead {
  pause: {scope: string; reason: string | null}[]; enabledAt: string | null; lastCycle: LastCycle | null; cappedCycles: number; completedCycles: number;
  counts: FlowSummary['counts']; requests: FlowSummary['requestsTodayUtc']; intake: {waiting: unknown[]; held: unknown[]};
}
function readState(db: DatabaseSync, flow: string, day: string): StateRead {
  const c = db.prepare(`SELECT
      (SELECT count(*) FROM pairs WHERE flow=?1) AS pairs,
      (SELECT count(*) FROM suspended_pairs s JOIN pairs p ON p.id=s.pair_id WHERE p.flow=?1) AS suspendedPairs,
      (SELECT count(*) FROM baselines b JOIN pairs p ON p.id=b.pair_id WHERE p.flow=?1 AND b.held_reason IS NOT NULL) AS heldFields,
      (SELECT count(*) FROM held_fields) AS recordHolds,
      (SELECT count(*) FROM create_intents WHERE flow=?1 AND status NOT IN ('complete', 'abandoned')) AS openIntents,
      (SELECT count(*) FROM unmapped WHERE flow=?1 AND kind='person') AS unmappedPeople,
      (SELECT count(*) FROM unmapped WHERE flow=?1 AND kind='label') AS unmappedLabels`).get(flow)!;
  const cursors = new Map((db.prepare("SELECT name, value FROM cursors WHERE flow=? AND name IN ('lastCycle', 'completedCycles', 'enabledAt', 'intakeView', 'cappedCycles')").all(flow) as {name: string; value: string}[])
    .map(row => [row.name, parse<unknown>(row.value)]));
  const cycle = cursors.get('lastCycle') as {status?: LastCycle['status']; startedAt?: string; finishedAt?: string} | undefined;
  const intake = (cursors.get('intakeView') ?? {}) as {waiting?: unknown[]; held?: unknown[]};
  const waiting = Array.isArray(intake.waiting) ? intake.waiting : [], held = Array.isArray(intake.held) ? intake.held : [];
  const requests = {day, jira: emptyCounters(), trello: emptyCounters()};
  for (const row of db.prepare(`SELECT provider, requests_sent AS requestsSent, rate_limited AS rateLimited, server_errors AS serverErrors,
      timeouts, read_retries AS readRetries, failed_connections AS failedConnections FROM provider_counters WHERE day=?`).all(day) as Record<string, unknown>[]) {
    if (row.provider !== 'jira' && row.provider !== 'trello') continue;
    requests[row.provider] = {requestsSent: num(row.requestsSent), rateLimited: num(row.rateLimited), serverErrors: num(row.serverErrors), timeouts: num(row.timeouts), readRetries: num(row.readRetries), failedConnections: num(row.failedConnections)};
  }
  return {
    pause: (db.prepare("SELECT flow, reason FROM flow_state WHERE paused=1 AND flow IN ('*', ?) ORDER BY flow").all(flow) as {flow: string; reason: string | null}[])
      .map(row => ({scope: row.flow, reason: row.reason === null ? null : redactText(row.reason)})),
    enabledAt: typeof cursors.get('enabledAt') === 'string' ? cursors.get('enabledAt') as string : null,
    lastCycle: cycle?.startedAt ? {status: cycle.status ?? 'running', startedAt: cycle.startedAt, finishedAt: cycle.finishedAt ?? null, completedCycles: num(cursors.get('completedCycles'))} : null,
    cappedCycles: num(cursors.get('cappedCycles')), completedCycles: num(cursors.get('completedCycles')),
    counts: {pairs: num(c.pairs), suspendedPairs: num(c.suspendedPairs), heldFields: num(c.heldFields), recordHolds: num(c.recordHolds), openIntents: num(c.openIntents),
      intakeWaiting: waiting.length, intakeHeld: held.length, unmappedPeople: num(c.unmappedPeople), unmappedLabels: num(c.unmappedLabels)},
    requests, intake: {waiting, held}
  };
}

function summarize(found: Discovered, unit: {state: ServiceState; enabled: boolean | null}, now: number, state?: StateRead, stateError?: string, etcDir?: string): FlowSummary {
  const c = found.config;
  const projectKey = c?.jira.projectKey ?? found.approved?.projectKey ?? '', boardShortLink = c?.trello.boardShortLink ?? found.approved?.boardShortLink ?? '';
  const pollIntervalMs = c?.pollIntervalMs ?? 30_000;
  const exists = !!found.stateFile && existsSync(found.stateFile);
  const error = found.error ?? stateError ?? null;
  const health: Health = error || unit.state === 'failed' ? 'error' : !exists ? 'never_started'
    : deriveHealth({serviceState: unit.state, paused: !!state?.pause.length, lastCycle: state?.lastCycle ?? null, pollIntervalMs, now});
  // As the cancel and draft routes decide (onboarding.ts unusedDraft), from what this read already has.
  const draft = isRegisteredDraft(found) && !stateError && unit.state !== 'active' && unit.enabled !== true
    && (!exists || (!!state && !state.counts.pairs && !state.completedCycles && !state.enabledAt && !state.counts.openIntents));
  return {
    flow: found.flow, label: found.label ?? (projectKey || found.flow),
    projectKey, boardShortLink,
    jiraUrl: c ? projectKey ? `${c.jira.site}/browse/${projectKey}` : c.jira.site : '',
    trelloUrl: boardShortLink ? `https://trello.com/b/${boardShortLink}` : 'https://trello.com',
    dryRun: c?.dryRun ?? false, pollIntervalMs, serviceUnit: found.unit, serviceState: unit.state, enabled: unit.enabled,
    health, staleAfterMs: staleAfterMs(pollIntervalMs), draft, error,
    pause: state?.pause ?? [], enabledAt: state?.enabledAt ?? null, lastCycle: state?.lastCycle ?? null,
    counts: state?.counts ?? {pairs: 0, suspendedPairs: 0, heldFields: 0, recordHolds: 0, openIntents: 0, intakeWaiting: 0, intakeHeld: 0, unmappedPeople: 0, unmappedLabels: 0},
    requestsTodayUtc: state?.requests ?? {day: new Date(now).toISOString().slice(0, 10), jira: emptyCounters(), trello: emptyCounters()},
    trelloTokenFingerprint: etcDir === undefined ? null : fingerprintFile(flowCredentialDir(etcDir, found.flow), 'trello')
  };
}
const stateFailure = (error: unknown) => `State file unreadable: ${redactText(error instanceof Error ? error.message.replace(/\/[^\s'"]+/g, '[path]') : 'unknown error')}`;

function readFlow(found: Discovered, now: number): {state?: StateRead; error?: string} {
  if (!found.config || !found.stateFile || !existsSync(found.stateFile)) return {};
  try { return {state: withDb(found.stateFile, db => readState(db, found.flow, new Date(now).toISOString().slice(0, 10)))}; }
  catch (error) { return {error: stateFailure(error)}; }
}

export async function listFlows(source: FlowSource): Promise<FlowSummary[]> {
  const now = source.now?.() ?? Date.now();
  const found = discoverFlows(source);
  const units = await unitStates(source, found.map(item => item.unit));
  return found.map(item => { const read = readFlow(item, now); return summarize(item, units.get(item.unit) ?? {state: 'unknown', enabled: null}, now, read.state, read.error, source.etcDir); });
}

/** One flow by name, or undefined when discovery does not know it. */
export function findFlow(source: FlowSource, flow: string): Discovered | undefined {
  if (!validFlowName(flow)) return undefined;
  return discoverFlows(source).find(item => item.flow === flow);
}

export function configView(found: Discovered, defaultTimeZone = DEFAULT_TIME_ZONE): ConfigView | null {
  const c = found.config;
  if (!c) return null;
  const users = c.users ?? [];
  return {
    flow: c.flow, label: found.label ?? c.jira.projectKey,
    dryRun: c.dryRun, pollIntervalMs: c.pollIntervalMs, titleSeparator: c.titleSeparator, intakePerCycle: c.intakePerCycle ?? intakeDefault,
    jira: {site: c.jira.site, projectKey: c.jira.projectKey, projectId: c.jira.projectId, issueType: {id: c.jira.issueType.id, name: c.jira.issueType.name}},
    trello: {boardShortLink: c.trello.boardShortLink, boardId: c.trello.boardId, defaultListId: c.trello.defaultListId, listsResolvedAt: c.trello.listsResolvedAt,
      lists: c.trello.lists.map(list => ({id: list.id, name: list.name, closed: list.closed}))},
    status: {resolvedAt: c.status.resolvedAt, doneStatusId: c.status.doneStatusId, statusNames: {...c.status.statusNames},
      lists: c.status.lists.map(list => ({listId: list.listId, name: list.name, statusIds: [...list.statusIds], defaultStatusId: list.defaultStatusId}))},
    people: {enabled: users.some(user => user.confirmed), confirmed: users.filter(user => user.confirmed).length, unconfirmed: users.filter(user => !user.confirmed).length,
      entries: users.map(user => ({displayName: user.displayName, confirmed: user.confirmed}))},
    labels: {map: (c.labels?.map ?? []).map(m => ({trello: m.trello, jira: m.jira})), createMissingBoardLabels: c.labels?.createMissingBoardLabels ?? false},
    due: {timeZone: c.due?.timeZone ?? defaultTimeZone, time: c.due?.time ?? '17:00'},
    customFields: (c.customFields ?? []).map(m => ({trelloFieldId: m.trelloFieldId, jiraFieldId: m.jiraFieldId, trelloType: m.trelloType, direction: m.direction,
      jiraClearable: m.jiraClearable ?? true, optionCount: Object.keys(m.optionMap ?? {}).length, checkboxMap: !!m.valueMap})),
    footerFields: (c.footerFields ?? []).map(f => ({trelloFieldId: f.trelloFieldId, label: f.label ?? null})),
    owner: c.owner ? {trelloFieldId: c.owner.trelloFieldId, options: c.owner.options.length,
      people: c.owner.options.map(o => users.find(user => user.trelloMemberId === o.trelloMemberId)?.displayName ?? o.trelloMemberId)} : null,
    conflictRule: c.adoption?.rule ?? null,
    adoption: c.adoption ? {archived: c.adoption.archived ?? null, manualPairs: c.adoption.manualPairs?.length ?? 0} : null,
    pairTitleFilter: c.pairTitleFilter !== undefined, pairTitleExclude: c.pairTitleExclude !== undefined
  };
}

const intakeRows = (rows: unknown[]): IntakeRow[] => rows.slice(0, 500).flatMap(row => {
  const r = row as {provider?: unknown; id?: unknown; title?: unknown; reason?: unknown};
  if ((r.provider !== 'jira' && r.provider !== 'trello') || typeof r.id !== 'string') return [];
  return [{provider: r.provider, id: r.id, title: short(String(r.title ?? '')), ...(typeof r.reason === 'string' ? {reason: short(r.reason, 300)} : {}),
    trelloUrl: r.provider === 'trello' ? trelloCard(null, r.id) : null}];
});

export async function flowDetail(source: FlowSource, flow: string): Promise<FlowDetail | undefined> {
  const found = findFlow(source, flow);
  if (!found) return undefined;
  const now = source.now?.() ?? Date.now();
  const unit = await unitState(source, found.unit);
  let state: StateRead | undefined, stateError: string | undefined;
  let heldFields: HeldField[] = [], recordHolds: RecordHold[] = [], suspendedPairs: SuspendedPair[] = [];
  let adoptionWaiting = 0;
  let openIntents: FlowDetail['openIntents'] = [], unmappedPeople: FlowDetail['unmappedPeople'] = [], unmappedLabels: FlowDetail['unmappedLabels'] = [];
  if (found.config && found.stateFile && existsSync(found.stateFile)) {
    try {
      withDb(found.stateFile, db => {
        state = readState(db, found.flow, new Date(now).toISOString().slice(0, 10));
        adoptionWaiting = readAdoption(db, found.flow).waiting;
        heldFields = (db.prepare(`SELECT b.pair_id, b.field, b.held_reason, d.issue_key, d.card_url, p.card_id FROM baselines b JOIN pairs p ON p.id=b.pair_id
            LEFT JOIN pair_details d ON d.pair_id=b.pair_id WHERE p.flow=? AND b.held_reason IS NOT NULL ORDER BY b.pair_id, b.field LIMIT 500`).all(flow) as Record<string, string | number | null>[])
          .map((row): HeldField => ({...reactivation(db, num(row.pair_id)), pairId: num(row.pair_id), field: String(row.field), reason: short(String(row.held_reason), 300), issueKey: row.issue_key as string | null,
            jiraUrl: jiraBrowse(found.config!.jira.site, row.issue_key as string | null), trelloUrl: trelloCard(row.card_url as string | null, row.card_id as string)}));
        recordHolds = (db.prepare(`SELECT h.provider, h.record_id, h.field, h.reason, p.id AS pair_id, p.card_id, d.issue_key, d.card_url FROM held_fields h
            LEFT JOIN pairs p ON (h.provider='jira' AND p.issue_id=h.record_id) OR (h.provider='trello' AND p.card_id=h.record_id)
            LEFT JOIN pair_details d ON d.pair_id=p.id ORDER BY h.provider, h.record_id, h.field LIMIT 500`).all() as Record<string, string | number | null>[])
          .filter(row => row.provider === 'jira' || row.provider === 'trello')
          .map((row): RecordHold => ({...recordReactivation(db, row.pair_id === null ? null : num(row.pair_id), String(row.field)),
            provider: row.provider as ProviderName, recordId: String(row.record_id), field: String(row.field), reason: short(String(row.reason), 300),
            pairId: row.pair_id === null ? null : num(row.pair_id), issueKey: row.issue_key as string | null, jiraUrl: jiraBrowse(found.config!.jira.site, row.issue_key as string | null),
            trelloUrl: row.provider === 'trello' ? trelloCard(row.card_url as string | null, String(row.record_id)) : trelloCard(row.card_url as string | null, row.card_id as string | null)}));
        suspendedPairs = (db.prepare(`SELECT s.pair_id, s.reason, s.time, d.issue_key, d.card_url, p.card_id FROM suspended_pairs s JOIN pairs p ON p.id=s.pair_id
            LEFT JOIN pair_details d ON d.pair_id=s.pair_id WHERE p.flow=? ORDER BY s.time DESC, s.pair_id LIMIT 500`).all(flow) as Record<string, string | number | null>[])
          .map((row): SuspendedPair => ({...reactivation(db, num(row.pair_id)), pairId: num(row.pair_id), reason: short(suspensionReason(String(row.reason)), 300), time: num(row.time), issueKey: row.issue_key as string | null,
            jiraUrl: jiraBrowse(found.config!.jira.site, row.issue_key as string | null), trelloUrl: trelloCard(row.card_url as string | null, row.card_id as string)}));
        openIntents = (db.prepare(`SELECT id, origin_provider, origin_id, destination, status, created_at FROM create_intents
            WHERE flow=? AND status NOT IN ('complete', 'abandoned') ORDER BY created_at LIMIT 500`).all(flow) as Record<string, string | number>[])
          .map(row => ({id: String(row.id), originProvider: row.origin_provider as ProviderName, originId: String(row.origin_id), destination: row.destination as ProviderName, status: String(row.status), createdAt: num(row.created_at)}));
        const unmapped = db.prepare('SELECT kind, provider, key, name FROM unmapped WHERE flow=? ORDER BY kind, provider, name').all(flow) as {kind: string; provider: string; key: string; name: string}[];
        unmappedPeople = unmapped.filter(row => row.kind === 'person').map(({provider, key, name}) => ({provider, key, name: short(name)}));
        unmappedLabels = unmapped.filter(row => row.kind === 'label').map(({provider, key, name}) => ({provider, key, name: short(name)}));
      });
    } catch (error) { stateError = stateFailure(error); }
  }
  return {
    summary: summarize(found, unit, now, state, stateError, source.etcDir), writeLimit: {perCycle: 40, cappedCyclesInARow: state?.cappedCycles ?? 0},
    // Set by the route (http.ts), which knows the adoption plan.
    adoptionWaiting, completeAdoption: false, heldFields, recordHolds, suspendedPairs, intake: {waiting: intakeRows(state?.intake.waiting ?? []), held: intakeRows(state?.intake.held ?? [])},
    openIntents, unmappedPeople, unmappedLabels, config: configView(found, resolveInstance(source).defaultTimeZone)
  };
}

export class BadRequest extends Error {}

/**
 * Adoption progress as complete-adoption reads it: pairs with adoption evidence, and pairs waiting for adoption
 * (cards in the adoption suspension or with an adoption hold), plus the pause rows that decide whether the action may run.
 */
export interface AdoptionState { adopted: number; waiting: number; globalPause: boolean; flowPause: string | null }
function readAdoption(db: DatabaseSync, flow: string): AdoptionState {
  const rows = <T>(sql: string, ...args: (string | number)[]): T[] => {
    try { return db.prepare(sql).all(...args) as T[]; } catch (error) { if (/no such table/.test(String(error))) return []; throw error; }
  };
  const adopted = num(rows<{n: number}>("SELECT count(*) AS n FROM pair_evidence e JOIN pairs p ON p.id=e.pair_id WHERE p.flow=? AND e.established='adopted'", flow)[0]?.n);
  const waiting = new Set([...rows<{id: string}>('SELECT p.card_id AS id FROM suspended_pairs s JOIN pairs p ON p.id=s.pair_id WHERE p.flow=? AND s.reason=?', flow, ADOPTION_SUSPENSION),
    ...rows<{id: string}>("SELECT record_id AS id FROM held_fields WHERE provider='trello' AND field='adoption'")].map(row => row.id)).size;
  const pause = rows<{flow: string; reason: string | null}>("SELECT flow, reason FROM flow_state WHERE paused=1 AND flow IN ('*', ?)", flow);
  const own = pause.find(row => row.flow === flow);
  return {adopted, waiting, globalPause: pause.some(row => row.flow === '*'), flowPause: own ? redactText(own.reason ?? 'paused') : null};
}
export function adoptionState(found: Discovered): AdoptionState | null {
  if (!found.config || !found.stateFile || !existsSync(found.stateFile)) return null;
  return withDb(found.stateFile, db => readAdoption(db, found.flow));
}
/** The engine's own write-cap pause (gate.ts), the one pause complete-adoption lifts. */
export const isFlowBreaker = (reason: string | null) => !!reason && reason.startsWith('Flow breaker: ');

/**
 * VS5 alerts: the open holds of one flow as stable keys with a short text (issue keys, record ids and field names
 * only: no titles or values leave for the webhook). Held fields of pairs, record holds and intake holds.
 */
/** "custom:<trello field id>:<jira field>" reads as the Jira field's name. */
const holdField = (field: string) => field.startsWith('custom:') ? `custom field ${field.split(':').pop()}` : field === '*' ? 'record' : field;
export function flowHolds(found: Discovered): {key: string; text: string}[] {
  if (!found.config || !found.stateFile || !existsSync(found.stateFile)) return [];
  return withDb(found.stateFile, db => {
    const holds: {key: string; text: string}[] = [];
    for (const row of db.prepare(`SELECT b.pair_id, b.field, d.issue_key FROM baselines b JOIN pairs p ON p.id=b.pair_id LEFT JOIN pair_details d ON d.pair_id=b.pair_id
        WHERE p.flow=? AND b.held_reason IS NOT NULL ORDER BY b.pair_id, b.field LIMIT 2000`).all(found.flow) as Record<string, string | number | null>[])
      holds.push({key: `pair:${num(row.pair_id)}:${row.field}`, text: `${row.issue_key ?? `pair ${num(row.pair_id)}`} ${row.field}`});
    // A held record of a pair is named by its issue key (what a person can look up); the key keeps the record id.
    for (const row of db.prepare(`SELECT h.provider, h.record_id, h.field, d.issue_key FROM held_fields h
        LEFT JOIN pairs p ON p.flow=?1 AND ((h.provider='jira' AND p.issue_id=h.record_id) OR (h.provider='trello' AND p.card_id=h.record_id))
        LEFT JOIN pair_details d ON d.pair_id=p.id ORDER BY h.provider, h.record_id, h.field LIMIT 2000`).all(found.flow) as Record<string, string | null>[])
      holds.push({key: `record:${row.provider}:${row.record_id}:${row.field}`, text: `${row.issue_key ?? `${row.provider} record ${row.record_id}`} ${holdField(row.field!)}`});
    const view = parse<{held?: unknown[]}>((db.prepare("SELECT value FROM cursors WHERE flow=? AND name='intakeView'").get(found.flow) as {value?: string} | undefined)?.value);
    for (const item of Array.isArray(view?.held) ? view.held.slice(0, 2000) : []) {
      const r = item as {provider?: unknown; id?: unknown};
      if ((r.provider === 'jira' || r.provider === 'trello') && typeof r.id === 'string') holds.push({key: `intake:${r.provider}:${r.id}`, text: `intake ${r.provider} ${r.id}`});
    }
    return holds.map(hold => ({key: hold.key, text: short(hold.text)}));
  });
}

// ---- Reactivation (VS2) -------------------------------------------------------------------------
/**
 * The suspension reasons of gate.ts (adoptionSuspension, archivedSuspension), copied: importing gate.ts would bundle
 * the provider HTTP client into the UI server. apps/ui/test/controls.test.ts checks that both stay equal.
 */
export const ADOPTION_SUSPENSION = 'Adoption in progress: footers not yet replaced';
export const ARCHIVED_SUSPENSION = 'Card archived at adoption: pair suspended, nothing written; reopen the card and run adopt-apply to sync it';
const adoptionNote = 'Adoption not complete: use Complete adoption on this page (adopt-apply on the host); reactivate does not release it';
const archivedNote = 'To sync it again, reopen the card and use Complete adoption on this page; reactivate does not release it';
/** A suspension reason as an operator reads it: the archived-at-adoption reason without the engine's host command. */
export const suspensionReason = (reason: string): string => reason === ARCHIVED_SUSPENSION
  ? 'Card archived when the board was taken over: nothing is synced for it' : reason;
/**
 * As reactivate.ts refuses: an adoption or archived-at-adoption suspension, or an adoption hold on the pair's card.
 * Only the adoption suspension and an adoption hold carry the "Adoption not complete" note; an archived pair its own.
 */
export function suspensionReactivation(reason: string | null, adoptionHold: boolean): {reactivable: boolean; reactivateNote: string | null} {
  if (reason === ADOPTION_SUSPENSION || adoptionHold) return {reactivable: false, reactivateNote: adoptionNote};
  if (reason === ARCHIVED_SUSPENSION) return {reactivable: false, reactivateNote: archivedNote};
  return {reactivable: true, reactivateNote: null};
}
function reactivation(db: DatabaseSync, pairId: number): {reactivable: boolean; reactivateNote: string | null} {
  const row = db.prepare(`SELECT s.reason, (SELECT count(*) FROM held_fields h WHERE h.provider='trello' AND h.record_id=p.card_id AND h.field='adoption') AS adoption
    FROM pairs p LEFT JOIN suspended_pairs s ON s.pair_id=p.id WHERE p.id=?`).get(pairId) as {reason: string | null; adoption: number} | undefined;
  if (!row) return {reactivable: false, reactivateNote: 'Unknown pair'};
  return suspensionReactivation(row.reason, num(row.adoption) > 0);
}
function recordReactivation(db: DatabaseSync, pairId: number | null, field: string): {reactivable: boolean; reactivateNote: string | null} {
  if (pairId === null) return {reactivable: false, reactivateNote: 'No pair: this record is held before pairing'};
  if (field === 'adoption') return {reactivable: false, reactivateNote: adoptionNote};
  // reactivate.ts clears the holds of the synced fields only; these two stay after a reactivation.
  if (field === 'comments') return {reactivable: false, reactivateNote: 'A comment hold is not released by reactivate; the engine clears it when comment sync of the pair succeeds again'};
  if (field === 'create') return {reactivable: false, reactivateNote: 'A create hold is not released by reactivate (it holds the record before or while its copy is created)'};
  return reactivation(db, pairId);
}
/** Whether a pair of the flow can be reactivated; undefined when the flow is unknown. Read only. */
export function pairReactivation(source: FlowSource, flow: string, pairId: number): {reactivable: boolean; reactivateNote: string | null} | undefined {
  const found = findFlow(source, flow);
  if (!found) return undefined;
  if (!found.config || !found.stateFile || !existsSync(found.stateFile)) return {reactivable: false, reactivateNote: 'The flow has no state'};
  return withDb(found.stateFile, db => {
    const pair = db.prepare('SELECT flow FROM pairs WHERE id=?').get(pairId) as {flow: string} | undefined;
    return pair?.flow === flow ? reactivation(db, pairId) : {reactivable: false, reactivateNote: 'Unknown pair'};
  });
}
const outcomes = ['applied', 'rejected', 'unknown', 'dry-run', 'deferred'];
const pairStates = ['all', 'active', 'suspended', 'held'] as const;

/** Newest first, joined with the pair's issue key; old_value is never selected. */
export function flowWrites(source: FlowSource, flow: string, query: URLSearchParams): WritesResponse | undefined {
  const found = findFlow(source, flow);
  if (!found) return undefined;
  const limitText = query.get('limit') ?? '100';
  if (!/^\d{1,4}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > 500) throw new BadRequest('limit must be an integer from 1 to 500');
  const field = query.get('field') || null, outcome = query.get('outcome') || null, search = (query.get('search') ?? '').trim().slice(0, 100) || null;
  if (field !== null && !/^[A-Za-z0-9_.:-]{1,64}$/.test(field)) throw new BadRequest('Invalid field');
  if (outcome !== null && !outcomes.includes(outcome)) throw new BadRequest(`outcome must be one of ${outcomes.join(', ')}`);
  const limit = Number(limitText);
  if (!found.config || !found.stateFile || !existsSync(found.stateFile)) return {writes: [], limit, fields: [], outcomes};
  const like = search === null ? null : `%${search.replace(/[\\%_]/g, char => '\\' + char)}%`;
  return withDb(found.stateFile, db => {
    const rows = db.prepare(`SELECT w.id, w.time, w.cycle, w.pair_id, w.provider, w.field, w.outcome, w.http_status, d.issue_key, d.card_url, p.card_id
      FROM write_log w LEFT JOIN pair_details d ON d.pair_id=w.pair_id LEFT JOIN pairs p ON p.id=w.pair_id
      WHERE w.flow=?1 AND (?2 IS NULL OR w.field=?2) AND (?3 IS NULL OR w.outcome=?3)
        AND (?4 IS NULL OR d.issue_key LIKE ?4 ESCAPE '\\' OR w.field LIKE ?4 ESCAPE '\\' OR w.cycle LIKE ?4 ESCAPE '\\' OR CAST(w.pair_id AS TEXT)=?5)
      ORDER BY w.id DESC LIMIT ?6`).all(flow, field, outcome, like, search, limit) as Record<string, string | number | null>[];
    return {
      limit, outcomes,
      fields: (db.prepare('SELECT DISTINCT field FROM write_log WHERE flow=? ORDER BY field').all(flow) as {field: string}[]).map(row => row.field),
      writes: rows.map((row): WriteItem => ({id: num(row.id), time: num(row.time), cycle: String(row.cycle), pairId: row.pair_id === null ? null : num(row.pair_id),
        provider: row.provider === 'jira' || row.provider === 'trello' ? row.provider : null, field: String(row.field), outcome: String(row.outcome),
        httpStatus: row.http_status === null ? null : num(row.http_status), issueKey: row.issue_key as string | null, jiraUrl: jiraBrowse(found.config!.jira.site, row.issue_key as string | null),
        trelloUrl: row.pair_id === null ? null : trelloCard(row.card_url as string | null, row.card_id as string | null)}))
    };
  });
}

/** Every pair of the flow with its derived state: suspended before held before active. */
export function flowPairs(source: FlowSource, flow: string, query: URLSearchParams): PairsResponse | undefined {
  const found = findFlow(source, flow);
  if (!found) return undefined;
  const state = query.get('state') || 'all', search = (query.get('search') ?? '').trim().toLowerCase().slice(0, 100);
  if (!(pairStates as readonly string[]).includes(state)) throw new BadRequest(`state must be one of ${pairStates.join(', ')}`);
  const counts: Record<PairState, number> = {active: 0, suspended: 0, held: 0};
  if (!found.config || !found.stateFile || !existsSync(found.stateFile)) return {pairs: [], total: 0, counts};
  const all = withDb(found.stateFile, db => (db.prepare(`SELECT p.id, p.issue_id, p.card_id, p.created_at, d.issue_key, d.card_url, coalesce(e.established, 'created') AS established,
      s.reason AS suspended_reason, h.fields AS held, t.value AS title
    FROM pairs p LEFT JOIN pair_details d ON d.pair_id=p.id LEFT JOIN pair_evidence e ON e.pair_id=p.id LEFT JOIN suspended_pairs s ON s.pair_id=p.id
    LEFT JOIN (SELECT pair_id, group_concat(field, char(31)) AS fields FROM baselines WHERE held_reason IS NOT NULL GROUP BY pair_id) h ON h.pair_id=p.id
    LEFT JOIN baselines t ON t.pair_id=p.id AND t.field='title'
    WHERE p.flow=? ORDER BY p.id DESC`).all(flow) as Record<string, string | number | null>[]));
  const pairs = all.map((row): PairItem => {
    const held = row.held ? String(row.held).split('\u001f').sort() : [], title = parse<unknown>(row.title);
    const pairState: PairState = row.suspended_reason !== null ? 'suspended' : held.length ? 'held' : 'active';
    counts[pairState]++;
    return {id: num(row.id), state: pairState, issueKey: row.issue_key as string | null, issueId: String(row.issue_id), cardId: String(row.card_id),
      title: typeof title === 'string' ? short(title) : null, createdAt: num(row.created_at), established: String(row.established),
      suspendedReason: row.suspended_reason === null ? null : short(suspensionReason(String(row.suspended_reason)), 300), heldFields: held,
      jiraUrl: jiraBrowse(found.config!.jira.site, row.issue_key as string | null), trelloUrl: trelloCard(row.card_url as string | null, String(row.card_id))};
  });
  const matches = pairs.filter(pair => (state === 'all' || pair.state === state) && (!search
    || [pair.issueKey, pair.title, pair.cardId, pair.issueId, String(pair.id)].some(value => value?.toLowerCase().includes(search))));
  return {pairs: matches.slice(0, 1000), total: matches.length, counts};
}
