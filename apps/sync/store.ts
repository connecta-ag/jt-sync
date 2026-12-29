import { chmodSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { logValue, redactText } from './redact.ts';

export type Provider = 'jira' | 'trello';
export interface RequestCounters {
  provider: Provider; day: string; requestsSent: number; rateLimited: number;
  failedConnections: number; timeouts: number; serverErrors: number; readRetries: number;
  tokenRemainingMin: number | null; tokenMax: number | null;
}
export class StateLockError extends Error {}
export interface Pair { id: number; flow: string; card_id: string; issue_id: string; created_at: number }
export interface CreateIntent {id: string; flow: string; origin_provider: Provider; origin_id: string; destination: Provider; status: string; created_at: number; pair_id: number | null}
export interface CommentLink {pair_id: number; origin_provider: Provider; origin_id: string; destination_id: string}
export interface CommentIntent {id: string; pair_id: number; origin_provider: Provider; origin_id: string; status: string; created_at: number; payload: string; reason?: string | null}
export interface WriteRow {
  provider: Provider | null;
  id: number; time: number; flow: string; cycle: string; pair_id: number | null;
  field: string; old_hash: string; new_hash: string; old_value: string;
  http_status: number | null; outcome: 'applied' | 'rejected' | 'unknown' | 'dry-run' | 'deferred';
}
export interface WriteEntry {
  provider?: Provider;
  time: number; flow: string; cycle: string; pair?: number; field: string;
  oldValue: unknown; newValue: unknown; status: number | null; outcome: WriteRow['outcome'];
  /** The per field breaker's key when it differs from the field (one label of the labels field). */
  breakerKey?: string;
}
/** How a pair was established. creator (a guess) and manual give no authority to clean another record as its copy. */
export type Established = 'created' | 'reciprocal' | 'creator' | 'manual' | 'adopted';
export function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
}

export class Store {
  private readonly db: DatabaseSync;
  private lockDb?: DatabaseSync;
  readonly filename: string;

  constructor(filename: string) {
    const absolute = resolve(filename);
    mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(absolute);
    this.filename = realpathSync(absolute);
    chmodSync(this.filename, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS flow_state (flow TEXT PRIMARY KEY, paused INTEGER NOT NULL, reason TEXT);
      CREATE TABLE IF NOT EXISTS provider_counters (
        provider TEXT NOT NULL, day TEXT NOT NULL, requests_sent INTEGER NOT NULL,
        rate_limited INTEGER NOT NULL, failed_connections INTEGER NOT NULL,
        timeouts INTEGER NOT NULL, server_errors INTEGER NOT NULL, read_retries INTEGER NOT NULL,
        token_remaining_min INTEGER, token_max INTEGER, cycle_token_remaining_min INTEGER,
        PRIMARY KEY(provider, day)
      );
      CREATE TABLE IF NOT EXISTS pairs (
        id INTEGER PRIMARY KEY, flow TEXT NOT NULL, card_id TEXT NOT NULL UNIQUE,
        issue_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS create_intents (
        id TEXT PRIMARY KEY, flow TEXT NOT NULL, origin_provider TEXT NOT NULL, origin_id TEXT NOT NULL,
        destination TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL,
        pair_id INTEGER REFERENCES pairs(id), UNIQUE(flow, origin_provider, origin_id)
      );
      CREATE TABLE IF NOT EXISTS intent_payloads (intent_id TEXT PRIMARY KEY REFERENCES create_intents(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pair_details (pair_id INTEGER PRIMARY KEY REFERENCES pairs(id), issue_key TEXT NOT NULL, card_url TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS baselines (
        pair_id INTEGER NOT NULL REFERENCES pairs(id), field TEXT NOT NULL, value TEXT NOT NULL,
        held_reason TEXT, PRIMARY KEY(pair_id, field)
      );
      CREATE TABLE IF NOT EXISTS comment_links (
        pair_id INTEGER NOT NULL REFERENCES pairs(id), origin_provider TEXT NOT NULL, origin_id TEXT NOT NULL,
        destination_id TEXT NOT NULL, PRIMARY KEY(pair_id, origin_provider, origin_id),
        UNIQUE(pair_id, origin_provider, destination_id)
      );
      CREATE TABLE IF NOT EXISTS comment_intents (
        id TEXT PRIMARY KEY, pair_id INTEGER NOT NULL REFERENCES pairs(id), origin_provider TEXT NOT NULL,
        origin_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL,
        payload TEXT NOT NULL, UNIQUE(pair_id, origin_provider, origin_id)
      );
      CREATE TABLE IF NOT EXISTS comment_outcomes (intent_id TEXT PRIMARY KEY REFERENCES comment_intents(id), reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cursors (flow TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(flow, name));
      CREATE TABLE IF NOT EXISTS held_fields (
        provider TEXT NOT NULL, record_id TEXT NOT NULL, field TEXT NOT NULL, reason TEXT NOT NULL,
        PRIMARY KEY(provider, record_id, field)
      );
      CREATE TABLE IF NOT EXISTS write_log (
        id INTEGER PRIMARY KEY, time INTEGER NOT NULL, flow TEXT NOT NULL, cycle TEXT NOT NULL,
        pair_id INTEGER REFERENCES pairs(id), field TEXT NOT NULL, old_hash TEXT NOT NULL,
        new_hash TEXT NOT NULL, old_value TEXT NOT NULL, http_status INTEGER,
        outcome TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jira_baselines (pair_id INTEGER NOT NULL REFERENCES pairs(id), field TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(pair_id, field));
      CREATE TABLE IF NOT EXISTS suspended_pairs (pair_id INTEGER PRIMARY KEY REFERENCES pairs(id), reason TEXT NOT NULL, time INTEGER NOT NULL);
      -- No foreign key: tooling that removes local pair rows (the FT1 recovery test) must not be blocked by it.
      CREATE TABLE IF NOT EXISTS pair_evidence (pair_id INTEGER PRIMARY KEY, established TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS unmapped (flow TEXT NOT NULL, kind TEXT NOT NULL, provider TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(flow, kind, provider, key));
      CREATE INDEX IF NOT EXISTS write_window ON write_log(pair_id, field, time);
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('PRAGMA table_info(write_log)').all().some(column => column.name === 'provider')) this.db.exec('ALTER TABLE write_log ADD COLUMN provider TEXT');
      if (!this.db.prepare('PRAGMA table_info(write_log)').all().some(column => column.name === 'breaker_key')) this.db.exec('ALTER TABLE write_log ADD COLUMN breaker_key TEXT');
      this.db.exec("CREATE INDEX IF NOT EXISTS successful_pair_write ON write_log(pair_id, time DESC) WHERE outcome='applied'");
      this.db.exec('COMMIT');
    } catch (error) {this.db.exec('ROLLBACK'); throw error;}
  }

  // SQLite's kernel file lock is released on crash. No stale PID file to reclaim.
  // A sidecar keeps status and pause usable while the engine owns its process lock.
  acquireLock(): void {
    if (this.lockDb) throw new StateLockError('State file lock already held by this Store');
    let candidate: DatabaseSync | undefined;
    try {
      candidate = new DatabaseSync(this.filename + '.lock');
      chmodSync(this.filename + '.lock', 0o600);
      candidate.exec('PRAGMA busy_timeout = 0; CREATE TABLE IF NOT EXISTS engine_lock (id INTEGER PRIMARY KEY); BEGIN EXCLUSIVE;');
      this.lockDb = candidate;
    } catch {
      candidate?.close();
      throw new StateLockError('State file lock unavailable: another engine or filesystem permissions');
    }
  }

  assertLocked(): void { if (!this.lockDb) throw new Error('Engine state file lock required'); }
  releaseLock(): void { this.lockDb?.close(); this.lockDb = undefined; }
  close(): void { this.releaseLock(); this.db.close(); }

  enable(flow: string, now = new Date().toISOString()): string {
    this.assertLocked();
    this.db.prepare("INSERT OR IGNORE INTO cursors VALUES (?, 'enabledAt', ?)").run(flow, JSON.stringify(now));
    return this.cursor<string>(flow, 'enabledAt')!;
  }

  pause(flow: string, reason: string): void { this.setPause(flow, true, reason); }
  resume(flow: string): void { this.setPause(flow, false, null); }
  private setPause(flow: string, paused: boolean, reason: string | null): void {
    this.db.prepare('INSERT INTO flow_state VALUES (?, ?, ?) ON CONFLICT(flow) DO UPDATE SET paused=excluded.paused, reason=excluded.reason').run(flow, Number(paused), reason === null ? null : redactText(reason));
  }
  pauseReason(flow: string): string | undefined {
    const rows = this.db.prepare("SELECT flow, reason FROM flow_state WHERE paused=1 AND flow IN ('*', ?)").all(flow) as { flow: string; reason: string | null }[];
    return rows.length ? rows.map(row => `${row.flow}: ${row.reason ?? 'paused'}`).join('; ') : undefined;
  }
  /**
   * Flows other than the given one with rows in this state file. Held fields, recent writes and request
   * counters are not kept per flow, so one state file serves exactly one flow; the CLI refuses a mix.
   */
  otherFlows(flow: string): string[] {
    const rows = this.db.prepare(`SELECT flow FROM pairs WHERE flow<>?1 UNION SELECT flow FROM create_intents WHERE flow<>?1
      UNION SELECT flow FROM cursors WHERE flow<>?1 UNION SELECT flow FROM unmapped WHERE flow<>?1
      UNION SELECT flow FROM write_log WHERE flow<>?1 UNION SELECT flow FROM flow_state WHERE flow NOT IN ('*', ?1) ORDER BY 1`).all(flow) as {flow: string}[];
    return rows.map(row => row.flow);
  }
  pauseState(): unknown[] { return this.db.prepare('SELECT * FROM flow_state ORDER BY flow').all(); }

  addPair(flow: string, cardId: string, issueId: string, now = Date.now()): Pair {
    const result = this.db.prepare('INSERT INTO pairs(flow, card_id, issue_id, created_at) VALUES (?, ?, ?, ?)').run(flow, cardId, issueId, now);
    return this.db.prepare('SELECT * FROM pairs WHERE id=?').get(result.lastInsertRowid) as unknown as Pair;
  }
  pairs(flow: string): Pair[] { return this.db.prepare('SELECT * FROM pairs WHERE flow=? ORDER BY id').all(flow) as unknown as Pair[]; }
  /** Pairs stored before this record existed count as created. */
  pairEstablished(pair: number): Established { return ((this.db.prepare('SELECT e.established FROM pair_evidence e JOIN pairs p ON p.id=e.pair_id WHERE e.pair_id=?').get(pair) as {established: Established} | undefined)?.established) ?? 'created'; }
  /** The pair holding a record in any flow of this state file: the scope of the unique constraint. */
  pairOf(provider: Provider, id: string): Pair | undefined {
    return this.db.prepare(`SELECT * FROM pairs WHERE ${provider === 'jira' ? 'issue_id' : 'card_id'}=?`).get(id) as unknown as Pair | undefined;
  }
  pair(id: number): Pair | undefined { return this.db.prepare('SELECT * FROM pairs WHERE id=?').get(id) as unknown as Pair | undefined; }
  createIntent(flow: string, origin: Provider, originId: string, destination: Provider, now = Date.now()): string {
    const id = randomUUID();
    this.db.prepare('INSERT INTO create_intents(id, flow, origin_provider, origin_id, destination, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, flow, origin, originId, destination, now);
    return id;
  }
  intents(flow: string): CreateIntent[] { return this.db.prepare('SELECT * FROM create_intents WHERE flow=?').all(flow) as unknown as CreateIntent[]; }
  intentFor(flow: string, origin: Provider, originId: string): CreateIntent | undefined {
    return this.db.prepare('SELECT * FROM create_intents WHERE flow=? AND origin_provider=? AND origin_id=?').get(flow, origin, originId) as unknown as CreateIntent | undefined;
  }
  prepareIntent(flow: string, origin: Provider, originId: string, destination: Provider, payload: unknown): CreateIntent {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const id = this.createIntent(flow, origin, originId, destination);
      this.db.prepare('INSERT INTO intent_payloads VALUES (?, ?)').run(id, JSON.stringify(payload));
      this.db.exec('COMMIT');
      return this.intentFor(flow, origin, originId)!;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /** An abandoned intent starts again for the same origin: pending, new time and payload, its old recovery evidence dropped. */
  renewIntent(id: string, payload: unknown, now = Date.now()): CreateIntent {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const intent = this.db.prepare("SELECT * FROM create_intents WHERE id=? AND status='abandoned'").get(id) as unknown as CreateIntent | undefined;
      if (!intent) throw new Error('Only an abandoned intent can be renewed');
      this.db.prepare("UPDATE create_intents SET status='pending', created_at=?, pair_id=NULL WHERE id=?").run(now, id);
      this.db.prepare('UPDATE intent_payloads SET value=? WHERE intent_id=?').run(JSON.stringify(payload), id);
      this.db.prepare('DELETE FROM cursors WHERE flow=? AND name IN (?, ?)').run(intent.flow, `intentDestination:${id}`, `intentSubmittedAt:${id}`);
      this.db.exec('COMMIT');
      return this.intentFor(intent.flow, intent.origin_provider, intent.origin_id)!;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  intentPayload<T>(id: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM intent_payloads WHERE intent_id=?').get(id) as {value: string} | undefined;
    return row ? JSON.parse(row.value) as T : undefined;
  }
  setIntentPayload(id: string, value: unknown): void { this.db.prepare('UPDATE intent_payloads SET value=? WHERE intent_id=?').run(JSON.stringify(value), id); }
  /** The pair, its details, how it was established and the destination id as recovery evidence, in one transaction. */
  completeIntent(intent: CreateIntent, cardId: string, issueId: string, issueKey: string, cardUrl: string, title: string, established: Established = 'created'): Pair {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const pair = this.addPair(intent.flow, cardId, issueId);
      this.db.prepare('INSERT INTO pair_details VALUES (?, ?, ?)').run(pair.id, issueKey, cardUrl);
      this.db.prepare('INSERT OR REPLACE INTO pair_evidence VALUES (?, ?)').run(pair.id, established);
      this.setCursor(intent.flow, `intentDestination:${intent.id}`, intent.destination === 'jira' ? issueId : cardId);
      this.setBaseline(pair.id, 'title', title);
      this.setIntentStatus(intent.id, 'complete', pair.id);
      this.db.exec('COMMIT');
      return pair;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  pairDetails(pair: number): {issue_key: string; card_url: string} | undefined {
    return this.db.prepare('SELECT issue_key, card_url FROM pair_details WHERE pair_id=?').get(pair) as {issue_key: string; card_url: string} | undefined;
  }
  setPairDetails(pair: number, issueKey: string, cardUrl: string): void {
    this.db.prepare('INSERT INTO pair_details VALUES (?, ?, ?) ON CONFLICT(pair_id) DO UPDATE SET issue_key=excluded.issue_key, card_url=excluded.card_url').run(pair, issueKey, cardUrl);
  }
  setIntentStatus(id: string, status: 'pending' | 'submitted' | 'unknown' | 'complete' | 'held' | 'abandoned', pair?: number): void {
    this.db.prepare('UPDATE create_intents SET status=?, pair_id=? WHERE id=?').run(status, pair ?? null, id);
  }
  // jiraValue differs from value only after a reactivation stored two different sides.
  baseline(pair: number, field: string): { value: unknown; jiraValue: unknown; heldReason: string | null } | undefined {
    const row = this.db.prepare('SELECT b.value, b.held_reason, j.value AS jira FROM baselines b LEFT JOIN jira_baselines j ON j.pair_id=b.pair_id AND j.field=b.field WHERE b.pair_id=? AND b.field=?').get(pair, field) as {value: string; held_reason: string | null; jira: string | null} | undefined;
    return row && { value: JSON.parse(row.value), jiraValue: JSON.parse(row.jira ?? row.value), heldReason: row.held_reason };
  }
  setBaseline(pair: number, field: string, value: unknown, heldReason: string | null = null, jiraValue: unknown = value): void {
    this.db.prepare('INSERT INTO baselines VALUES (?, ?, ?, ?) ON CONFLICT(pair_id, field) DO UPDATE SET value=excluded.value, held_reason=excluded.held_reason').run(pair, field, JSON.stringify(value ?? null), heldReason);
    this.db.prepare('DELETE FROM jira_baselines WHERE pair_id=? AND field=?').run(pair, field);
    if (JSON.stringify(jiraValue ?? null) !== JSON.stringify(value ?? null)) this.db.prepare('INSERT INTO jira_baselines VALUES (?, ?, ?)').run(pair, field, JSON.stringify(jiraValue ?? null));
  }
  /** A persistent field hold keeps the last agreed value; only reactivation clears it. */
  holdBaseline(pair: number, field: string, value: unknown, reason: string): void {
    const current = this.baseline(pair, field);
    this.setBaseline(pair, field, current?.value ?? value, reason, current?.jiraValue ?? value);
  }
  /** adopt-apply: an existing pair, its details, its suspension and its comment cursors in one transaction. */
  importPair(flow: string, cardId: string, issueId: string, issueKey: string, cardUrl: string, suspension: string, cursors: Record<string, unknown> = {}, now = Date.now()): Pair {
    this.assertLocked();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const pair = this.addPair(flow, cardId, issueId, now);
      this.setPairDetails(pair.id, issueKey, cardUrl);
      this.db.prepare('INSERT OR REPLACE INTO pair_evidence VALUES (?, ?)').run(pair.id, 'adopted');
      this.suspend(pair.id, suspension, now);
      for (const [name, value] of Object.entries(cursors)) this.setCursor(flow, name.replace('{pair}', String(pair.id)), value);
      this.db.exec('COMMIT');
      return pair;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /** Swaps one suspension reason for another in one statement: the pair is never without a suspension. */
  replaceSuspension(pair: number, from: string, to: string): boolean {
    return Number(this.db.prepare('UPDATE suspended_pairs SET reason=? WHERE pair_id=? AND reason=?').run(to, pair, from).changes) === 1;
  }
  /** adopt-apply's release: starting values, the lifted suspension, the adoption hold and the release marker commit together. */
  releaseAdoption(flow: string, pair: number, cardId: string, values: Record<string, {trello: unknown; jira: unknown}>, cursors: Record<string, unknown> = {}): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [field, value] of Object.entries(values)) this.setBaseline(pair, field, value.trello, null, value.jira);
      this.db.prepare('DELETE FROM suspended_pairs WHERE pair_id=?').run(pair);
      this.clearHold('trello', cardId, 'adoption');
      for (const [name, value] of Object.entries(cursors)) this.setCursor(flow, name, value);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  suspend(pair: number, reason: string, now = Date.now()): void { this.db.prepare('INSERT OR IGNORE INTO suspended_pairs VALUES (?, ?, ?)').run(pair, reason, now); }
  suspension(pair: number): string | undefined { return (this.db.prepare('SELECT reason FROM suspended_pairs WHERE pair_id=?').get(pair) as {reason: string} | undefined)?.reason; }
  /** Stores both current sides as baseline and lifts suspension and persistent holds in one transaction. */
  reactivate(pair: number, values: Record<string, {trello: unknown; jira: unknown}>): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [field, value] of Object.entries(values)) this.setBaseline(pair, field, value.trello, null, value.jira);
      this.db.prepare('DELETE FROM suspended_pairs WHERE pair_id=?').run(pair);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  linkComment(pair: number, origin: Provider, originId: string, destinationId: string): void {
    this.db.prepare('INSERT INTO comment_links VALUES (?, ?, ?, ?)').run(pair, origin, originId, destinationId);
  }
  commentLinks(pair: number): CommentLink[] { return this.db.prepare('SELECT * FROM comment_links WHERE pair_id=?').all(pair) as unknown as CommentLink[]; }
  prepareComment(pair: number, origin: Provider, originId: string, payload: unknown, now = Date.now()): void {
    this.db.prepare('INSERT OR IGNORE INTO comment_intents VALUES (?, ?, ?, ?, ?, ?, ?)').run(randomUUID(), pair, origin, originId, 'pending', now, JSON.stringify(payload));
  }
  commentIntents(pair: number): CommentIntent[] { return this.db.prepare('SELECT i.*, o.reason FROM comment_intents i LEFT JOIN comment_outcomes o ON o.intent_id=i.id WHERE pair_id=? ORDER BY created_at, i.id').all(pair) as unknown as CommentIntent[]; }
  lateCommentIntents(pair: number, since: number): CommentIntent[] {
    return this.db.prepare("SELECT * FROM comment_intents WHERE pair_id=? AND status='not-copied' AND created_at>=? ORDER BY created_at, id").all(pair, since) as unknown as CommentIntent[];
  }
  commentIntent(id: string): CommentIntent | undefined { return this.db.prepare('SELECT * FROM comment_intents WHERE id=?').get(id) as unknown as CommentIntent | undefined; }
  setCommentStatus(id: string, status: string, reason?: string): void {
    this.db.prepare('UPDATE comment_intents SET status=? WHERE id=?').run(status, id);
    if (reason) this.db.prepare('INSERT INTO comment_outcomes VALUES (?, ?) ON CONFLICT(intent_id) DO UPDATE SET reason=excluded.reason').run(id, reason);
  }
  /** Only a copy that has never been dispatched may be rebuilt; a submitted or unknown payload is recovery evidence. */
  rebuildPendingComment(id: string, payload: unknown): boolean {
    return Number(this.db.prepare("UPDATE comment_intents SET payload=? WHERE id=? AND status='pending'").run(JSON.stringify(payload), id).changes) === 1;
  }
  completeComment(intent: CommentIntent, destination: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.linkComment(intent.pair_id, intent.origin_provider, intent.origin_id, destination);
      this.setCommentStatus(intent.id, 'complete');
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  cursor<T>(flow: string, name: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM cursors WHERE flow=? AND name=?').get(flow, name) as {value: string} | undefined;
    return row ? JSON.parse(row.value) as T : undefined;
  }
  setCursor(flow: string, name: string, value: unknown): void {
    this.db.prepare('INSERT INTO cursors VALUES (?, ?, ?) ON CONFLICT(flow, name) DO UPDATE SET value=excluded.value').run(flow, name, JSON.stringify(value));
  }
  advanceJiraIssueNumber(flow: string, number: number): number {
    if (!Number.isSafeInteger(number) || number < 0) throw new Error('Invalid Jira discovery number');
    const highest = Math.max(this.cursor<number>(flow, 'jiraIssueNumber') ?? 0, number);
    this.setCursor(flow, 'jiraIssueNumber', highest);
    return highest;
  }
  lastSuccessfulJiraWrite(issueId: string): {id: number; time: number} | undefined {
    return this.db.prepare("SELECT w.id, w.time FROM write_log w JOIN pairs p ON p.id=w.pair_id WHERE p.issue_id=? AND w.outcome='applied' AND w.http_status BETWEEN 200 AND 299 AND (w.provider='jira' OR w.provider IS NULL OR w.provider='') ORDER BY w.time DESC, w.id DESC LIMIT 1").get(issueId) as {id: number; time: number} | undefined;
  }
  addRequestCounters(rows: RequestCounters[]): void {
    const update = this.db.prepare(`INSERT INTO provider_counters VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, day) DO UPDATE SET
        requests_sent=requests_sent+excluded.requests_sent, rate_limited=rate_limited+excluded.rate_limited,
        failed_connections=failed_connections+excluded.failed_connections, timeouts=timeouts+excluded.timeouts,
        server_errors=server_errors+excluded.server_errors, read_retries=read_retries+excluded.read_retries,
        token_remaining_min=CASE WHEN token_remaining_min IS NULL THEN excluded.token_remaining_min
          WHEN excluded.token_remaining_min IS NULL THEN token_remaining_min ELSE min(token_remaining_min, excluded.token_remaining_min) END,
        token_max=coalesce(excluded.token_max, token_max), cycle_token_remaining_min=excluded.cycle_token_remaining_min`);
    for (const r of rows) update.run(r.provider, r.day, r.requestsSent, r.rateLimited, r.failedConnections, r.timeouts, r.serverErrors, r.readRetries, r.tokenRemainingMin, r.tokenMax, r.tokenRemainingMin);
  }
  requestCounters(day?: string): (RequestCounters & {cycleTokenRemainingMin: number | null})[] {
    return this.db.prepare(`SELECT provider, day, requests_sent AS requestsSent, rate_limited AS rateLimited,
      failed_connections AS failedConnections, timeouts, server_errors AS serverErrors, read_retries AS readRetries,
      token_remaining_min AS tokenRemainingMin, token_max AS tokenMax, cycle_token_remaining_min AS cycleTokenRemainingMin
      FROM provider_counters ${day === undefined ? '' : 'WHERE day=?'} ORDER BY day, provider`).all(...(day === undefined ? [] : [day])) as unknown as (RequestCounters & {cycleTokenRemainingMin: number | null})[];
  }
  hold(provider: Provider, id: string, field: string, reason: string): void {
    this.db.prepare('INSERT INTO held_fields VALUES (?, ?, ?, ?) ON CONFLICT(provider, record_id, field) DO UPDATE SET reason=excluded.reason').run(provider, id, field, reason);
  }
  holdReason(provider: Provider, id: string, field: string): string | undefined { return (this.db.prepare('SELECT reason FROM held_fields WHERE provider=? AND record_id=? AND field=?').get(provider, id, field) as {reason: string} | undefined)?.reason; }
  clearHold(provider: Provider, id: string, field: string): void {
    this.db.prepare('DELETE FROM held_fields WHERE provider=? AND record_id=? AND field=?').run(provider, id, field);
  }
  heldFields(): unknown[] {
    return [...this.db.prepare('SELECT * FROM held_fields').all(), ...this.db.prepare('SELECT pair_id, field, held_reason AS reason FROM baselines WHERE held_reason IS NOT NULL').all()];
  }
  logWrite(entry: WriteEntry): void {
    this.db.prepare('INSERT INTO write_log(time, flow, cycle, pair_id, field, old_hash, new_hash, old_value, http_status, outcome, provider, breaker_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(entry.time, entry.flow, entry.cycle, entry.pair ?? null, entry.field, hash(entry.oldValue), hash(entry.newValue), JSON.stringify(logValue(entry.oldValue ?? null)), entry.status, entry.outcome, entry.provider ?? null, entry.breakerKey ?? null);
  }
  fieldWrites(pair: number, field: string, since: number): number {
    // Only writes that changed, or may have changed, the record count; dry runs and provider rejections do not.
    return Number(this.db.prepare("SELECT count(*) AS n FROM write_log WHERE pair_id=? AND coalesce(breaker_key, field)=? AND time>=? AND outcome IN ('applied', 'unknown')").get(pair, field, since)!.n);
  }
  writesAfter(id: number, pair?: number): WriteRow[] {
    return (pair === undefined ? this.db.prepare('SELECT * FROM write_log WHERE id>? ORDER BY id').all(id) : this.db.prepare('SELECT * FROM write_log WHERE id>? AND pair_id=? ORDER BY id').all(id, pair)) as unknown as WriteRow[];
  }
  latestWriteId(): number { return Number(this.db.prepare('SELECT coalesce(max(id), 0) AS id FROM write_log').get()!.id); }
  /** Write counts by provider, field and outcome since a time; no values. */
  writeSummary(since = 0): {provider: string | null; field: string; outcome: string; count: number}[] {
    return this.db.prepare('SELECT provider, field, outcome, count(*) AS count FROM write_log WHERE time>=? GROUP BY provider, field, outcome ORDER BY field, provider, outcome').all(since) as unknown as {provider: string | null; field: string; outcome: string; count: number}[];
  }
  /** A consistent copy through SQLite's online backup; safe while the engine runs. */
  async backup(destination: string): Promise<void> {
    await backup(this.db, destination);
    chmodSync(destination, 0o600);
  }
  recentWrites(limit = 20): WriteRow[] { return this.db.prepare('SELECT * FROM write_log ORDER BY id DESC LIMIT ?').all(limit) as unknown as WriteRow[]; }
  /** People and labels the engine ignores; one row per person or label, shown in status. */
  noteUnmapped(flow: string, kind: 'person' | 'label' | 'owner', provider: Provider, key: string, name: string): void {
    this.db.prepare('INSERT INTO unmapped VALUES (?, ?, ?, ?, ?) ON CONFLICT(flow, kind, provider, key) DO UPDATE SET name=excluded.name').run(flow, kind, provider, key, redactText(name));
  }
  unmapped(flow: string): {kind: string; provider: string; key: string; name: string}[] {
    return this.db.prepare('SELECT kind, provider, key, name FROM unmapped WHERE flow=? ORDER BY kind, provider, name').all(flow) as unknown as {kind: string; provider: string; key: string; name: string}[];
  }
  /** The status view; jiraUrl links each issue on jiraSite (config.jira.site), or is null without a site. */
  status(flow: string, jiraSite?: string): unknown {
    const site = jiraSite?.replace(/\/+$/, '');
    const pairs = this.db.prepare("SELECT p.*, d.issue_key, d.card_url, coalesce(e.established, 'created') AS established FROM pairs p LEFT JOIN pair_details d ON d.pair_id=p.id LEFT JOIN pair_evidence e ON e.pair_id=p.id WHERE p.flow=? ORDER BY p.id").all(flow).map(row => ({...row, jiraUrl: row.issue_key && site ? `${site}/browse/${row.issue_key}` : null, trelloUrl: row.card_url ?? null, copiedComments: this.commentLinks(Number(row.id)).length, commentOutcomes: this.commentIntents(Number(row.id)).filter(intent => ['rejected', 'not-copied'].includes(intent.status)).map(({origin_provider, origin_id, status, reason}) => ({origin_provider, origin_id, status, reason})), commentHold: (this.db.prepare("SELECT reason FROM held_fields WHERE field='comments' AND record_id IN (?, ?) LIMIT 1").get(row.card_id!, row.issue_id!) as {reason: string} | undefined)?.reason ?? null}));
    const suspendedPairs = this.db.prepare('SELECT s.* FROM suspended_pairs s JOIN pairs p ON p.id=s.pair_id WHERE p.flow=? ORDER BY s.pair_id').all(flow);
    return { requestCounters: this.requestCounters(new Date().toISOString().slice(0, 10)), enabledAt: this.cursor(flow, 'enabledAt') ?? null, intake: this.cursor(flow, 'intakeView') ?? {waiting: [], held: []}, writeLimit: {perCycle: 40, cappedCyclesInARow: this.cursor<number>(flow, 'cappedCycles') ?? 0, deferredLastCycle: Number(this.db.prepare("SELECT count(*) AS n FROM write_log WHERE flow=? AND outcome='deferred' AND cycle=?").get(flow, (this.cursor<{id: string}>(flow, 'lastCycle'))?.id ?? '')!.n)}, pause: this.pauseState(), pairCount: pairs.length, pairs, suspendedPairs, openIntents: this.intents(flow).filter(intent => !['complete', 'abandoned'].includes(intent.status)), skippedRecords: this.heldFields(), lastCycle: this.cursor(flow, 'lastCycle') ?? null, lastCompletedCycle: this.cursor(flow, 'lastCompletedCycle') ?? null, recentWrites: this.recentWrites().map(({old_value: _old, ...row}) => row), heldFields: this.heldFields(),
      unmappedPeople: this.unmapped(flow).filter(row => row.kind === 'person'), unmappedLabels: this.unmapped(flow).filter(row => row.kind === 'label'), unmappedOwnerOptions: this.unmapped(flow).filter(row => row.kind === 'owner') };
  }
}
