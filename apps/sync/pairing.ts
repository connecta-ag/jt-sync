import type { CycleContext, FieldHandler } from './engine.ts';
import type { JiraIssue } from './clients/jira.ts';
import type { TrelloCard } from './clients/trello.ts';
import { appendAdf, appendMarkdown, canonicalUrl, footerOptions, markerCount, parseAdf, parseMarkdown, type FooterOptions, type Link, type ParsedLink } from './footer.ts';
import { GateRefusal } from './gate.ts';
import { ProviderError } from './http.ts';
import { hash, type CreateIntent, type Established, type Provider } from './store.ts';
import { cardTitle, validTitle } from './title.ts';
import { cardCreation, cardLink, issueLink, unreadableStatuses } from './pair-records.ts';
import { bodyAdf, bodyMarkdown, cardBody, issueBody } from './fields/description.ts';
import { listFor } from './fields/status.ts';
import { applyCopy, copyTouched, evidence, linkedReason, multipleFooters, planCopy, type CopyPlan } from './copies.ts';
import { intakeDefault, intakeWorstCase, intakeWrites } from './config.ts';
import { redactText } from './redact.ts';

// A body that cannot be read is created empty; the description field then shows the hold.
const convert = <T>(make: () => T, fallback: T): T => { try { return make(); } catch { return fallback; } };
const linked = linkedReason;
// Both title rules limit discovery of new origins only; a stored intent is always recovered.
export const filtered = (c: Pick<CycleContext, 'config'>, title: string) => !!c.config.pairTitleFilter && !title.includes(c.config.pairTitleFilter)
  || !!c.config.pairTitleExclude && title.includes(c.config.pairTitleExclude);

interface IntentPayload { title: string; origin: Link }
/** Provider clocks may run behind the local intent time; the origin marker is the proof. */
export const clockTolerance = 300_000;
export const keySweepInterval = 300_000;
const unresolved = (intent: CreateIntent) => ['submitted', 'unknown', 'held'].includes(intent.status);

/** A destination record created after an unresolved create may be its counterpart; it never becomes a new origin. */
export function awaitedIntent(intents: CreateIntent[], provider: 'jira' | 'trello', created: number): CreateIntent | undefined {
  return intents.find(intent => intent.destination === provider && intent.origin_provider !== provider && unresolved(intent) && created >= intent.created_at - clockTolerance);
}
/** Adoption needs a footer whose visible link and ownership marker both name the intent's origin. */
export function namesOrigin(link: ParsedLink, intent: CreateIntent, origin: Link, opts: FooterOptions = {}): boolean | undefined {
  if (!link.owned || link.provider !== intent.origin_provider || link.id !== intent.origin_id) return undefined;
  return link.url === canonicalUrl(origin.url, opts);
}
// Over the scope of the unique constraint: every flow of this state file.
const paired = (c: CycleContext, provider: 'jira' | 'trello', id: string) => !!c.store.pairOf(provider, id);

export function issueNumber(key: string, projectKey: string): number | undefined {
  if (!key.startsWith(projectKey + '-')) return;
  const suffix = key.slice(projectKey.length + 1);
  if (!/^[1-9]\d*$/.test(suffix)) return;
  const number = Number(suffix);
  return Number.isSafeInteger(number) ? number : undefined;
}

/**
 * Walk upward by direct reads; the frontier moves only over numbers each read accounted for: found, 403, another
 * project, or a 404 below a number known to exist (deleted or moved, settled without counting as a miss). 404s above
 * every known number are the open end: five in a row stop the walk and stay available for the next cycle.
 */
export async function probeIssueNumbers(highest: number, projectId: string, read: (number: number) => Promise<JiraIssue>, advance: (number: number) => void, known = 0): Promise<JiraIssue[]> {
  const found: JiraIssue[] = [];
  let misses = 0;
  for (let offset = 1; offset <= 10 && highest + offset <= Number.MAX_SAFE_INTEGER; offset++) {
    const number = highest + offset;
    try {
      const issue = await read(number);
      advance(number);
      misses = 0;
      if (issue.fields.project.id === projectId) found.push(issue);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      if (error.status === 403) {advance(number); misses = 0; continue;}
      if (error.status !== 404) throw error;
      if (number < known) {advance(number); continue;}
      if (++misses === 5) break;
    }
  }
  return found;
}

async function discoverIssues(c: CycleContext): Promise<void> {
  const {store, config} = c, jira = c.runtime.jira!, number = (issue: JiraIssue) => issueNumber(issue.key, config.jira.projectKey) ?? 0;
  if (store.cursor<number>(config.flow, 'jiraIssueNumber') === undefined) {
    // Bootstrap from the newest searchable project key, never by walking history.
    const newest = await jira.issues(undefined, {newestOnly: true});
    store.advanceJiraIssueNumber(config.flow, Math.max(0, ...newest.map(number)));
    const combined = new Map(c.issues.map(issue => [issue.id, issue]));
    for (const issue of newest) combined.set(issue.id, issue);
    c.issues = [...combined.values()];
    return;
  }
  const highest = store.cursor<number>(config.flow, 'jiraIssueNumber')!;
  // Slow path, independent of update time: a gap of missing keys plus late indexing must not strand an issue.
  // One search at most every five minutes.
  const now = Date.now(), due = !(Math.abs(now - Date.parse(store.cursor<string>(config.flow, 'jiraKeySweepAt') ?? '')) < keySweepInterval);
  const sweep = due ? await jira.newestIssues(issue => number(issue) > highest) : [];
  if (due) store.setCursor(config.flow, 'jiraKeySweepAt', new Date(now).toISOString());
  // A key seen in a search or the sweep exists: it settles 404s below it, but never moves the frontier itself.
  // Its issue is processed at once below; the walk reaching it later finds it paired or with an intent.
  const known = Math.max(store.cursor<number>(config.flow, 'jiraKnownIssueNumber') ?? 0, ...[...c.issues, ...sweep].map(number));
  store.setCursor(config.flow, 'jiraKnownIssueNumber', known);
  const direct = await probeIssueNumbers(highest, config.jira.projectId, n => jira.issue(`${config.jira.projectKey}-${n}`), n => {store.advanceJiraIssueNumber(config.flow, n);}, known);
  const combined = new Map(c.issues.map(issue => [issue.id, issue]));
  // Discovery feeds eligibility only. A newly paired record is read fresh by
  // the existing field path; do not carry a pre-create snapshot into its cache.
  for (const issue of [...sweep, ...direct]) combined.set(issue.id, issue);
  c.issues = [...combined.values()];
}

async function eligibleCard(c: CycleContext, card: TrelloCard): Promise<boolean> {
  if (card.idBoard !== c.config.trello.boardId) return false;
  const enabled = Date.parse(c.store.cursor<string>(c.config.flow, 'enabledAt')!);
  // ObjectId seconds cheaply exclude the historical board before reading actions.
  if (parseInt(card.id.slice(0, 8), 16) < Math.floor(enabled / 1000)) return false;
  if (c.store.cursor<boolean>(c.config.flow, `excluded:${card.id}`)) return false;
  if (card.closed) {
    c.store.setCursor(c.config.flow, `excluded:${card.id}`, true);
    c.store.hold('trello', card.id, '*', 'Card was archived before pairing'); return false;
  }
  const creation = await cardCreation(c, card);
  if (!creation || creation.boardId !== c.config.trello.boardId || !Number.isFinite(Date.parse(creation.date))) {
    c.store.hold('trello', card.id, '*', 'Card creation on the configured board could not be verified'); return false;
  }
  if (Date.parse(creation.date) < enabled) return false;
  c.store.clearHold('trello', card.id, '*');
  return true;
}

function eligibleIssue(c: CycleContext, issue: JiraIssue): boolean {
  if (issue.fields.project.id !== c.config.jira.projectId) return false;
  if (issue.fields.security !== null) {c.store.hold('jira', issue.id, '*', 'Jira security level present or unreadable'); return false;}
  return Date.parse(issue.fields.created) >= Date.parse(c.store.cursor<string>(c.config.flow, 'enabledAt')!);
}

// A marker that names the origin but links elsewhere is held, never adopted.
function proven(c: CycleContext, intent: CreateIntent, origin: Link, provider: 'jira' | 'trello', id: string, links: ParsedLink[]): boolean {
  const verdicts = links.map(link => namesOrigin(link, intent, origin, footerOptions(c.config))).filter(verdict => verdict !== undefined);
  if (verdicts.includes(false)) c.store.hold(provider, id, 'create', 'Footer link and ownership marker name different records');
  return verdicts.length > 0 && !verdicts.includes(false);
}

/** Diagnostics only: destination records that carry the origin marker. A clone carries it too, so this is never proof. */
async function markerMatches(c: CycleContext, intent: CreateIntent, origin: Link): Promise<(JiraIssue | TrelloCard)[]> {
  const since = Math.min(intent.created_at, submittedAt(c, intent)) - clockTolerance;
  if (intent.destination === 'jira') {
    const candidates = new Map((await c.runtime.jira!.issues(new Date(since).toISOString())).map(issue => [issue.id, issue]));
    for (const issue of c.issues) candidates.set(issue.id, issue);
    return [...candidates.values()].filter(issue => Date.parse(issue.fields.created) >= since && proven(c, intent, origin, 'jira', issue.id, parseAdf(issue.fields.description, footerOptions(c.config))));
  }
  return (await c.runtime.trello!.cards()).filter(card => card.idBoard === c.config.trello.boardId && proven(c, intent, origin, 'trello', card.id, parseMarkdown(card.desc, footerOptions(c.config))));
}

const destinationKey = (intent: string) => `intentDestination:${intent}`;
const recordLinks = (provider: Provider, record: JiraIssue | TrelloCard, opts: FooterOptions) => provider === 'jira' ? parseAdf((record as JiraIssue).fields.description, opts) : parseMarkdown((record as TrelloCard).desc, opts);
const rawDescription = (provider: Provider, record: JiraIssue | TrelloCard) => provider === 'jira' ? JSON.stringify((record as JiraIssue).fields.description ?? null) : (record as TrelloCard).desc;

/**
 * Recovery evidence for an intent whose create may have happened. A visible record carrying the origin marker is not
 * proof, because a clone carries the same marker. Accepted: the destination id stored from the create answer, or a
 * footer on the origin naming that very record whose own footer names the origin. A contradiction is held, never
 * overridden, and a record that is already part of a stored pair is never a match.
 */
export async function recoveryEvidence(c: CycleContext, intent: CreateIntent, origin: Link, source: JiraIssue | TrelloCard): Promise<{record?: JiraIssue | TrelloCard; hold?: string; established?: Established}> {
  const known = c.store.cursor<string>(c.config.flow, destinationKey(intent.id));
  const fo = footerOptions(c.config), links = recordLinks(intent.origin_provider, source, fo), count = markerCount(rawDescription(intent.origin_provider, source), fo);
  let footer: ParsedLink | undefined;
  if (links.length || count) {
    if (links.length !== 1 || !links[0].owned || links[0].provider !== intent.destination || count !== 1) return {hold: known ? 'Recovery held: the origin carries a footer that is not exactly the engine\'s own' : linked};
    footer = links[0];
  }
  if (known && footer && footer.id !== known) return {hold: 'Recovery held: the origin footer names another record than the one the engine created'};
  const id = known ?? footer?.id;
  if (!id) return {};
  if (c.store.pairOf(intent.destination, id)) return {hold: 'Recovery held: the record named as counterpart is already part of a stored pair'};
  let record: JiraIssue | TrelloCard;
  try { record = intent.destination === 'jira' ? await c.runtime.jira!.issue(id) : await c.runtime.trello!.card(id); }
  catch (error) {
    if (error instanceof ProviderError && unreadableStatuses.includes(error.status ?? 0)) return {hold: 'Recovery held: the record named as counterpart cannot be read'};
    throw error;
  }
  const outside = intent.destination === 'jira' ? (record as JiraIssue).fields.project.id !== c.config.jira.projectId || (record as JiraIssue).fields.security !== null : (record as TrelloCard).idBoard !== c.config.trello.boardId;
  if (outside) return {hold: 'Recovery held: the record named as counterpart is outside the configured board or project, or restricted'};
  if (multipleFooters(intent.destination, record, fo)) return {hold: 'Recovery held: the record named as counterpart carries more than one engine footer or marker'};
  const url = intent.destination === 'jira' ? canonicalUrl(c.runtime.jira!.url((record as JiraIssue).key), fo) : canonicalUrl((record as TrelloCard).url, fo);
  if (footer && footer.url !== url) return {hold: 'Recovery held: the origin footer link and marker name different records'};
  const back = recordLinks(intent.destination, record, fo), verdicts = back.map(link => namesOrigin(link, intent, origin, fo));
  if (verdicts.includes(false) || back.some(link => link.owned && link.id !== intent.origin_id)) return {hold: 'Recovery held: the counterpart footer names another record'};
  if (!known && !verdicts.includes(true)) return {hold: 'Recovery held: the origin footer names a record whose footer does not name the origin'};
  return {record, established: known ? 'created' : 'reciprocal'};
}

const submittedKey = (intent: string) => `intentSubmittedAt:${intent}`;
/** The account of the configured credentials, read once from the provider. */
async function engineAccount(c: CycleContext, provider: Provider): Promise<string | undefined> {
  const name = `engineAccount:${provider}`;
  let id = c.store.cursor<string>(c.config.flow, name);
  if (!id) {
    try { id = provider === 'jira' ? (await c.runtime.jira!.account()).accountId : (await c.runtime.trello!.account()).id; }
    catch (error) { if (!(error instanceof ProviderError)) throw error; return; }
    if (id) c.store.setCursor(c.config.flow, name, id);
  }
  return id || undefined;
}
/** The submission in the provider's clock, from its Date header at the create attempt; else the host time of the intent. */
function submittedAt(c: CycleContext, intent: CreateIntent): number {
  const stored = c.store.cursor<number | {host: number; provider: number}>(c.config.flow, submittedKey(intent.id));
  return typeof stored === 'object' && stored ? stored.provider : stored ?? intent.created_at;
}
/** Jira's clone link (Cloners on this site: outward "clones"). Without that link type a clone carries no link. */
const clonedIssue = (issue: JiraIssue) => (issue.fields.issuelinks ?? []).some(link => !!link.outwardIssue && (link.type?.name === 'Cloners' || link.type?.outward === 'clones'));
/**
 * Third recovery evidence, a guess, for a create whose answer was lost before the id arrived: among the records carrying
 * this intent's origin marker, exactly one was created by the engine's own account within the clock tolerance of the
 * submission, in provider time. Records the provider marks as copies (a copyCard action, an outward Jira clone link)
 * and records with more than one engine footer or marker are never candidates. A pair established this way gives no
 * authority to clean another record as its copy. Two candidates or none: held, evaluated again next cycle.
 */
export async function createdByEngine(c: CycleContext, intent: CreateIntent, named: (JiraIssue | TrelloCard)[]): Promise<{record?: JiraIssue | TrelloCard; reason: string}> {
  if (!named.length) return {reason: 'Create outcome unknown; looking for the existing counterpart, no resend'};
  const account = await engineAccount(c, intent.destination);
  if (!account) return {reason: `${named.length > 1 ? 'Multiple counterparts name this origin' : 'Create outcome unknown'}; the engine account could not be read, tried again next cycle; no resend`};
  const submitted = submittedAt(c, intent);
  const inWindow = (time: number) => Number.isFinite(time) && Math.abs(time - submitted) <= clockTolerance;
  const own: (JiraIssue | TrelloCard)[] = [];
  for (const record of named) {
    if (multipleFooters(intent.destination, record, footerOptions(c.config))) continue;
    if (intent.destination === 'jira') {
      const issue = record as JiraIssue;
      if (!clonedIssue(issue) && issue.fields.creator?.accountId === account && inWindow(Date.parse(issue.fields.created))) own.push(issue);
    } else {
      const creation = await cardCreation(c, record as TrelloCard, true);
      if (creation?.type === 'createCard' && creation.memberId === account && inWindow(Date.parse(creation.date))) own.push(record);
    }
  }
  if (own.length === 1) return {record: own[0], reason: ''};
  if (own.length > 1) return {reason: 'Multiple counterparts name this origin and were created by the engine account; held until one is linked (sync intent link) or the intent is abandoned'};
  return {reason: named.length > 1 ? 'Multiple counterparts name this origin; none proven as the engine\'s own; no resend'
    : 'Create outcome unknown; a record names this origin but was not created by the engine account in the time window; no resend'};
}

/** Intake per cycle: at most intakePerCycle records (new ones and pending creates) start, longest waiting first. */
export interface IntakeBudget {used: number; slots: number; waiting: {provider: Provider; id: string; title: string}[]}
export const intakeBudget = (config: CycleContext['config']): IntakeBudget => ({used: 0, slots: config.intakePerCycle ?? intakeDefault, waiting: []});
/** Slots one record takes: one, or more for an issue whose labels exceed the one label write of the worst case. */
export function intakeSlots(config: CycleContext['config'], provider: Provider, record: JiraIssue | TrelloCard): number {
  if (provider === 'trello') return 1;
  return Math.max(1, Math.ceil(intakeWrites(config, 'jira', Math.max(1, (record as JiraIssue).fields.labels?.length ?? 0)) / intakeWorstCase(config)));
}
/** The first record of a cycle always starts, so a record that needs more slots than a cycle has is never stranded. */
export const takeIntake = (budget: IntakeBudget, slots: number) => budget.used === 0 || budget.used + slots <= budget.slots ? (budget.used += slots, true) : false;

type Decision = {next: 'done'} | {next: 'create'; source: JiraIssue | TrelloCard; payload: IntentPayload} | {next: 'pair'; source: JiraIssue | TrelloCard; counterpart: JiraIssue | TrelloCard; payload: IntentPayload; established: Established};

/** Decides an intent without a provider write: done, adopt a recovered counterpart, or a create that needs an intake slot. */
async function decideIntent(c: CycleContext, intent: CreateIntent): Promise<Decision> {
  const done = {next: 'done'} as const;
  const payload = c.store.intentPayload<IntentPayload>(intent.id);
  if (!payload || intent.status === 'abandoned') return done; // FT0 harness intents have no pairing payload.
  if (intent.pair_id && c.store.pair(intent.pair_id)) return done;
  // An origin that is already part of a stored pair (for example an imported, still suspended one) never gets a new counterpart.
  if (c.store.pairOf(intent.origin_provider, intent.origin_id)) {
    if (intent.status === 'pending') c.store.setIntentStatus(intent.id, 'complete');
    else c.store.hold(intent.origin_provider, intent.origin_id, 'create', 'Origin is already part of a stored pair; the create intent is not processed');
    return done;
  }
  let source: JiraIssue | TrelloCard;
  if (intent.origin_provider === 'jira') {
    source = await c.runtime.jira!.issue(intent.origin_id);
    if (!eligibleIssue(c, source)) return done;
  } else {
    source = await c.runtime.trello!.card(intent.origin_id);
    // A create never sent for a card that has become a template is dropped; a submitted one is still recovered.
    if ((source as TrelloCard).isTemplate && intent.status === 'pending' && c.store.cursor(c.config.flow, submittedKey(intent.id)) === undefined) {
      c.store.setIntentStatus(intent.id, 'abandoned');
      c.store.setCursor(c.config.flow, `intentDropped:${intent.id}`, 'origin became a template card');
      c.store.clearHold('trello', intent.origin_id, 'create');
      return done;
    }
    if (!await eligibleCard(c, source)) return done;
  }
  const evidence = await recoveryEvidence(c, intent, payload.origin, source);
  if (evidence.hold) {c.store.hold(intent.origin_provider, intent.origin_id, 'create', evidence.hold); return done;}
  if (evidence.record) return {next: 'pair', source, counterpart: evidence.record, payload, established: evidence.established!};
  if (intent.status !== 'pending') {
    const named = (await markerMatches(c, intent, payload.origin)).filter(record => !c.store.pairOf(intent.destination, record.id));
    const own = await createdByEngine(c, intent, named);
    if (!own.record) {
      if (named.length > 1) c.store.setIntentStatus(intent.id, 'held');
      // Evaluated again every cycle; it clears by itself when the evidence appears.
      c.store.hold(intent.origin_provider, intent.origin_id, 'create', own.reason);
      return done;
    }
    return {next: 'pair', source, counterpart: own.record, payload, established: 'creator'};
  }
  payload.title = intent.origin_provider === 'jira' ? (source as JiraIssue).fields.summary : (source as TrelloCard).name;
  if (!validTitle(payload.title)) {c.store.hold(intent.origin_provider, intent.origin_id, 'title', 'Invalid source title'); return done;}
  // An unchanged, already logged dry run plan takes no intake slot.
  if (c.config.dryRun && c.store.cursor(c.config.flow, `planned:${intent.id}`) === hash(payload)) return done;
  return {next: 'create', source, payload};
}

/** Sends the create of a decided intent (its intake slot taken), then stores the pair. */
async function createFor(c: CycleContext, intent: CreateIntent, source: JiraIssue | TrelloCard, payload: IntentPayload): Promise<void> {
  if (c.store.pauseReason(c.config.flow)) return;
  c.store.setIntentPayload(intent.id, payload);
  const planHash = hash(payload);
  let counterpart: JiraIssue | TrelloCard;
  const destination = intent.destination === 'jira' ? c.runtime.jira! : c.runtime.trello!;
  try {
    // The time window of the creator evidence starts here, in host and in provider time.
    if (!c.config.dryRun) c.store.setCursor(c.config.flow, submittedKey(intent.id), {host: Date.now(), provider: destination.providerNow() ?? Date.now()});
    if (intent.destination === 'jira') {
      const body = convert(() => bodyAdf(cardBody((source as TrelloCard).desc, footerOptions(c.config)).blocks), null);
      const result = await c.runtime.jira!.create(payload.title, [], appendAdf(body, payload.origin, undefined, footerOptions(c.config)), {intent: intent.id});
      if (!result.sent) {if (result.reason === 'dry-run') c.store.setCursor(c.config.flow, `planned:${intent.id}`, planHash); return;}
      // The created id is durable recovery evidence before anything else can fail.
      c.store.setCursor(c.config.flow, destinationKey(intent.id), result.value.id);
      counterpart = await c.runtime.jira!.issue(result.value.id);
    } else {
      const issue = source as JiraIssue, body = convert(() => bodyMarkdown(issueBody(issue.fields.description, footerOptions(c.config)).blocks), '');
      // The card starts in the default list unless the issue status belongs to another list.
      const listId = listFor(c.config, issue.fields.status.id, c.config.trello.defaultListId) ?? c.config.trello.defaultListId;
      const result = await c.runtime.trello!.create(cardTitle(payload.title, issue.key, c.config.titleSeparator), listId, appendMarkdown(body, payload.origin, undefined, footerOptions(c.config)), {intent: intent.id});
      if (!result.sent) {if (result.reason === 'dry-run') c.store.setCursor(c.config.flow, `planned:${intent.id}`, planHash); return;}
      c.store.setCursor(c.config.flow, destinationKey(intent.id), result.value.id);
      counterpart = result.value;
    }
  } catch (error) {
    const current = c.store.intentFor(c.config.flow, intent.origin_provider, intent.origin_id)!;
    if (current.status === 'submitted') c.store.setIntentStatus(intent.id, 'unknown');
    if (!(error instanceof GateRefusal || error instanceof ProviderError)) throw error;
    c.store.hold(intent.origin_provider, intent.origin_id, 'create', 'Create blocked or outcome unknown; inspect the intent and write log');
    return;
  }
  storePair(c, intent, source, counterpart, payload, 'created');
}

function storePair(c: CycleContext, intent: CreateIntent, source: JiraIssue | TrelloCard, counterpart: JiraIssue | TrelloCard, payload: IntentPayload, established: Established): void {
  const issue = (intent.origin_provider === 'jira' ? source : counterpart) as JiraIssue;
  const card = (intent.origin_provider === 'trello' ? source : counterpart) as TrelloCard;
  // Recovery never adopts an inaccessible or security-restricted issue.
  if (issue.fields.project.id !== c.config.jira.projectId || issue.fields.security !== null || card.idBoard !== c.config.trello.boardId) return;
  c.store.completeIntent(intent, card.id, issue.id, issue.key, canonicalUrl(card.url), payload.title, established);
  c.store.clearHold(intent.origin_provider, intent.origin_id, 'create');
  c.store.clearHold(intent.destination, intent.destination === 'jira' ? issue.id : card.id, 'create');
}

const titleOf = (record: JiraIssue | TrelloCard) => 'key' in record && typeof record.key === 'string' ? (record as JiraIssue).fields.summary : (record as TrelloCard).name;
const attemptKey = (intent: string) => `intentAttemptAt:${intent}`;

type Entry = {since: number; intent: CreateIntent; source: JiraIssue | TrelloCard; payload: IntentPayload} | {since: number; provider: Provider; record: JiraIssue | TrelloCard};

export const pairingHandler: FieldHandler = {
  field: 'pairs',
  async run(c) {
    await discoverIssues(c);
    const budget = intakeBudget(c.config), queue: Entry[] = [];
    // Stored intents: recovery and adoption need no slot; a pending create waits in the intake queue.
    for (const intent of c.store.intents(c.config.flow)) {
      c.signal?.throwIfAborted();
      if (intent.destination === intent.origin_provider) continue;
      const decision = await decideIntent(c, intent);
      if (decision.next === 'pair') storePair(c, intent, decision.source, decision.counterpart, decision.payload, decision.established);
      // A create that was tried before waits behind records that waited longer (fairness for failing creates).
      if (decision.next === 'create') queue.push({since: c.store.cursor<number>(c.config.flow, attemptKey(intent.id)) ?? intent.created_at, intent, source: decision.source, payload: decision.payload});
    }
    // New records, cards and issues together. Template cards are never paired.
    const candidates: {provider: Provider; record: JiraIssue | TrelloCard; created: number}[] = [];
    for (const card of c.cards) {
      if (card.isTemplate || filtered(c, card.name) || paired(c, 'trello', card.id) || active(c, 'trello', card.id) || !await eligibleCard(c, card)) continue;
      candidates.push({provider: 'trello', record: card, created: Date.parse((await cardCreation(c, card))!.date)});
    }
    for (const issue of c.issues) {
      if (filtered(c, issue.fields.summary) || paired(c, 'jira', issue.id) || active(c, 'jira', issue.id) || !eligibleIssue(c, issue)) continue;
      candidates.push({provider: 'jira', record: issue, created: Date.parse(issue.fields.created)});
    }
    for (const {provider, record, created} of candidates) queue.push({since: created, provider, record});
    queue.sort((a, b) => a.since - b.since);
    for (const entry of queue) {
      c.signal?.throwIfAborted();
      if ('intent' in entry) {
        const {intent, source, payload} = entry;
        if (c.runtime.gate?.deferring || !takeIntake(budget, intakeSlots(c.config, intent.origin_provider, source))) {budget.waiting.push({provider: intent.origin_provider, id: intent.origin_id, title: payload.title}); continue;}
        c.store.setCursor(c.config.flow, attemptKey(intent.id), Date.now());
        await createFor(c, intent, source, payload);
        continue;
      }
      const {provider, record, since: created} = entry;
      const awaited = awaitedIntent(c.store.intents(c.config.flow), provider, created);
      if (awaited) {c.store.hold(provider, record.id, 'create', `Waiting: may be the counterpart of unresolved create intent ${awaited.id}`); continue;}
      // Any engine footer evidence: a proven copy is cleaned first, everything else is held untouched.
      let plan: CopyPlan | undefined;
      if (copyTouched(c, provider, record.id) || evidence(provider, record, footerOptions(c.config))) {
        plan = await planCopy(c, provider, record);
        if (!plan) continue;
      }
      if (!validTitle(plan?.title ?? titleOf(plan?.record ?? record))) {c.store.hold(provider, record.id, 'title', 'Title must be nonempty, one line, and at most 255 characters'); continue;}
      if (c.runtime.gate?.deferring || !takeIntake(budget, intakeSlots(c.config, provider, plan?.record ?? record))) {budget.waiting.push({provider, id: record.id, title: titleOf(record)}); continue;}
      let source = record;
      if (plan) {
        const cleaned = await applyCopy(c, plan);
        if (!cleaned) continue;
        source = cleaned;
      }
      const payload = {title: titleOf(source), origin: provider === 'trello' ? cardLink(source as TrelloCard) : issueLink(c, source as JiraIssue)} satisfies IntentPayload;
      // An intent a person abandoned (sync intent abandon) starts again as a new one for the same origin.
      const abandoned = c.store.intentFor(c.config.flow, provider, record.id);
      const intent = abandoned ? c.store.renewIntent(abandoned.id, payload) : c.store.prepareIntent(c.config.flow, provider, record.id, provider === 'trello' ? 'jira' : 'trello', payload);
      c.store.setCursor(c.config.flow, attemptKey(intent.id), Date.now());
      const decision = await decideIntent(c, intent);
      if (decision.next === 'pair') storePair(c, intent, decision.source, decision.counterpart, decision.payload, decision.established);
      if (decision.next === 'create') await createFor(c, intent, decision.source, decision.payload);
    }
    // Shown in status: records waiting for intake, and records held by the copy and recovery rules.
    const held: {provider: Provider; id: string; title: string; reason: string}[] = [];
    const reasonOf = (provider: Provider, id: string) => c.store.holdReason(provider, id, 'create') ?? c.store.holdReason(provider, id, 'title');
    for (const {provider, record} of candidates) { const reason = reasonOf(provider, record.id); if (reason) held.push({provider, id: record.id, title: titleOf(record), reason}); }
    for (const intent of c.store.intents(c.config.flow).filter(intent => ['submitted', 'unknown', 'held'].includes(intent.status))) {
      const reason = reasonOf(intent.origin_provider, intent.origin_id);
      if (reason && !held.some(row => row.id === intent.origin_id)) held.push({provider: intent.origin_provider, id: intent.origin_id, title: c.store.intentPayload<IntentPayload>(intent.id)?.title ?? '', reason: `intent ${intent.id}: ${reason}`});
    }
    const short = (title: string) => redactText(title.length > 60 ? title.slice(0, 57) + '...' : title);
    c.store.setCursor(c.config.flow, 'intakeView', {waiting: budget.waiting.map(row => ({...row, title: short(row.title)})), held: held.map(row => ({...row, title: short(row.title)}))});
  }
};
/** A record with an intent that is not abandoned is not a new record. */
const active = (c: CycleContext, provider: Provider, id: string) => { const intent = c.store.intentFor(c.config.flow, provider, id); return !!intent && intent.status !== 'abandoned'; };
