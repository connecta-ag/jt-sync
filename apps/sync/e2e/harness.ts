import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig, type SyncConfig } from '../config.ts';
import { Engine, type FieldHandler } from '../engine.ts';
import { GateRefusal, type WriteResult } from '../gate.ts';
import { ProviderError, type ReadFailure } from '../http.ts';
import { createRuntime, type Runtime } from '../runtime.ts';
import { Store, type Pair } from '../store.ts';
import { footerFieldLines } from '../footer-fields.ts';
import { adfFieldLines } from '../footer.ts';
import type { TrelloCustomField } from '../clients/trello.ts';
import { redactText } from '../redact.ts';

export async function waitFor<T>(read: () => Promise<T>, condition: (value: T) => boolean, options: {timeoutMs?: number; intervalMs?: number; message?: string} = {}): Promise<T> {
  const timeout = Math.min(options.timeoutMs ?? 90_000, 90_000);
  const deadline = Date.now() + timeout;
  const message = options.message ?? `Condition did not become true within ${timeout / 1000} seconds`;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(message);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let value: T;
    try {
      value = await Promise.race([read(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), remaining);
      })]);
    } finally { clearTimeout(timer); }
    if (condition(value)) return value;
    await delay(Math.min(options.intervalMs ?? 1000, Math.max(0, deadline - Date.now())));
  }
}

export function sent<T>(result: WriteResult<T>): T {
  assert.equal(result.sent, true, 'Live test cannot pass in dry run mode');
  if (!result.sent) throw new Error('Write was not sent');
  return result.value;
}

export interface TestRecord { provider: 'jira' | 'trello'; id: string; url: string; name: string; cleaned: boolean }
export function cleanupFailure(record: TestRecord): string { return redactText(`Cleanup failed for ${record.provider} ${record.id}: ${record.url}`); }
// Cleanup can outlive a transient read failure. Retry reads, never a mutation.
async function cleanupRead<T>(read: () => Promise<T>, accept: (value: T) => boolean = () => true): Promise<T> {
  const result = await waitFor(async () => {
    try {return {value: await read()};}
    catch (error) {
      if (!(error instanceof ProviderError) || (error.status !== null && error.status !== 429 && error.status < 500)) throw error;
      return undefined;
    }
  }, result => result !== undefined && accept(result.value), {message: 'Cleanup read did not succeed within 90 seconds'});
  return result!.value;
}
export class LiveHarness {
  readonly runId = `${new Date().toISOString().replace(/[^0-9]/g, '')}-${randomUUID().slice(0, 8)}`;
  readonly config: SyncConfig;
  store: Store;
  runtime: Runtime;
  engine: Engine;
  readonly driverStore: Store;
  readonly driver: Runtime;
  readonly records: TestRecord[] = [];
  private abort = new AbortController();
  private readonly cycleFailures: string[] = [];
  private readonly readFailures = new Map<string, {attempts: number; reads: number; exhausted: number}>();
  private loop?: Promise<void>;
  private closed = false;
  private footerDefinitions?: TrelloCustomField[];

  constructor(private readonly handlers: readonly FieldHandler[] = [], private readonly options: {sync?: boolean; pollIntervalMs?: number; dryRun?: boolean} = {}) {
    // Live tests run against a test board and project of your own: JT_SYNC_E2E_CONFIG names its configuration.
    const file = process.env.JT_SYNC_E2E_CONFIG;
    if (!file) throw new Error('Live tests need JT_SYNC_E2E_CONFIG=<configuration of a dedicated test board and project>');
    this.config = loadConfig(file);
    if (this.config.dryRun) throw new Error('Live tests require dryRun=false');
    this.config.pollIntervalMs = options.pollIntervalMs ?? this.config.pollIntervalMs;
    this.config.dryRun = options.dryRun ?? false;
    // The engine pairs only this run's records, never another suite's or a person's.
    this.config.pairTitleFilter = this.runId;
    // Each run keeps a small local database outside Git for cleanup and inspection.
    // It cannot interfere with an operator's installation or another test run.
    const directory = join(dirname(this.config.stateFile), 'e2e', this.runId);
    mkdirSync(directory, {recursive: true, mode: 0o700});
    this.config.stateFile = join(directory, 'state.sqlite');
    this.store = new Store(this.config.stateFile);
    this.runtime = createRuntime(this.config, this.store, {onReadFailure: failure => this.noteReadFailure('engine', failure)});
    this.engine = new Engine(this.config, this.store, this.runtime, {sync: options.sync ?? false});
    for (const handler of handlers) this.engine.register(handler);
    this.driverStore = new Store(join(directory, 'driver.sqlite'));
    this.driverStore.acquireLock();
    this.driver = createRuntime({...this.config, dryRun: false}, this.driverStore, {onReadFailure: failure => this.noteReadFailure('driver', failure)});
  }

  private noteReadFailure(role: string, failure: ReadFailure): void {
    const key = `${role} ${failure.provider} ${failure.route} ${failure.status ?? 'connection-or-timeout'}`;
    const count = this.readFailures.get(key) ?? {attempts: 0, reads: 0, exhausted: 0};
    count.attempts++; if (failure.attempt === 1) count.reads++; if (!failure.retrying) count.exhausted++;
    this.readFailures.set(key, count);
  }

  async start(): Promise<void> {
    if (this.runtime.jira && this.runtime.trello) {
      this.loop = this.engine.run(this.abort.signal, error => {
        this.cycleFailures.push(error instanceof ProviderError || error instanceof GateRefusal ? error.message : 'Engine cycle failed');
      });
      // Observe startup rejections immediately, including a lock failure.
      void this.loop.catch(() => { this.cycleFailures.push('Engine loop failed'); });
      await waitFor(async () => {
        this.assertHealthy();
        return this.store.cursor<number>(this.config.flow, 'completedCycles') ?? 0;
      }, count => count >= 1);
    }
  }

  async stop(): Promise<void> {
    if (!this.loop) return;
    this.abort.abort();
    await this.loop;
    this.loop = undefined;
    this.assertHealthy();
  }

  async restart(): Promise<void> {
    await this.stop();
    this.store.close();
    this.store = new Store(this.config.stateFile);
    this.runtime = createRuntime(this.config, this.store, {onReadFailure: failure => this.noteReadFailure('engine', failure)});
    this.engine = new Engine(this.config, this.store, this.runtime, {sync: this.options.sync ?? false});
    for (const handler of this.handlers) this.engine.register(handler);
    this.abort = new AbortController();
    const previous = this.store.cursor<number>(this.config.flow, 'completedCycles') ?? 0;
    await this.start();
    await waitFor(async () => {this.assertHealthy(); return this.store.cursor<number>(this.config.flow, 'completedCycles') ?? 0;}, count => count > previous);
  }

  assertHealthy(): void { assert.deepEqual(this.cycleFailures, [], 'Running engine must have no failed cycles'); }

  async createCard(suffix = 'card', description?: string, closed?: boolean): Promise<TestRecord> {
    const client = this.driver.trello;
    assert.ok(client, 'Trello credentials required');
    const name = `jt-sync-test ${this.runId} ${suffix}`;
    const configured = this.config.trello.lists.find(list => !list.closed && list.name === 'Sync Test')
      ?? this.config.trello.lists.find(list => !list.closed);
    assert.ok(configured, 'Resolve the test board lists into the JT_SYNC_E2E_CONFIG configuration before running live tests');
    const intent = this.driverStore.createIntent(this.config.flow, 'trello', name, 'trello');
    try {
      const card = sent(await client.create(name, configured.id, description, undefined, closed));
      const record: TestRecord = {provider: 'trello', id: card.id, url: card.url, name, cleaned: false};
      this.records.push(record);
      this.driverStore.setIntentStatus(intent, 'complete');
      return record;
    } catch (error) {
      this.driverStore.setIntentStatus(intent, 'unknown');
      // A failed response can follow a successful create. Recover by exact run title,
      // never repeat the create. FT1 will implement the engine's create-once rule.
      const matches = (await client.cards()).filter(card => card.name === name);
      for (const card of matches) this.enroll({provider: 'trello', id: card.id, url: card.url, name, cleaned: false});
      throw error;
    }
  }

  async createIssue(suffix = 'issue', description?: import('../footer.ts').Adf, labels = ['jt-sync-test']): Promise<TestRecord> {
    const client = this.driver.jira;
    assert.ok(client, 'Jira credentials required');
    const name = `jt-sync-test ${this.runId} ${suffix}`;
    const intent = this.driverStore.createIntent(this.config.flow, 'jira', name, 'jira');
    try {
      const issue = sent(await client.create(name, labels, description));
      const record: TestRecord = {provider: 'jira', id: issue.id, url: client.url(issue.key), name, cleaned: false};
      this.records.push(record);
      this.driverStore.setIntentStatus(intent, 'complete');
      return record;
    } catch (error) {
      this.driverStore.setIntentStatus(intent, 'unknown');
      const matches = (await client.issues()).filter(issue => issue.fields.summary === name);
      for (const issue of matches) this.enroll({provider: 'jira', id: issue.id, url: client.url(issue.key), name, cleaned: false});
      throw error;
    }
  }

  /** Leaves both records of a pair open for the owner; cleanup skips them. */
  keep(cardId: string, issueId: string, urls: {card: string; issue: string}): void {
    for (const [provider, id, url] of [['trello', cardId, urls.card], ['jira', issueId, urls.issue]] as const) {
      const record = this.records.find(item => item.id === id);
      if (record) record.cleaned = true; else this.records.push({provider, id, url, name: 'kept example', cleaned: true});
      this.kept.push(`${provider} ${id} ${url} KEPT OPEN for the owner`);
    }
  }
  private readonly kept: string[] = [];

  private enroll(record: TestRecord): void {
    if (!this.records.some(other => other.provider === record.provider && other.id === record.id)) this.records.push(record);
  }

  async archive(record: TestRecord): Promise<void> {
    assert.equal(record.provider, 'trello');
    const client = this.driver.trello!;
    const card = await cleanupRead(() => client.card(record.id));
    if (!card.closed) sent(await client.archive(record.id, {oldValue: card.closed}));
    assert.equal((await cleanupRead(() => client.card(record.id), card => card.closed)).closed, true, 'Test card must be archived');
    record.cleaned = true;
  }

  async closeIssue(record: TestRecord): Promise<void> {
    assert.equal(record.provider, 'jira');
    const client = this.driver.jira!;
    const issue = await cleanupRead(() => client.issue(record.id));
    if (!issue.fields.labels?.includes('jt-sync-test')) sent(await client.setLabels(record.id, [...(issue.fields.labels ?? []), 'jt-sync-test'], {oldValue: issue.fields.labels ?? []}));
    if (issue.fields.status.statusCategory.key !== 'done') {
      const transition = (await cleanupRead(() => client.transitions(record.id))).find(item => item.to.statusCategory.key === 'done');
      assert.ok(transition, 'No transition with a done target status category is available');
      sent(await client.transition(record.id, transition.id, {oldValue: issue.fields.status.id}));
    }
    assert.equal((await cleanupRead(() => client.issue(record.id), issue => issue.fields.status.statusCategory.key === 'done')).fields.status.statusCategory.key, 'done', 'Test issue must be closed');
    record.cleaned = true;
  }

  async assertNoWritesForTwoCycles(pair: Pair): Promise<void> {
    assert.ok(this.loop, 'A running engine is required for the two-cycle assertion');
    // Task owner is set asynchronously by the lab Automation. Let its legitimate footer write settle first.
    if (this.options.sync && this.config.footerFields?.length && !this.store.suspension(pair.id) && !this.store.holdReason('jira', pair.issue_id, 'footer')) {
      this.footerDefinitions ??= await this.driver.trello!.customFields();
      const owner = this.footerDefinitions.find(field => field.name === 'Task owner' && this.config.footerFields!.some(entry => entry.trelloFieldId === field.id));
      await waitFor(async () => {
        this.assertHealthy();
        const card = await this.driver.trello!.card(pair.card_id), issue = await this.driver.jira!.issue(pair.issue_id);
        if (owner && !card.customFieldItems?.some(item => item.idCustomField === owner.id && item.idValue)) return false;
        return JSON.stringify(adfFieldLines(issue.fields.description)) === JSON.stringify(footerFieldLines(this.config, this.footerDefinitions!, card).map(row => row.name));
      }, Boolean, {message: 'Automation and configured footer fields did not settle before the quiet check'});
    }
    // The provider can expose the footer before its answer is logged. Finish that cycle before checking quiet.
    const inFlight = this.store.cursor<number>(this.config.flow, 'completedCycles') ?? 0;
    await waitFor(async () => {this.assertHealthy(); return this.store.cursor<number>(this.config.flow, 'completedCycles') ?? 0;}, count => count > inFlight, {message: 'Engine did not finish its current cycle within 90 seconds'});
    const after = this.store.latestWriteId();
    const start = Date.now();
    const completed = this.store.cursor<number>(this.config.flow, 'completedCycles') ?? 0;
    await waitFor(async () => {
      this.assertHealthy();
      assert.deepEqual(this.store.writesAfter(after, pair.id), [], 'Unexpected further write for pair');
      return Date.now() - start >= 2 * this.config.pollIntervalMs
        && (this.store.cursor<number>(this.config.flow, 'completedCycles') ?? 0) >= completed + 2;
    }, Boolean, {message: 'Engine did not complete two quiet polling cycles within 90 seconds'});
    assert.deepEqual(this.store.writesAfter(after, pair.id), []);
  }

  async finish(): Promise<void> {
    if (this.closed) return;
    const failures: string[] = [];
    try {await this.stop();} catch {failures.push('Engine did not stop cleanly');}
    // Discover only this run's records, including counterparts of renamed sources.
    if (this.driver.jira && this.driver.trello) {
      try {
        const cards = await this.driver.trello.cards(), issues = await this.driver.jira.issues();
        const ours = new Set(this.records.map(record => record.id));
        for (const pair of this.store.pairs(this.config.flow)) if (ours.has(pair.card_id) || ours.has(pair.issue_id)) {ours.add(pair.card_id); ours.add(pair.issue_id);}
        for (const card of cards.filter(card => card.name.includes(this.runId) || ours.has(card.id))) this.enroll({provider: 'trello', id: card.id, url: card.url, name: card.name, cleaned: card.closed});
        for (const issue of issues.filter(issue => issue.fields.summary.includes(this.runId) || ours.has(issue.id))) this.enroll({provider: 'jira', id: issue.id, url: this.driver.jira.url(issue.key), name: issue.fields.summary, cleaned: false});
      } catch {failures.push('Could not discover all run records for cleanup');}
    }
    await this.driver.gate.beginCycle();
    // Cleanup uses the same gate and never overrides an operator pause or breaker.
    for (const record of this.records) {
      if (record.cleaned) continue;
      try { if (record.provider === 'jira') await this.closeIssue(record); else await this.archive(record); }
      catch { failures.push(cleanupFailure(record)); }
    }
    this.runtime.flushCounters(); this.driver.flushCounters();
    const counters = {engine: this.store.requestCounters(), driver: this.driverStore.requestCounters()};
    this.store.close();
    this.driverStore.close();
    this.closed = true;
    for (const record of this.records) console.log(redactText(`${record.provider} ${record.id} ${record.url} ${record.cleaned ? 'cleaned' : 'CLEANUP REQUIRED'}`));
    for (const line of this.kept) console.log(redactText(line));
    console.log(`Run ${this.runId}; state ${this.config.stateFile}`);
    console.log(redactText(`Read failures ${this.runId}: ${JSON.stringify(Object.fromEntries(this.readFailures))}`));
    console.log(`Request counters ${this.runId}: ${JSON.stringify(counters)}`);
    assert.deepEqual(failures, [], 'All test records must be archived or closed');
    this.assertHealthy();
  }
}
