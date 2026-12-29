import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { SyncConfig } from './config.ts';
import type { JiraIssue } from './clients/jira.ts';
import type { TrelloCard } from './clients/trello.ts';
import { requireClients, type Runtime } from './runtime.ts';
import { settleAll } from './http.ts';
import { Store, type Pair, type WriteRow } from './store.ts';
import { pairingHandler } from './pairing.ts';
import { titleHandler } from './fields/title.ts';
import { descriptionHandler } from './fields/description.ts';
import { archiveHandler, statusHandler } from './fields/status.ts';
import { peopleHandler } from './fields/people.ts';
import { labelsHandler } from './fields/labels.ts';
import { customFieldsHandler } from './fields/custom-fields.ts';
import { attachmentsHandler } from './attachments.ts';
import { commentsHandler } from './comments.ts';
import { dueHandler } from './fields/due.ts';

export interface CycleContext {
  config: SyncConfig; store: Store; runtime: Runtime; pairs: Pair[];
  cards: TrelloCard[]; issues: JiraIssue[]; signal?: AbortSignal;
  cardMap: Map<string, TrelloCard>; issueMap: Map<string, JiraIssue>;
  /** Owner rule writes this cycle for pairs it has never seen (fields/people.ts ownerBackfillPerCycle). */
  ownerBackfills?: number;
  /** First alignment writes of mapped custom fields this cycle (fields/custom-fields.ts customStartPerCycle). */
  customStarts?: number;
}
export interface FieldHandler { readonly field: string; run(context: CycleContext): Promise<void> }
export interface CycleState { id: string; startedAt: string; finishedAt?: string; status: 'running' | 'complete' | 'failed' }
export interface RunOptions { log?: (line: string) => void; heartbeatMs?: number; now?: () => number; onCycle?: (completedCycles: number) => void }

const holdKeys = (store: Store) => new Set((store.heldFields() as {provider?: string; record_id?: string; pair_id?: number; field: string}[])
  .map(row => row.pair_id !== undefined ? `pair:${row.pair_id}:${row.field}` : `${row.provider}:${row.record_id}:${row.field}`));
/** One line for a cycle in which something happened, else undefined. Field names and counts only, never record content. */
export function cycleLine(writes: Pick<WriteRow, 'field' | 'outcome'>[], holdsBefore: Set<string>, holdsAfter: Set<string>, pauseBefore: string | undefined, pauseAfter: string | undefined, failure?: string): string | undefined {
  const added = [...holdsAfter].filter(key => !holdsBefore.has(key)).length, removed = [...holdsBefore].filter(key => !holdsAfter.has(key)).length;
  if (!writes.length && !added && !removed && pauseBefore === pauseAfter && !failure) return;
  const count = (rows: typeof writes) => {
    const by = new Map<string, number>();
    for (const row of rows) by.set(row.field, (by.get(row.field) ?? 0) + 1);
    return [...by].map(([field, n]) => `${field}=${n}`).join(' ');
  };
  const parts = [`cycle ${failure ? 'failed' : 'complete'}`];
  const applied = writes.filter(row => row.outcome === 'applied'), other = writes.filter(row => row.outcome !== 'applied');
  if (applied.length) parts.push(`writes ${count(applied)}`);
  for (const outcome of ['rejected', 'unknown', 'dry-run', 'deferred'] as const) {
    const rows = other.filter(row => row.outcome === outcome);
    if (rows.length) parts.push(`${outcome} ${count(rows)}`);
  }
  if (added || removed) parts.push(`holds ${holdsAfter.size} (+${added} -${removed})`);
  if (pauseBefore !== pauseAfter) parts.push(pauseAfter ? `paused: ${pauseAfter}` : 'resumed');
  if (failure) parts.push(`error: ${failure}`);
  return parts.join('; ');
}

export class Engine {
  private cycling = false;
  private sleepAbort?: AbortController;
  private readonly handlers: FieldHandler[] = [];
  constructor(private readonly config: SyncConfig, private readonly store: Store, private readonly runtime: Runtime, options: {sync?: boolean} = {}) {
    if (options.sync !== false) for (const handler of [pairingHandler, archiveHandler, titleHandler, descriptionHandler, statusHandler, peopleHandler, labelsHandler, dueHandler, attachmentsHandler, commentsHandler, customFieldsHandler]) this.register(handler);
  }
  /** Interrupts an inter-cycle poll sleep so the next cycle starts immediately. */
  wake(): void { this.sleepAbort?.abort(); }
  /** True while a cycle is actively executing. */
  get isCycling(): boolean { return this.cycling; }
  register(handler: FieldHandler): void {
    if (this.handlers.some(existing => existing.field === handler.field)) throw new Error('Field handler already registered');
    this.handlers.push(handler);
  }
  async cycle(signal?: AbortSignal): Promise<void> {
    this.store.assertLocked();
    if (this.cycling) throw new Error('Cycle already running');
    this.cycling = true;
    const cycle: CycleState = {id: randomUUID(), startedAt: new Date().toISOString(), status: 'running'};
    try {
      this.store.enable(this.config.flow);
      this.store.setCursor(this.config.flow, 'jiraSite', this.config.jira.site);
      this.store.setCursor(this.config.flow, 'lastCycle', cycle);
      await this.runtime.gate.beginCycle(cycle.id);
      const {jira, trello} = requireClients(this.runtime);
      signal?.throwIfAborted();
      const stored = this.store.pairs(this.config.flow), active = stored.filter(pair => !this.store.suspension(pair.id));
      const jiraUpdatedSince = this.store.cursor<string>(this.config.flow, 'jiraUpdatedSince');
      const activeIssueIds = this.handlers.length && active.length ? active.map(pair => pair.issue_id) : [];
      const [cards, issues, paired] = await settleAll([
        trello.cards(),
        jira.issues(jiraUpdatedSince),
        activeIssueIds.length ? jira.issuesById(activeIssueIds) : Promise.resolve([])
      ]);
      // A stored pair's record outside the configured board or project reaches loadPair, which holds that pair; it is never a new origin.
      // Any other record outside the configured board or project, or a paired search answer that was not requested, still stops the cycle.
      const requested = new Set(active.map(pair => pair.issue_id)), pairedIssues = new Set(stored.map(pair => pair.issue_id)), pairedCards = new Set(stored.map(pair => pair.card_id));
      const outside = (issue: JiraIssue) => issue.fields.project?.id !== this.config.jira.projectId;
      if (cards.some(card => card.idBoard !== this.config.trello.boardId && !pairedCards.has(card.id)) || issues.some(issue => outside(issue) && !pairedIssues.has(issue.id))
        || paired.some(issue => !requested.has(issue.id))) throw new Error('Cycle read escaped the configured board or project');
      const eligible: JiraIssue[] = [];
      for (const issue of issues.filter(issue => !outside(issue))) {
        if (issue.fields.security !== null) this.store.hold('jira', issue.id, '*', 'Jira security level present or unreadable');
        else { this.store.clearHold('jira', issue.id, '*'); eligible.push(issue); }
      }
      const context: CycleContext = {config: this.config, store: this.store, runtime: this.runtime, pairs: this.store.pairs(this.config.flow), cards, issues: eligible, signal,
        cardMap: new Map(cards.map(card => [card.id, card])), issueMap: new Map(paired.map(issue => [issue.id, issue])), ownerBackfills: 0, customStarts: 0};
      for (const handler of this.handlers) { signal?.throwIfAborted(); await handler.run(context); }
      this.store.setCursor(this.config.flow, 'jiraUpdatedSince', cycle.startedAt);
      this.store.setCursor(this.config.flow, 'completedCycles', (this.store.cursor<number>(this.config.flow, 'completedCycles') ?? 0) + 1);
      cycle.status = 'complete';
    } catch (error) { cycle.status = 'failed'; throw error; }
    finally {
      cycle.finishedAt = new Date().toISOString();
      this.store.setCursor(this.config.flow, 'lastCycle', cycle);
      if (cycle.status === 'complete') this.store.setCursor(this.config.flow, 'lastCompletedCycle', cycle);
      this.cycling = false;
      this.runtime.flushCounters?.();
    }
  }
  /** onError may return a safe one-line message; with a log, it becomes part of the cycle line. */
  async run(signal: AbortSignal, onError: (error: unknown) => string | void, options: RunOptions = {}): Promise<void> {
    const {log, heartbeatMs = 600_000, now = Date.now} = options, flow = this.config.flow;
    try {
      this.store.acquireLock();
      let holds = holdKeys(this.store), pause = this.store.pauseReason(flow), heartbeat = now();
      if (pause) log?.(`flow paused: ${pause}`);
      while (!signal.aborted) {
        const started = Date.now(), firstWrite = this.store.latestWriteId();
        let failure: string | undefined;
        try { await this.cycle(signal); }
        catch (error) { if (!signal.aborted) failure = onError(error) || 'cycle failed'; }
        if (signal.aborted) break;
        if (log) {
          const nextHolds = holdKeys(this.store), nextPause = this.store.pauseReason(flow);
          const line = cycleLine(this.store.writesAfter(firstWrite), holds, nextHolds, pause, nextPause, failure);
          if (line) log(line);
          [holds, pause] = [nextHolds, nextPause];
          if (now() - heartbeat >= heartbeatMs) {
            heartbeat = now();
            const counters = this.store.requestCounters(new Date().toISOString().slice(0, 10)).map(row => `${row.provider} ${row.requestsSent}`).join(', ');
            log(`heartbeat: cycles ${this.store.cursor<number>(flow, 'completedCycles') ?? 0}, pairs ${this.store.pairs(flow).length}, last cycle ${this.store.cursor<CycleState>(flow, 'lastCycle')?.status ?? 'none'}, holds ${holds.size}, ${pause ? 'paused' : 'not paused'}, requests today ${counters || 'none'}`);
          }
        }
        options.onCycle?.(this.store.cursor<number>(flow, 'completedCycles') ?? 0);
        const waitMs = Math.max(0, this.config.pollIntervalMs - (Date.now() - started));
        if (waitMs > 0) {
          const sleepAbort = new AbortController();
          this.sleepAbort = sleepAbort;
          try { await delay(waitMs, undefined, {signal: AbortSignal.any([signal, sleepAbort.signal])}); }
          catch { if (!signal.aborted && !sleepAbort.signal.aborted) throw new Error('Engine polling wait failed'); }
          finally { if (this.sleepAbort === sleepAbort) this.sleepAbort = undefined; }
        }
      }
    } finally { this.store.releaseLock(); }
  }
}
