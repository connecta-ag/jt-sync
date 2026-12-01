import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { SyncConfig } from './config.ts';
import type { JiraIssue } from './clients/jira.ts';
import type { TrelloCard } from './clients/trello.ts';
import { appendAdf, appendMarkdown, adfAttachments, canonicalUrl, footerOptions, markdownAttachments, parseAdf, parseMarkdown, type Link } from './footer.ts';
import { bodyAdf, cardBody, issueBody, sameBlocks } from './fields/description.ts';
import { cardDate } from './fields/due.ts';
import { labelMap } from './fields/labels.ts';
import { GateRefusal, PausedRefusal, type WriteResult } from './gate.ts';
import { ProviderError } from './http.ts';
import { createRuntime, requireClients } from './runtime.ts';
import { StateLockError, Store } from './store.ts';
import { cardTitle, humanTitle } from './title.ts';

// The soak is a person on a test board: ordinary edits through the allowlisted clients, then a wait for the other side.
export const editKinds = ['title', 'description', 'status', 'labels', 'due', 'comment'] as const;
export type EditKind = typeof editKinds[number];
export type Side = 'trello' | 'jira';
export type Outcome = 'ok' | 'late' | 'failed' | 'skipped';
export const limits = {okSeconds: 60, waitSeconds: 120, createWaitSeconds: 180, maxPairs: 12, creationIntervalMs: 3_600_000, pollMs: 5000};

export interface SoakPair { id: number; name: string; origin: Side; card_id: string | null; issue_id: string | null; issue_key: string | null; created_at: number; paired_at: number | null; archived_at: number | null }
export interface SoakStep { id?: number; time: number; kind: EditKind | 'create' | 'archive'; side: Side; pair_id: number | null; seconds: number | null; outcome: Outcome; reason: string | null }
export type Choice = {kind: 'create'; side: Side} | {kind: EditKind; side: Side; pairId: number};

export const active = (pairs: SoakPair[]) => pairs.filter(pair => pair.paired_at !== null && pair.archived_at === null);
const pick = <T>(rng: () => number, items: readonly T[]): T => items[Math.min(items.length - 1, Math.floor(rng() * items.length))];

/** Once an hour a creation (alternating sides) replaces the edit; otherwise one random pair, kind and side. */
/** An operator may fix the kind and side of one edit step; the pair stays random. */
export function chooseStep(rng: () => number, state: {pairs: SoakPair[]; lastCreationAt: number | null; lastCreatedSide: Side | null; now: number; forceCreate?: boolean; kind?: EditKind; side?: Side}): Choice | undefined {
  if (state.forceCreate || !state.kind && state.lastCreationAt !== null && state.now - state.lastCreationAt >= limits.creationIntervalMs) return {kind: 'create', side: state.lastCreatedSide === 'trello' ? 'jira' : 'trello'};
  const pairs = active(state.pairs);
  if (!pairs.length) return;
  const pairId = pick(rng, pairs).id, kind = state.kind ?? pick(rng, editKinds), side = rng() < 0.5 ? 'trello' : 'jira';
  return {pairId, kind, side: state.side ?? side};
}
export const classify = (seconds: number | null, limit = limits.okSeconds): Outcome => seconds === null ? 'failed' : seconds <= limit ? 'ok' : 'late';
export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
export interface Totals { steps: number; ok: number; late: number; failed: number; skipped: number; medianSeconds: number | null; maxSeconds: number | null }
function totals(steps: SoakStep[]): Totals {
  const seconds = steps.filter(step => (step.outcome === 'ok' || step.outcome === 'late') && step.seconds !== null).map(step => step.seconds!);
  const count = (outcome: Outcome) => steps.filter(step => step.outcome === outcome).length;
  return {steps: steps.length, ok: count('ok'), late: count('late'), failed: count('failed'), skipped: count('skipped'), medianSeconds: median(seconds), maxSeconds: seconds.length ? Math.max(...seconds) : null};
}
/** How many records of each origin are still to be created for a set of `count` pairs; a row without a known record does not count. */
export function missingOrigins(pairs: SoakPair[], count: number): {trello: number; jira: number} {
  const have = (side: Side) => pairs.filter(pair => pair.origin === side && (side === 'trello' ? pair.card_id : pair.issue_id)).length;
  return {trello: Math.max(0, Math.ceil(count / 2) - have('trello')), jira: Math.max(0, Math.floor(count / 2) - have('jira'))};
}
/** A wait's result as a step outcome: a pause during the wait skips the step, it is no failure. */
export function waited(seconds: number | null | 'paused', okLimit: number, missing: string): Pick<SoakStep, 'seconds' | 'outcome' | 'reason'> {
  if (seconds === 'paused') return {seconds: null, outcome: 'skipped', reason: 'engine paused during the wait'};
  return {seconds, outcome: classify(seconds, okLimit), reason: seconds === null ? missing : null};
}
/** Totals overall and per kind and side; only ok and late steps count toward median and maximum. */
export function summarize(steps: SoakStep[]): {all: Totals; edits: Totals; byKind: Record<string, Totals>} {
  const groups = new Map<string, SoakStep[]>();
  for (const step of steps) groups.set(`${step.kind} from ${step.side}`, [...groups.get(`${step.kind} from ${step.side}`) ?? [], step]);
  return {all: totals(steps), edits: totals(steps.filter(step => step.kind !== 'create' && step.kind !== 'archive')),
    byKind: Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, items]) => [key, totals(items)]))};
}

/**
 * The soak writes test records: it runs only with a soak section whose allowBoardId and allowProjectId name this very
 * flow's board and project (and its allowlist), never in a dry run. A production configuration has no soak section.
 */
export function assertSoakTarget(config: SyncConfig): asserts config is SyncConfig & {soak: NonNullable<SyncConfig['soak']>} {
  const soak = config.soak;
  if (!soak || config.dryRun || typeof soak.allowBoardId !== 'string' || typeof soak.allowProjectId !== 'string'
    || soak.allowBoardId !== config.trello.boardId || soak.allowProjectId !== config.jira.projectId
    || config.allowlist.boardIds.join() !== soak.allowBoardId || config.allowlist.projectIds.join() !== soak.allowProjectId) throw new GateRefusal('The soak runs only with a soak section whose allowBoardId and allowProjectId name this flow\'s board and project, without dry run');
}
const nonce = () => randomUUID().slice(0, 8);
const sent = <T>(result: WriteResult<T>): T => { if (!result.sent) throw new GateRefusal(`Soak write not sent: ${result.reason}`); return result.value; };
const ownedTo = (links: {owned: boolean; provider: string; id?: string}[], provider: Side) => links.find(link => link.owned && link.provider === provider)?.id;

export class Soak {
  readonly db: DatabaseSync;
  readonly store: Store;
  readonly engine: Store;
  readonly clients;
  private readonly runtime;
  constructor(readonly config: SyncConfig, options: {lock?: boolean; log?: (line: string) => void} = {}) {
    assertSoakTarget(config);
    this.store = new Store(config.soak.stateFile);
    if (options.lock !== false) this.store.acquireLock(); // One soak process at a time.
    this.db = new DatabaseSync(this.store.filename);
    this.db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS soak_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS soak_pairs (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, origin TEXT NOT NULL, card_id TEXT, issue_id TEXT, issue_key TEXT,
        created_at INTEGER NOT NULL, paired_at INTEGER, archived_at INTEGER);
      CREATE TABLE IF NOT EXISTS soak_steps (id INTEGER PRIMARY KEY, time INTEGER NOT NULL, kind TEXT NOT NULL, side TEXT NOT NULL, pair_id INTEGER,
        seconds REAL, outcome TEXT NOT NULL, reason TEXT);`);
    this.engine = new Store(config.stateFile);
    // The driver writes as a person would, through the same gate, with its own write log and no pairs.
    // Every soak write also honours the ENGINE's pause, checked again directly before dispatch.
    this.runtime = createRuntime({...config, stateFile: config.soak.stateFile}, this.store, {log: options.log, pauseReason: () => this.engine.pauseReason(config.flow)});
    this.clients = options.lock === false ? undefined : requireClients(this.runtime);
  }
  close(): void { this.runtime.flushCounters(); this.db.close(); this.store.close(); this.engine.close(); }

  meta<T>(name: string): T | undefined { const row = this.db.prepare('SELECT value FROM soak_meta WHERE name=?').get(name) as {value: string} | undefined; return row ? JSON.parse(row.value) as T : undefined; }
  setMeta(name: string, value: unknown): void { this.db.prepare('INSERT INTO soak_meta VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(name, JSON.stringify(value)); }
  pairs(): SoakPair[] { return this.db.prepare('SELECT * FROM soak_pairs ORDER BY id').all() as unknown as SoakPair[]; }
  steps(): SoakStep[] { return this.db.prepare('SELECT * FROM soak_steps ORDER BY id').all() as unknown as SoakStep[]; }
  private record(step: SoakStep): SoakStep {
    this.db.prepare('INSERT INTO soak_steps(time, kind, side, pair_id, seconds, outcome, reason) VALUES (?, ?, ?, ?, ?, ?, ?)').run(step.time, step.kind, step.side, step.pair_id, step.seconds === null ? null : Math.round(step.seconds * 10) / 10, step.outcome, step.reason);
    return step;
  }
  private get runId(): string { return this.meta<string>('runId')!; }

  /**
   * Completes the set: creates the records still missing for `count` pairs (half cards, half issues), waits for
   * every one to be paired and fails otherwise. A rerun after an interruption or failure finishes the same set.
   */
  async init(count: number, log: (line: string) => void): Promise<void> {
    if (!Number.isSafeInteger(count) || count < 2 || count > limits.maxPairs) throw new GateRefusal('soak init needs --pairs between 2 and 12');
    const paused = this.engine.pauseReason(this.config.flow);
    if (paused) throw new PausedRefusal(`Engine paused (${paused}); soak init sent nothing`);
    if (!this.meta('runId')) {
      this.setMeta('runId', this.config.soak?.runId ?? `${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 12)}-${nonce()}`);
      this.setMeta('startedAt', Date.now());
      this.setMeta('lastCreationAt', Date.now());
      this.setMeta('lastCreatedSide', 'jira');
    }
    // A create whose outcome was unknown may still be found by its exact title.
    for (const pair of this.pairs().filter(pair => pair.paired_at === null && !(pair.origin === 'trello' ? pair.card_id : pair.issue_id))) {
      try { await this.resolve(pair); } catch (error) { if (!(error instanceof ProviderError)) throw error; }
    }
    const missing = missingOrigins(this.pairs(), count), created: SoakPair[] = [];
    for (const side of [...Array<Side>(missing.trello).fill('trello'), ...Array<Side>(missing.jira).fill('jira')]) created.push(await this.create(side));
    const fresh = await Promise.all(created.map(pair => this.awaitPair(pair)));
    // Records from an earlier run of init that are not paired yet get a fresh wait.
    const known = () => this.pairs().filter(pair => pair.origin === 'trello' ? pair.card_id : pair.issue_id);
    await Promise.all(known().filter(pair => pair.paired_at === null && !created.some(item => item.id === pair.id))
      .map(pair => this.waitUntil(() => this.resolve(pair), limits.createWaitSeconds)));
    const paired = known().filter(pair => pair.paired_at !== null).length, total = known().length;
    log(`Soak ${this.runId}: ${created.length} created now${fresh.length ? ` (seconds ${fresh.map(step => step.seconds ?? step.outcome).join(', ')})` : ''}; ${paired} of ${total} records paired, set size ${count}`);
    if (paired < count || paired < total) throw new GateRefusal(`Soak set incomplete: ${paired} of ${Math.max(count, total)} pairs; run soak init again`);
  }

  /** The row is stored before the create; an unknown outcome is recovered by exact title, never resent. */
  private async create(side: Side): Promise<SoakPair> {
    const {jira, trello} = this.clients!;
    const name = `jt-sync-soak ${this.runId} ${this.pairs().length + 1} from ${side}`;
    const id = Number(this.db.prepare('INSERT INTO soak_pairs(name, origin, created_at) VALUES (?, ?, ?)').run(name, side, Date.now()).lastInsertRowid);
    try {
      if (side === 'trello') this.setRecord(id, 'card_id', sent(await trello.create(name, this.config.trello.defaultListId)).id);
      else this.setRecord(id, 'issue_id', sent(await jira.create(name, [])).id);
    } catch (error) {
      // A gate refusal (pause included) comes before any request: nothing exists, so the row goes too.
      if (error instanceof GateRefusal) this.db.prepare('DELETE FROM soak_pairs WHERE id=?').run(id);
      throw error;
    }
    return this.pairs().find(pair => pair.id === id)!;
  }
  private setRecord(id: number, column: 'card_id' | 'issue_id' | 'issue_key' | 'paired_at' | 'archived_at', value: string | number): void {
    this.db.prepare(`UPDATE soak_pairs SET ${column}=? WHERE id=?`).run(value, id);
  }

  /** Paired when both records carry the engine's owned footer naming each other. */
  private async resolve(pair: SoakPair): Promise<boolean> {
    const {jira, trello} = this.clients!;
    if (pair.paired_at !== null) return true;
    if (pair.origin === 'trello' && !pair.card_id) {
      const found = (await trello.cards()).filter(card => card.name === pair.name);
      if (found.length === 1) this.setRecord(pair.id, 'card_id', pair.card_id = found[0].id); else return false;
    }
    if (pair.origin === 'jira' && !pair.issue_id) {
      const found = (await jira.issues(new Date(pair.created_at - 300_000).toISOString())).filter(issue => issue.fields.summary === pair.name);
      if (found.length === 1) this.setRecord(pair.id, 'issue_id', pair.issue_id = found[0].id); else return false;
    }
    const card = pair.card_id ? await trello.card(pair.card_id) : undefined, issue = pair.issue_id ? await jira.issue(pair.issue_id) : undefined;
    const fo = footerOptions(this.config), issueId = card && ownedTo(parseMarkdown(card.desc, fo), 'jira'), cardId = issue && ownedTo(parseAdf(issue.fields.description, fo), 'trello');
    const other = pair.origin === 'trello' ? issueId && await jira.issue(issueId) : cardId && await trello.card(cardId);
    if (!other) return false;
    const [c, i] = pair.origin === 'trello' ? [card!, other as JiraIssue] : [other as TrelloCard, issue!];
    if (ownedTo(parseAdf(i.fields.description, fo), 'trello') !== c.id || ownedTo(parseMarkdown(c.desc, fo), 'jira') !== i.id) return false;
    this.setRecord(pair.id, 'card_id', c.id); this.setRecord(pair.id, 'issue_id', i.id); this.setRecord(pair.id, 'issue_key', i.key);
    this.setRecord(pair.id, 'paired_at', Date.now());
    return true;
  }
  private async awaitPair(pair: SoakPair): Promise<SoakStep> {
    const result = waited(await this.waitUntil(() => this.resolve(pair), limits.createWaitSeconds, pair.created_at), 90, 'counterpart not seen');
    return this.record({time: pair.created_at, kind: 'create', side: pair.origin, pair_id: pair.id, ...result});
  }
  /** Seconds from start until the check passes; transient read failures are retried until the limit; 'paused' when the engine pauses. */
  private async waitUntil(check: () => Promise<boolean>, limitSeconds: number, start = Date.now()): Promise<number | null | 'paused'> {
    while (Date.now() - start <= limitSeconds * 1000) {
      if (this.engine.pauseReason(this.config.flow)) return 'paused';
      try { if (await check()) return (Date.now() - start) / 1000; }
      catch (error) { if (!(error instanceof ProviderError)) throw error; }
      await delay(limits.pollMs);
    }
    return null;
  }

  async step(options: {forceCreate?: boolean; kind?: EditKind; side?: Side; rng?: () => number}, log: (line: string) => void): Promise<SoakStep[]> {
    const rng = options.rng ?? Math.random, done: SoakStep[] = [];
    if (!this.meta('runId')) throw new GateRefusal('Run soak init first');
    for (const pair of this.pairs().filter(pair => pair.paired_at === null && pair.archived_at === null)) {
      try { if (await this.resolve(pair)) log(`soak: pair ${pair.id} found late`); } catch (error) { if (!(error instanceof ProviderError)) throw error; }
    }
    const choice = chooseStep(rng, {pairs: this.pairs(), lastCreationAt: this.meta<number>('lastCreationAt') ?? null, lastCreatedSide: this.meta<Side>('lastCreatedSide') ?? null, now: Date.now(), forceCreate: options.forceCreate, kind: options.kind, side: options.side});
    if (!choice) { log('soak step skipped: no active pair'); return done; }
    if (this.engine.pauseReason(this.config.flow)) {
      done.push(this.record({time: Date.now(), kind: choice.kind, side: choice.side, pair_id: 'pairId' in choice ? choice.pairId : null, seconds: null, outcome: 'skipped', reason: 'engine paused; nothing sent'}));
    } else if (choice.kind === 'create') {
      let step: SoakStep;
      try { step = await this.awaitPair(await this.create(choice.side)); }
      catch (error) { step = this.record({time: Date.now(), kind: 'create', side: choice.side, pair_id: null, ...refused(error)}); }
      done.push(step);
      // A skipped creation is tried again at the next step.
      if (step.outcome !== 'skipped') { this.setMeta('lastCreationAt', Date.now()); this.setMeta('lastCreatedSide', choice.side); }
      const open = active(this.pairs());
      if (step.outcome !== 'skipped' && open.length > limits.maxPairs) done.push(await this.archiveOldest(open[0]));
    } else done.push(await this.edit(choice, rng));
    for (const step of done) log(`soak step: ${step.kind} from ${step.side}${step.pair_id === null ? '' : ` on pair ${step.pair_id}`}: ${step.outcome}${step.seconds === null ? '' : ` in ${step.seconds.toFixed(1)} s`}${step.reason ? ` (${step.reason})` : ''}`);
    return done;
  }

  /** Archiving the oldest card; the engine must then set its issue to Done. */
  private async archiveOldest(pair: SoakPair): Promise<SoakStep> {
    const {jira, trello} = this.clients!;
    const time = Date.now();
    try {
      sent(await trello.archive(pair.card_id!, {oldValue: false}));
      this.setRecord(pair.id, 'archived_at', Date.now());
      const start = Date.now();
      const result = waited(await this.waitUntil(async () => (await jira.issue(pair.issue_id!)).fields.status.id === this.config.status.doneStatusId, limits.waitSeconds, start), limits.okSeconds, 'issue not Done');
      return this.record({time, kind: 'archive', side: 'trello', pair_id: pair.id, ...result});
    } catch (error) { return this.record({time, kind: 'archive', side: 'trello', pair_id: pair.id, ...refused(error)}); }
  }

  private async edit(choice: Extract<Choice, {pairId: number}>, rng: () => number): Promise<SoakStep> {
    const pair = this.pairs().find(item => item.id === choice.pairId)!, time = Date.now();
    const fail = (reason: string) => this.record({time, kind: choice.kind, side: choice.side, pair_id: pair.id, seconds: null, outcome: 'failed', reason});
    try {
      const {jira, trello} = this.clients!;
      const [card, issue] = await Promise.all([trello.card(pair.card_id!), jira.issue(pair.issue_id!)]);
      if (card.closed) { this.setRecord(pair.id, 'archived_at', Date.now()); return fail('card archived outside the soak'); }
      const plan = await this.plan(choice.kind, choice.side, card, issue, rng);
      if (typeof plan === 'string') return fail(plan);
      await plan.apply();
      const start = Date.now();
      const result = waited(await this.waitUntil(plan.check, limits.waitSeconds, start), limits.okSeconds, 'other side did not follow within 120 seconds');
      return this.record({time, kind: choice.kind, side: choice.side, pair_id: pair.id, ...result});
    } catch (error) { return this.record({time, kind: choice.kind, side: choice.side, pair_id: pair.id, ...refused(error)}); }
  }

  /** The edit on one side and the check on the other; a string is the reason no edit was possible. */
  private async plan(kind: EditKind, side: Side, card: TrelloCard, issue: JiraIssue, rng: () => number): Promise<{apply: () => Promise<unknown>; check: () => Promise<boolean>} | string> {
    const {jira, trello} = this.clients!, config = this.config, word = nonce(), fo = footerOptions(config);
    const cardNow = () => trello.card(card.id), issueNow = () => jira.issue(issue.id);
    const toIssue: Link = {provider: 'jira', id: issue.id, url: jira.url(issue.key)}, toCard: Link = {provider: 'trello', id: card.id, url: canonicalUrl(card.url, fo)};
    const fromCard = side === 'trello';
    switch (kind) {
      case 'title': {
        const human = `jt-sync-soak ${this.runId} ${this.pairs().find(pair => pair.card_id === card.id)?.id} ${word}`;
        return fromCard
          ? {apply: () => trello.setName(card.id, cardTitle(human, issue.key, config.titleSeparator), {oldValue: card.name}).then(sent), check: async () => (await issueNow()).fields.summary === human}
          : {apply: () => jira.setSummary(issue.id, human, {oldValue: issue.fields.summary}).then(sent), check: async () => humanTitle((await cardNow()).name, issue.key, config.titleSeparator) === human};
      }
      case 'description': {
        const text = `Soak edit ${word}\n\n- first point\n- see [the guide](https://example.com/soak/${word})`, blocks = cardBody(text, fo).blocks;
        return fromCard
          ? {apply: () => trello.setDescription(card.id, appendMarkdown(text, toIssue, markdownAttachments(card.desc, fo), fo), {oldValue: card.desc}).then(sent), check: async () => sameBlocks(issueBody((await issueNow()).fields.description, fo).blocks, blocks)}
          : {apply: () => jira.setDescription(issue.id, appendAdf(bodyAdf(blocks), toCard, adfAttachments(issue.fields.description, fo), fo), {oldValue: issue.fields.description}).then(sent), check: async () => sameBlocks(cardBody((await cardNow()).desc, fo).blocks, blocks)};
      }
      case 'status': {
        // Neither the Done list (archive semantics) nor the default list, which shares the Backlog status.
        const lists = config.status.lists.filter(list => !list.statusIds.includes(config.status.doneStatusId) && list.listId !== config.trello.defaultListId);
        if (fromCard) {
          const target = lists.filter(list => list.listId !== card.idList && !list.statusIds.includes(issue.fields.status.id));
          if (!target.length) return 'no other list';
          const list = pick(rng, target);
          return {apply: () => trello.move(card.id, list.listId, {oldValue: card.idList}).then(sent), check: async () => list.statusIds.includes((await issueNow()).fields.status.id)};
        }
        const transitions = await jira.transitions(issue.id);
        const target = lists.filter(list => !list.statusIds.includes(issue.fields.status.id) && transitions.some(item => item.to.id === list.defaultStatusId));
        if (!target.length) return 'no transition to another mapped status';
        const list = pick(rng, target), transition = transitions.find(item => item.to.id === list.defaultStatusId)!;
        return {apply: () => jira.transition(issue.id, transition.id, {oldValue: issue.fields.status.id}).then(sent), check: async () => (await cardNow()).idList === list.listId};
      }
      case 'labels': {
        // Only board labels with exactly one Jira name; the test label has no board label and is never chosen.
        const map = labelMap(config, await trello.labels()), names = [...map.boardOf.keys()].filter(name => name !== 'jt-sync-test').sort();
        const present = fromCard ? (card.labels ?? []).map(label => map.jiraOf.get(label.id)).filter((name): name is string => !!name && names.includes(name)) : (issue.fields.labels ?? []).filter(name => names.includes(name));
        const remove = present.length > 0 && (present.length >= 3 || rng() < 0.5), name = remove ? pick(rng, present) : pick(rng, names.filter(item => !present.includes(item)));
        if (!name) return 'no mapped label';
        const onCard = async () => ((await cardNow()).labels ?? []).some(label => label.id === map.boardOf.get(name)), onIssue = async () => ((await issueNow()).fields.labels ?? []).includes(name);
        if (fromCard) return {apply: () => (remove ? trello.removeLabel(card.id, map.boardOf.get(name)!) : trello.addLabel(card.id, map.boardOf.get(name)!)).then(sent), check: async () => await onIssue() !== remove};
        return {apply: () => jira.updateLabels(issue.id, remove ? [] : [name], remove ? [name] : []).then(sent), check: async () => await onCard() !== remove};
      }
      case 'due': {
        const current = fromCard ? cardDate(config, card) : issue.fields.duedate ?? null;
        let date: string | null = null;
        if (!current || rng() < 0.7) do date = new Date(Date.now() + (3 + Math.floor(rng() * 60)) * 86_400_000).toISOString().slice(0, 10); while (date === current);
        return fromCard
          ? {apply: () => trello.setDue(card.id, date && `${date}T09:30:00.000Z`, {oldValue: card.due ?? null}).then(sent), check: async () => ((await issueNow()).fields.duedate ?? null) === date}
          : {apply: () => jira.setDueDate(issue.id, date, {oldValue: issue.fields.duedate ?? null}).then(sent), check: async () => cardDate(config, await cardNow()) === date};
      }
      case 'comment': {
        const text = `Soak comment ${word}`, since = new Date(Date.now() - 60_000).toISOString();
        return fromCard
          ? {apply: () => trello.addComment(card.id, text).then(sent), check: async () => (await jira.comments(issue.id)).some(comment => JSON.stringify(comment.body).includes(word))}
          : {apply: () => jira.addComment(issue.id, bodyAdf(cardBody(text).blocks)).then(sent), check: async () => (await trello.comments(card.id, since)).some(comment => comment.data.text.includes(word))};
      }
    }
  }

  /**
   * Ends the run: archives every soak card and closes every soak issue with the label jt-sync-test. Nothing else is touched.
   * With a running engine the archive reaches Done through the engine first; only issues still open after 120 seconds are closed here.
   */
  async finish(log: (line: string) => void): Promise<boolean> {
    const {jira, trello} = this.clients!;
    let clean = true;
    const paused = this.engine.pauseReason(this.config.flow);
    if (paused) throw new PausedRefusal(`Engine paused (${paused}); soak finish sent nothing`);
    // A pause set while finishing stops it at once: the gate refuses the next write before it is sent.
    const problem = (pair: SoakPair, error: unknown) => {
      if (error instanceof PausedRefusal) throw error;
      clean = false; log(`soak finish: pair ${pair.id} NOT CLEAN (${safeReason(error)})`);
    };
    for (const pair of this.pairs()) {
      try {
        await this.resolve(pair);
        const row = this.pairs().find(item => item.id === pair.id)!;
        if (row.card_id && !(await trello.card(row.card_id)).closed) sent(await trello.archive(row.card_id, {oldValue: false}));
        if (row.card_id && row.archived_at === null) this.setRecord(row.id, 'archived_at', Date.now());
      } catch (error) { problem(pair, error); }
    }
    // The engine holds its state lock while it runs; a free lock means no engine will set Done.
    let running = false;
    try { this.engine.acquireLock(); this.engine.releaseLock(); } catch (error) { if (!(error instanceof StateLockError)) throw error; running = true; }
    if (running) {
      log('soak finish: engine running; waiting up to 120 seconds for it to set the issues to Done');
      const issues = this.pairs().filter(pair => pair.issue_id && pair.card_id).map(pair => pair.issue_id!);
      await this.waitUntil(async () => (await Promise.all(issues.map(id => jira.issue(id)))).every(issue => issue.fields.status.statusCategory.key === 'done'), limits.waitSeconds);
    }
    for (const row of this.pairs().filter(pair => pair.issue_id)) {
      try {
        const issue = await jira.issue(row.issue_id!);
        if (!issue.fields.labels?.includes('jt-sync-test')) sent(await jira.updateLabels(issue.id, ['jt-sync-test'], []));
        if (issue.fields.status.statusCategory.key !== 'done') {
          const transition = (await jira.transitions(issue.id)).find(item => item.to.statusCategory.key === 'done');
          if (!transition) throw new GateRefusal('No transition to a done status');
          sent(await jira.transition(issue.id, transition.id, {oldValue: issue.fields.status.id}));
        }
        log(`soak finish: pair ${row.id}: card ${row.card_id ? 'archived' : 'none'}, issue ${row.issue_key ?? row.issue_id} closed with label jt-sync-test`);
      } catch (error) { problem(row, error); }
    }
    return clean;
  }

  report(): SoakReport {
    const steps = this.steps(), startedAt = this.meta<number>('startedAt') ?? 0;
    const pause = this.engine.pauseReason(this.config.flow) ?? null;
    return {runId: this.meta<string>('runId') ?? null, startedAt: startedAt ? new Date(startedAt).toISOString() : null,
      pairs: {active: active(this.pairs()).length, total: this.pairs().length, unpaired: this.pairs().filter(pair => pair.paired_at === null).map(pair => pair.id)},
      summary: summarize(steps),
      problems: steps.filter(step => step.outcome !== 'ok').map(step => ({...step, time: new Date(step.time).toISOString()})),
      creations: steps.filter(step => step.kind === 'create').map(step => ({time: new Date(step.time).toISOString(), side: step.side, seconds: step.seconds, outcome: step.outcome})),
      engine: {writes: this.engine.writeSummary(startedAt), heldFields: this.engine.heldFields(), pause, pauseState: this.engine.pauseState(), requestCounters: this.engine.requestCounters(), lastCycle: this.engine.cursor(this.config.flow, 'lastCycle') ?? null},
      healthy: !steps.some(step => step.outcome === 'failed') && !pause};
  }
}
export interface SoakReport {
  runId: string | null; startedAt: string | null; pairs: {active: number; total: number; unpaired: number[]};
  summary: ReturnType<typeof summarize>; problems: (Omit<SoakStep, 'time'> & {time: string})[];
  creations: {time: string; side: Side; seconds: number | null; outcome: Outcome}[];
  engine: {writes: ReturnType<Store['writeSummary']>; heldFields: unknown[]; pause: string | null; pauseState: unknown[]; requestCounters: ReturnType<Store['requestCounters']>; lastCycle: unknown};
  healthy: boolean;
}
/** A paused engine skips the step (nothing was sent); any other refusal or provider error fails it. */
const refused = (error: unknown): Pick<SoakStep, 'seconds' | 'outcome' | 'reason'> => ({seconds: null, outcome: error instanceof PausedRefusal ? 'skipped' : 'failed', reason: safeReason(error)});
const safeReason = (error: unknown) => error instanceof GateRefusal || error instanceof ProviderError ? error.message.replace(/https?:\/\/\S+/g, '[url]') : 'unexpected error';
const fmt = (t: Totals) => `${t.steps} steps, ${t.ok} ok, ${t.late} late, ${t.failed} failed, ${t.skipped} skipped, median ${t.medianSeconds ?? '-'} s, max ${t.maxSeconds ?? '-'} s`;
export function formatReport(r: SoakReport): string {
  const lines = [`Soak ${r.runId ?? '(not initialized)'} since ${r.startedAt ?? '-'}; pairs active ${r.pairs.active} of ${r.pairs.total}${r.pairs.unpaired.length ? `, unpaired ${r.pairs.unpaired.join(', ')}` : ''}`,
    `All: ${fmt(r.summary.all)}`, `Edits: ${fmt(r.summary.edits)}`, ...Object.entries(r.summary.byKind).map(([key, t]) => `  ${key}: ${fmt(t)}`),
    `Failures and late results: ${r.problems.length ? '' : 'none'}`, ...r.problems.map(p => `  ${p.time} ${p.kind} from ${p.side} pair ${p.pair_id ?? '-'}: ${p.outcome}${p.seconds === null ? '' : ` ${p.seconds} s`}${p.reason ? ` (${p.reason})` : ''}`),
    `Counterpart creations: ${r.creations.map(c => `${c.side} ${c.seconds ?? 'failed'}${c.seconds === null ? '' : ' s'}`).join(', ') || 'none'}`,
    `Engine writes since start: ${r.engine.writes.map(w => `${w.field}${w.provider ? `@${w.provider}` : ''} ${w.outcome} ${w.count}`).join(', ') || 'none'}`,
    `Held fields: ${r.engine.heldFields.length}`, ...(r.engine.heldFields as {field: string; reason: string; pair_id?: number; record_id?: string}[]).map(h => `  ${h.pair_id !== undefined ? `pair ${h.pair_id}` : `record ${h.record_id}`} ${h.field}: ${h.reason}`),
    `Pause: ${r.engine.pause ?? 'none'}`,
    `Requests per provider and day: ${r.engine.requestCounters.map(c => `${c.day} ${c.provider} ${c.requestsSent} (429: ${c.rateLimited}, 5xx: ${c.serverErrors}, timeouts: ${c.timeouts}, retries: ${c.readRetries})`).join('; ') || 'none'}`,
    `Result: ${r.healthy ? 'healthy' : 'NOT HEALTHY (a failed step or a paused flow)'}`];
  return lines.join('\n');
}
