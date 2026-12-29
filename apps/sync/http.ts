import { setTimeout as delay } from 'node:timers/promises';
import { normalizeJiraSite, validJiraSite } from './config.ts';
import type { Provider, RequestCounters } from './store.ts';
import { assertMutationPermit, type MutationPermit } from './gate.ts';

export type Fetch = typeof fetch;
export interface ReadFailure {provider: Provider; route: string; status: number | null; attempt: number; retrying: boolean}
export interface RateLimitEvent {provider: Provider; waitMs: number}
export interface HttpPacerOptions {
  minSpacingMs?: number;
  tokenMinFloor?: number;
  /** Test-only: charge exact `requests * minSpacingMs` per reservation instead of production's extra `(requests - 1) * minSpacingMs` lead gap. */
  exactWriteSlots?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}
/** Shared per-provider request pacer and backoff state. Default production spacing matches main (500 / 1,500 / 2,500 ms). */
export class HttpPacer {
  private slot: Promise<void> = Promise.resolve();
  private nextAt = 0;
  blockedUntil = 0;
  tokenWindowUntil = 0;
  readonly minSpacingMs: number;
  readonly tokenMinFloor: number;
  readonly exactWriteSlots: boolean;
  private readonly now: () => number;
  private readonly defaultSleep: (ms: number) => Promise<void>;

  constructor(options: HttpPacerOptions = {}) {
    this.minSpacingMs = options.minSpacingMs ?? 500;
    this.tokenMinFloor = options.tokenMinFloor ?? 20;
    this.exactWriteSlots = options.exactWriteSlots ?? false;
    this.now = options.now ?? Date.now;
    this.defaultSleep = options.sleep ?? (async ms => { await delay(ms); });
  }

  async reserve(requests = 1, sleep = this.defaultSleep): Promise<void> {
    const lead = this.exactWriteSlots ? 0 : (requests - 1) * this.minSpacingMs;
    const turn = this.slot.then(async () => {
      while (true) {
        const wait = Math.max(0, this.nextAt + lead - this.now(), this.blockedUntil - this.now(), this.tokenWindowUntil - this.now());
        if (!wait) break;
        await sleep(wait); // A concurrent 429 may extend the deadline while asleep.
      }
      this.nextAt = this.now() + requests * this.minSpacingMs;
    });
    this.slot = turn.catch(() => {});
    await turn;
  }

  extendBlock(until: number): void { this.blockedUntil = Math.max(this.blockedUntil, until); }
  extendTokenWindow(until: number): void { this.tokenWindowUntil = Math.max(this.tokenWindowUntil, until); }
  isBlocked(now = this.now()): boolean { return this.blockedUntil > now; }
}

/** Awaits every parallel read before rethrowing the first rejection so no sibling request outlives its caller. */
export async function settleAll<T extends readonly unknown[] | []>(promises: T): Promise<{-readonly [P in keyof T]: Awaited<T[P]>}> {
  const results = await Promise.allSettled(promises) as PromiseSettledResult<unknown>[];
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return results.map(result => (result as PromiseFulfilledResult<unknown>).value) as {-readonly [P in keyof T]: Awaited<T[P]>};
}

export interface HttpOptions {
  fetch?: Fetch;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minSpacingMs?: number;
  tokenMinFloor?: number;
  pacer?: HttpPacer;
  onReadFailure?: (failure: ReadFailure) => void;
  onRateLimit?: (event: RateLimitEvent) => void;
  /** Adoption planning: every request other than a plain GET read is refused before it reaches the network. */
  readOnly?: boolean;
  /** The Jira Cloud site (config.jira.site); required for a Jira transport, which sends to this origin only. */
  jiraSite?: string;
}
export class ProviderError extends Error {
  constructor(readonly provider: Provider, readonly status: number | null, message: string, readonly transientReadFailure = false) {
    super(`${provider}: ${message}${status === null ? '' : ` (HTTP ${status})`}`);
  }
}

export function retryAfter(value: string | null, now = Date.now()): number {
  if (value === null) return 1000;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? 1000 : Math.max(0, date - now);
}

/** The origin of a Jira site: https, a host, no credentials, path, query or fragment. Anything else is refused at construction. */
function jiraOrigin(site: string | undefined): string {
  if (!validJiraSite(site)) throw new Error('A Jira transport needs a valid Jira site (https origin)');
  return normalizeJiraSite(site);
}

// Never include provider URLs, response bodies, headers or fetch errors in errors.
// Trello credentials exist only inside this transport's private URL builder.
export class Http {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pacer: HttpPacer;
  private readonly pendingCounters = new Map<string, RequestCounters>();
  private readonly origin: string;
  clockOffsetMs?: number; // Provider Date header relative to the receiving clock, never credentials.
  /** The provider's current time from its last Date header, on this transport's own clock; undefined before any answer. */
  providerNow(): number | undefined { return this.clockOffsetMs === undefined ? undefined : this.now() + this.clockOffsetMs; }
  private get blockedUntil(): number { return this.pacer.blockedUntil; }
  private set blockedUntil(value: number) { this.pacer.blockedUntil = value; }
  private get tokenWindowUntil(): number { return this.pacer.tokenWindowUntil; }
  private set tokenWindowUntil(value: number) { this.pacer.tokenWindowUntil = value; }

  constructor(readonly provider: Provider, private readonly auth: {email: string; token: string} | {key: string; token: string}, private readonly options: HttpOptions = {}) {
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (async ms => { await delay(ms, undefined, {signal: options.signal}); });
    this.pacer = options.pacer ?? new HttpPacer({minSpacingMs: options.minSpacingMs, tokenMinFloor: options.tokenMinFloor, now: this.now, sleep: this.sleep});
    this.origin = provider === 'jira' ? jiraOrigin(options.jiraSite) : 'https://api.trello.com';
  }

  private async rateSlot(requests = 1): Promise<void> {
    await this.pacer.reserve(requests, this.sleep);
  }

  private counters(): RequestCounters {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    let row = this.pendingCounters.get(day);
    if (!row) this.pendingCounters.set(day, row = {provider: this.provider, day, requestsSent: 0, rateLimited: 0, failedConnections: 0, timeouts: 0, serverErrors: 0, readRetries: 0, tokenRemainingMin: null, tokenMax: null});
    return row;
  }
  flushCounters(write: (rows: RequestCounters[]) => void): void {
    if (!this.pendingCounters.size) return;
    write([...this.pendingCounters.values()]);
    this.pendingCounters.clear();
  }
  private failedConnection(error: unknown, timedOut = false): void {
    if (this.options.signal?.aborted) return;
    const timeout = timedOut || (error instanceof DOMException && ['TimeoutError', 'AbortError'].includes(error.name));
    this.counters()[timeout ? 'timeouts' : 'failedConnections']++;
  }

  private url(route: string): URL {
    const origin = this.origin;
    if (!route.startsWith('/') || route.startsWith('//')) throw new Error('Invalid provider route');
    const url = new URL(route, origin);
    if (url.origin !== origin || !(this.provider === 'jira' ? url.pathname.startsWith('/rest/api/3/') : url.pathname.startsWith('/1/'))) throw new Error('Invalid provider route');
    if ('key' in this.auth) {
      url.searchParams.set('key', this.auth.key);
      url.searchParams.set('token', this.auth.token);
    }
    return url;
  }

  private refuseWrite(): void { if (this.options.readOnly) throw new ProviderError(this.provider, null, 'read-only transport refuses every write'); }
  async reserve(permit: MutationPermit, requests = 2): Promise<void> { this.refuseWrite(); assertMutationPermit(permit); await this.rateSlot(requests); }
  async scopeRead<T>(permit: MutationPermit, route: string): Promise<T> {
    this.refuseWrite();
    assertMutationPermit(permit);
    if (this.blockedUntil > this.now()) throw new ProviderError(this.provider, 429, 'backoff extended; retry later');
    return this.decode<T>(await this.#send('GET', route));
  }
  async dispatch(permit: MutationPermit, method: 'POST' | 'PUT' | 'DELETE', route: string, body: unknown, beforeSend: () => void): Promise<Response> {
    this.refuseWrite();
    assertMutationPermit(permit);
    if (this.blockedUntil > this.now()) throw new ProviderError(this.provider, 429, 'backoff extended; retry later');
    return this.#send(method, route, body, beforeSend);
  }

  async #send(method: 'GET' | 'POST' | 'PUT' | 'DELETE', route: string, body?: unknown, beforeSend?: () => void): Promise<Response> {
    if (method !== 'GET' || body !== undefined || beforeSend) this.refuseWrite();
    this.options.signal?.throwIfAborted();
    beforeSend?.();
    const headers: Record<string, string> = {Accept: 'application/json'};
    if ('email' in this.auth) headers.Authorization = `Basic ${Buffer.from(`${this.auth.email}:${this.auth.token}`).toString('base64')}`;
    // Jira answers in the account's language (status names such as "Fertig") unless English is forced; the engine works with ids.
    if (this.provider === 'jira') Object.assign(headers, {'Accept-Language': 'en', 'X-Force-Accept-Language': 'true'});
    if (body instanceof FormData && this.provider === 'jira') headers['X-Atlassian-Token'] = 'no-check';
    else if (body !== undefined && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
    const timeout = AbortSignal.timeout(30_000);
    let sent = false;
    try {
      const url = this.url(route);
      this.counters().requestsSent++; sent = true;
      const response = await this.fetchFn(url, {
        method, headers, body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body), redirect: 'error',
        signal: AbortSignal.any([timeout, ...(this.options.signal ? [this.options.signal] : [])])
      });
      const counters = this.counters();
      if (response.status === 429) counters.rateLimited++;
      if (response.status >= 500) counters.serverErrors++;
      if (this.provider === 'trello') {
        const remaining = response.headers.get('x-rate-limit-api-token-remaining'), max = response.headers.get('x-rate-limit-api-token-max');
        if (/^\d+$/.test(remaining ?? '')) {
          const value = Number(remaining);
          counters.tokenRemainingMin = Math.min(counters.tokenRemainingMin ?? value, value);
          if (value < this.pacer.tokenMinFloor) this.pacer.extendTokenWindow(this.now() + 10_000);
        }
        if (/^\d+$/.test(max ?? '')) counters.tokenMax = Number(max);
      }
      const date = Date.parse(response.headers.get('date') ?? '');
      if (Number.isFinite(date)) this.clockOffsetMs = date - this.now();
      if (response.status === 429) {
        const waitMs = retryAfter(response.headers.get('retry-after'), this.now());
        this.pacer.extendBlock(this.now() + waitMs);
        this.options.onRateLimit?.({provider: this.provider, waitMs});
      }
      return response;
    } catch (error) {
      if (sent) this.failedConnection(error, timeout.aborted);
      throw new ProviderError(this.provider, null, 'request failed; outcome may be unknown');
    }
  }

  async read<T>(route: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await this.rateSlot();
      try {
        const response = await this.#send('GET', route);
        if ([502, 503, 504].includes(response.status) && response.headers.has('retry-after')) this.pacer.extendBlock(this.now() + retryAfter(response.headers.get('retry-after'), this.now()));
        return await this.decode<T>(response);
      } catch (error) {
        if (!(error instanceof ProviderError) || this.options.signal?.aborted || (!error.transientReadFailure && error.status !== null && ![429, 502, 503, 504].includes(error.status))) throw error;
        const retrying = attempt < 2;
        // Only a path leaves the transport. Trello authentication stays private.
        this.options.onReadFailure?.({provider: this.provider, route: new URL(route, 'https://invalid.local').pathname, status: error.status, attempt: attempt + 1, retrying});
        if (!retrying) throw error;
        this.counters().readRetries++;
        await this.sleep(attempt === 0 ? 1000 : 3000);
      }
    }
  }

  async decode<T>(response: Response): Promise<T> {
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProviderError(this.provider, response.status, 'provider rejected request');
    }
    if (response.status === 204) return undefined as T;
    try { return await response.json() as T; }
    catch (error) {
      const transient = error instanceof TypeError || (error instanceof DOMException && ['TimeoutError', 'AbortError'].includes(error.name));
      if (transient) this.failedConnection(error);
      throw new ProviderError(this.provider, response.status, 'invalid JSON response', transient);
    }
  }
}
