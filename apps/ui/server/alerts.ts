// VS5 health alerts: one generic JSON webhook. The configuration (<state>/ui-alerts.json) and the keys already
// reported (<state>/ui-alerts-state.json) are mode 600 files of the service user, written through a temporary
// sibling and a rename. A check every 60 seconds reports flow pauses, stale cycles or failed units, new holds and
// bursts of HTTP 429 or server errors once per condition, and once more when the condition clears. Deliveries are
// logged to the journal with the webhook's host name only; the URL itself is never returned or logged. The webhook
// can never be Jira or Trello: their hosts are refused when saving and again before every POST.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactText } from '../../sync/redact.ts';
import type { AlertConfigView, AlertDelivery, AlertTestResult, AlertTriggers, FlowSummary } from './api-types.ts';
import { BadRequest, discoverFlows, flowHolds, listFlows, type FlowSource } from './flows.ts';

export const ALERT_CONFIG_FILE = 'ui-alerts.json';
export const ALERT_STATE_FILE = 'ui-alerts-state.json';
export const ALERT_INTERVAL_MS = 60_000;
export const BURST_WINDOW_MS = 10 * 60_000;
/**
 * A hold counts as resolved only after it has been gone this long. The engine re-evaluates a hold by clearing and
 * setting it again, so a hold can be missing for one check and back on the next; that is no recovery and no new hold.
 */
export const HOLD_RECOVERY_MS = 10 * 60_000;
export const BURST_THRESHOLD = 5;
const DELIVERY_TIMEOUT_MS = 10_000;
const DEV_PUBLIC_URL = 'http://localhost:8787';
export const TRIGGERS = ['pause', 'stale', 'hold', 'rateLimit'] as const;
export type Trigger = typeof TRIGGERS[number];

export interface AlertConfig { enabled: boolean; webhookUrl: string; triggers: AlertTriggers }
const defaults = (): AlertConfig => ({enabled: false, webhookUrl: '', triggers: {pause: true, stale: true, hold: true, rateLimit: true}});
export interface AlertPayload {
  event: 'alert' | 'recovery' | 'test'; severity: 'info' | 'warning' | 'critical'; flow: string | null; trigger: string;
  summary: string; url: string; at: string;
  /** The summary with a prefix: Slack and Mattermost incoming webhooks show this field. */
  text: string;
}

const refusedHost = (host: string) => ['atlassian.net', 'trello.com'].some(domain => host === domain || host.endsWith(`.${domain}`));
const localOrLinkLocal = (host: string) => ['localhost', '[::1]', '::1', '0.0.0.0', '[::]', '::'].includes(host)
  || host.endsWith('.localhost') || /^127\./.test(host) || /^169\.254\./.test(host);
/** Why a webhook URL is refused, or null. http:// only for localhost, and only in development. */
export function webhookRefusal(raw: string, allowLocalHttp = false): string | null {
  if (!raw || raw.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(raw)) return 'The webhook URL must be one line of at most 2048 characters';
  let url: URL;
  try { url = new URL(raw); } catch { return 'The webhook URL is not a valid URL'; }
  if (url.username || url.password) return 'The webhook URL must not contain a username or password';
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (refusedHost(host)) return 'Alerts never go to Jira or Trello: use the webhook of a chat or notification service';
  if (url.protocol === 'https:') return !allowLocalHttp && localOrLinkLocal(host) ? 'The webhook URL must not point to a local or link-local address' : null;
  if (url.protocol === 'http:' && allowLocalHttp && ['localhost', '127.0.0.1', '[::1]'].includes(host)) return null;
  return allowLocalHttp ? 'The webhook URL must start with https:// (http:// only for localhost in development)' : 'The webhook URL must start with https://';
}
/** Origin and a placeholder: path and query often carry the hook's secret. */
export function maskWebhook(raw: string): string | null {
  if (!raw) return null;
  try { const url = new URL(raw); return url.pathname === '/' && !url.search ? url.origin : `${url.origin}/••••`; } catch { return '••••'; }
}
const hostOf = (raw: string) => { try { return new URL(raw).hostname; } catch { return 'invalid'; } };

/** Writes a mode 600 file through a temporary sibling and a rename. */
function writePrivate(file: string, value: unknown): void {
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    renameSync(temp, file);
  } catch (error) { rmSync(temp, {force: true}); throw error; }
}
function readJson(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

interface ActiveKey { trigger: Trigger; flow: string | null; since: string; /** Holds: when the hold was first seen missing. */ missingSince?: string }
interface Condition { key: string; trigger: Trigger; flow: string | null; summary: string; text?: string }
/** Per flow: the last counters (UTC day), the increments of the last 10 minutes and when sampling began. */
interface Samples { day: string; rateLimited: number; errors: number; at: number; since: number; events: {at: number; rateLimited: number; errors: number}[] }
/** A gap longer than this (alerts were off, or the check stalled) starts sampling afresh instead of one large increment. */
const SAMPLE_GAP_MS = 3 * ALERT_INTERVAL_MS;

export interface AlertOptions {
  /** Where ui-alerts.json and ui-alerts-state.json live: the engine's state directory. */
  dir: string;
  source: FlowSource;
  /** Development: http://localhost webhooks. */
  allowLocalHttp?: boolean;
  /** Base of the links in payloads (from instance.publicUrl; falls back to http://localhost:8787 only in development). */
  publicUrl?: string | null;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

export class AlertService {
  lastDelivery: AlertDelivery | null = null;
  private readonly samples = new Map<string, Samples>();
  private running: Promise<number> | null = null;
  constructor(private readonly options: AlertOptions) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private get configFile(): string { return join(this.options.dir, ALERT_CONFIG_FILE); }
  private get stateFile(): string { return join(this.options.dir, ALERT_STATE_FILE); }

  /** The saved configuration; a missing or malformed file is the default (disabled). */
  config(): AlertConfig {
    const raw = readJson(this.configFile) as Partial<AlertConfig> | null | undefined, config = defaults();
    if (!raw || typeof raw !== 'object') return config;
    if (typeof raw.enabled === 'boolean') config.enabled = raw.enabled;
    if (typeof raw.webhookUrl === 'string' && !webhookRefusal(raw.webhookUrl, this.options.allowLocalHttp)) config.webhookUrl = raw.webhookUrl;
    for (const trigger of TRIGGERS) if (typeof raw.triggers?.[trigger] === 'boolean') config.triggers[trigger] = raw.triggers[trigger];
    if (!config.webhookUrl) config.enabled = false;
    return config;
  }
  view(config = this.config()): AlertConfigView {
    return {enabled: config.enabled, webhookUrlMasked: maskWebhook(config.webhookUrl), hasWebhookUrl: !!config.webhookUrl, triggers: {...config.triggers}, lastDelivery: this.lastDelivery};
  }

  /** PUT: webhookUrl omitted keeps the saved one, "" clears it. Enabling starts afresh: every current condition is reported. */
  save(input: Record<string, unknown>): AlertConfigView {
    const unknown = Object.keys(input).filter(key => !['enabled', 'webhookUrl', 'triggers'].includes(key));
    if (unknown.length) throw new BadRequest('Only enabled, webhookUrl and triggers can be saved');
    const current = this.config(), next: AlertConfig = {...current, triggers: {...current.triggers}};
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw new BadRequest('enabled must be true or false');
      next.enabled = input.enabled;
    }
    if (input.webhookUrl !== undefined) {
      if (typeof input.webhookUrl !== 'string') throw new BadRequest('webhookUrl must be a string');
      const url = input.webhookUrl.trim();
      const refusal = url ? webhookRefusal(url, this.options.allowLocalHttp) : null;
      if (refusal) throw new BadRequest(refusal);
      next.webhookUrl = url;
    }
    if (input.triggers !== undefined) {
      const triggers = input.triggers as Record<string, unknown>;
      if (!triggers || typeof triggers !== 'object' || Array.isArray(triggers)) throw new BadRequest('triggers must be an object');
      for (const [key, value] of Object.entries(triggers)) {
        if (!(TRIGGERS as readonly string[]).includes(key) || typeof value !== 'boolean') throw new BadRequest(`triggers: ${TRIGGERS.join(', ')} with true or false only`);
        next.triggers[key as Trigger] = value;
      }
    }
    if (next.enabled && !next.webhookUrl) throw new BadRequest('Enter a webhook URL before enabling alerts');
    writePrivate(this.configFile, next);
    if (next.enabled && !current.enabled) rmSync(this.stateFile, {force: true});
    return this.view(next);
  }

  /** POST /alerts/test: one test payload to the saved URL. */
  async sendTest(operator: string | null): Promise<AlertTestResult> {
    const config = this.config();
    if (!config.webhookUrl) throw new BadRequest('Save a webhook URL first');
    const result = await this.deliver(config.webhookUrl, this.payload('test', 'test', null, `Test alert from JT Sync${operator ? ` (sent by ${operator})` : ''}`));
    return {ok: result.ok, status: result.status, ...(result.error ? {error: result.error} : {})};
  }

  /** The 60-second check; returns the number of payloads delivered. Runs once at a time. */
  tick(): Promise<number> {
    if (!this.running) this.running = this.evaluate().finally(() => { this.running = null; });
    return this.running;
  }
  /** Starts the periodic check; returns the stop function. The scheduler is injectable for tests. */
  start(schedule: (run: () => void, ms: number) => {unref?: () => void} = setInterval, cancel: (handle: never) => void = clearInterval as never): () => void {
    const handle = schedule(() => { void this.tick().catch(error => this.options.log?.(`alerts: check failed: ${redactText(error instanceof Error ? error.message : String(error))}`)); }, ALERT_INTERVAL_MS);
    handle.unref?.();
    return () => cancel(handle as never);
  }

  private payload(event: AlertPayload['event'], trigger: string, flow: string | null, summary: string, severity: AlertPayload['severity'] = 'info'): AlertPayload {
    const base = (this.options.publicUrl || (this.options.allowLocalHttp ? DEV_PUBLIC_URL : '')).replace(/\/+$/, '');
    const clean = redactText(summary.replace(/[\u0000-\u001f\u007f]+/g, ' ')).slice(0, 1000);
    const prefix = event === 'recovery' ? 'Recovered' : event === 'test' ? 'Test' : severity === 'critical' ? 'Critical' : 'Warning';
    const path = flow ? `/flows/${flow}` : '/';
    const url = base ? `${base}${path}` : path;
    // Chat tools show only the text: a flow's alert carries its URL when a public base URL is known.
    return {event, severity, flow, trigger, summary: clean, url, at: new Date(this.now()).toISOString(), text: `[JT Sync] ${prefix}: ${clean}${flow && event !== 'test' && base ? ` ${url}` : ''}`};
  }

  /** One POST, JSON, 10 s, no redirects; Jira and Trello hosts refused again. Logs the host name and the outcome. */
  private async deliver(url: string, payload: AlertPayload): Promise<{ok: boolean; status: number | null; error: string | null}> {
    const host = hostOf(url);
    let result: {ok: boolean; status: number | null; error: string | null};
    const refusal = webhookRefusal(url, this.options.allowLocalHttp);
    if (refusal) result = {ok: false, status: null, error: refusal};
    else {
      try {
        const response = await (this.options.fetch ?? fetch)(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
          redirect: 'error', signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS)});
        await response.body?.cancel().catch(() => {});
        result = {ok: response.ok, status: response.status, error: response.ok ? null : `The webhook answered HTTP ${response.status}`};
      } catch (error) {
        const name = (error as {name?: unknown})?.name;
        result = {ok: false, status: null, error: name === 'TimeoutError' || name === 'AbortError' ? `No answer within ${DELIVERY_TIMEOUT_MS / 1000} s` : 'No connection to the webhook (network, TLS or a redirect)'};
      }
    }
    this.lastDelivery = {at: new Date(this.now()).toISOString(), event: payload.event, trigger: payload.trigger, flow: payload.flow, ok: result.ok, status: result.status, error: result.error, host};
    this.options.log?.(`alert ${payload.event} ${payload.trigger} ${payload.flow ?? '-'} to ${host}: ${result.ok ? `delivered (HTTP ${result.status})` : `FAILED (${result.error})`}`);
    return result;
  }

  private loadState(): Record<string, ActiveKey> {
    const raw = readJson(this.stateFile) as {version?: unknown; active?: unknown} | null | undefined;
    if (!raw || raw.version !== 1 || !raw.active || typeof raw.active !== 'object') return {};
    return Object.fromEntries(Object.entries(raw.active as Record<string, ActiveKey>).filter(([, entry]) =>
      entry && (TRIGGERS as readonly string[]).includes(entry.trigger) && (entry.flow === null || typeof entry.flow === 'string')));
  }

  /** Increments of today's 429 and server error/timeout counters within the window; day rollover and resets start from 0. */
  private sample(flow: FlowSummary, now: number): {rateLimited: number; errors: number; covered: boolean} {
    const r = flow.requestsTodayUtc;
    const rateLimited = r.jira.rateLimited + r.trello.rateLimited, errors = r.jira.serverErrors + r.trello.serverErrors + r.jira.timeouts + r.trello.timeouts;
    const s = this.samples.get(flow.flow);
    if (!s || now - s.at > SAMPLE_GAP_MS) this.samples.set(flow.flow, {day: r.day, rateLimited, errors, at: now, since: now, events: []});
    else {
      // A new UTC day (or a counter reset) starts at 0: everything counted since is new.
      const reset = r.day !== s.day || rateLimited < s.rateLimited || errors < s.errors;
      const added = {at: now, rateLimited: reset ? rateLimited : rateLimited - s.rateLimited, errors: reset ? errors : errors - s.errors};
      if (added.rateLimited || added.errors) s.events.push(added);
      Object.assign(s, {day: r.day, rateLimited, errors, at: now});
      s.events = s.events.filter(event => now - event.at < BURST_WINDOW_MS);
    }
    const current = this.samples.get(flow.flow)!;
    return {rateLimited: current.events.reduce((sum, e) => sum + e.rateLimited, 0), errors: current.events.reduce((sum, e) => sum + e.errors, 0), covered: now - current.since >= BURST_WINDOW_MS};
  }

  private conditions(flows: FlowSummary[], now: number): {conditions: Map<string, Condition>; uncovered: Set<string>; uncoveredHolds: Set<string>} {
    const conditions = new Map<string, Condition>(), uncovered = new Set<string>(), uncoveredHolds = new Set<string>();
    const add = (condition: Condition) => { if (!conditions.has(condition.key)) conditions.set(condition.key, condition); };
    let readableCount = 0;
    for (const f of flows) {
      if (f.serviceState === 'failed') add({key: `stale:${f.flow}`, trigger: 'stale', flow: f.flow, summary: `Flow ${f.flow}: unit ${f.serviceUnit} failed`});
      else if (f.health === 'error') add({key: `stale:${f.flow}`, trigger: 'stale', flow: f.flow, summary: `Flow ${f.flow}: error (${f.error ?? 'the last cycle failed'})`});
      else if (f.health === 'stale') {
        const last = f.lastCycle ? Date.parse(f.lastCycle.finishedAt ?? f.lastCycle.startedAt) : NaN;
        const minutes = Number.isNaN(last) ? null : Math.round((now - last) / 60_000);
        add({key: `stale:${f.flow}`, trigger: 'stale', flow: f.flow, summary: `Flow ${f.flow}: no completed cycle ${minutes === null ? 'yet' : `for ${minutes} min`} (threshold ${Math.round(f.staleAfterMs / 60_000)} min)`});
      }
      if (f.error !== null) {
        // Unreadable config or state: never sample zeros as a counter reset and never treat unseen pauses/holds as resolved.
        uncovered.add(`pause:${f.flow}`);
        uncovered.add(`rateLimit:${f.flow}`);
        uncoveredHolds.add(f.flow);
        continue;
      }
      readableCount++;
      for (const pause of f.pause) {
        if (pause.scope === '*') add({key: 'pause:*', trigger: 'pause', flow: null, summary: `Global pause: writes stopped on every flow (${pause.reason ?? 'no reason given'})`});
        else add({key: `pause:${f.flow}`, trigger: 'pause', flow: f.flow, summary: `Flow ${f.flow} paused: ${pause.reason ?? 'no reason given'}`});
      }
      const burst = this.sample(f, now);
      if (burst.rateLimited >= BURST_THRESHOLD || burst.errors >= BURST_THRESHOLD)
        add({key: `rateLimit:${f.flow}`, trigger: 'rateLimit', flow: f.flow, summary: `Flow ${f.flow}: ${burst.rateLimited} HTTP 429 and ${burst.errors} server errors or timeouts in the last 10 minutes`});
      else if (!burst.covered) uncovered.add(`rateLimit:${f.flow}`);
    }
    if (flows.length > 0 && readableCount === 0) uncovered.add('pause:*');
    for (const found of discoverFlows(this.options.source)) {
      if (uncoveredHolds.has(found.flow)) continue;
      let holds: {key: string; text: string}[] = [];
      try { holds = flowHolds(found); } catch { uncoveredHolds.add(found.flow); continue; }
      for (const hold of holds) add({key: `hold:${found.flow}:${hold.key}`, trigger: 'hold', flow: found.flow, summary: '', text: hold.text});
    }
    return {conditions, uncovered, uncoveredHolds};
  }

  private async evaluate(): Promise<number> {
    const config = this.config();
    if (!config.enabled || !config.webhookUrl) return 0;
    const now = this.now();
    const flows = await listFlows({...this.options.source, now: () => now});
    const {conditions, uncovered, uncoveredHolds} = this.conditions(flows, now);
    const active = this.loadState();
    let changed = false, sent = 0;
    // A hold that is back was never resolved.
    for (const [key, entry] of Object.entries(active)) if (entry.missingSince && conditions.has(key)) { delete entry.missingSince; changed = true; }
    // Keys of a switched-off trigger are dropped without a recovery, so switching it on again reports afresh.
    for (const [key, entry] of Object.entries(active)) if (!config.triggers[entry.trigger]) { delete active[key]; changed = true; }
    const fresh = [...conditions.values()].filter(c => config.triggers[c.trigger] && !active[c.key]);
    // A burst key restored after a restart clears only once 10 minutes of samples exist; transient read errors never clear keys.
    const missing = Object.entries(active).filter(([key, entry]) => !conditions.has(key) && !uncovered.has(key)
      && !(entry.trigger === 'hold' && entry.flow !== null && uncoveredHolds.has(entry.flow)));
    // Holds wait HOLD_RECOVERY_MS before they count as resolved; everything else recovers at once.
    const cleared = missing.filter(([, entry]) => {
      if (entry.trigger !== 'hold') return true;
      if (!entry.missingSince) { entry.missingSince = new Date(now).toISOString(); changed = true; return false; }
      return now - Date.parse(entry.missingSince) >= HOLD_RECOVERY_MS;
    });
    const send = async (payload: AlertPayload, keys: string[], apply: (key: string) => void) => {
      if ((await this.deliver(config.webhookUrl, payload)).ok) { keys.forEach(apply); changed = true; sent++; }
    };
    const mark = (condition: Condition) => (key: string) => { active[key] = {trigger: condition.trigger, flow: condition.flow, since: new Date(now).toISOString()}; };
    // Holds: one payload per flow listing its new holds; everything else one payload per condition.
    const holdGroups = new Map<string, Condition[]>();
    for (const c of fresh) {
      if (c.trigger === 'hold') { holdGroups.set(c.flow!, [...holdGroups.get(c.flow!) ?? [], c]); continue; }
      await send(this.payload('alert', c.trigger, c.flow, c.summary, c.trigger === 'stale' ? 'critical' : 'warning'), [c.key], mark(c));
    }
    for (const [flow, list] of holdGroups) {
      const names = list.slice(0, 10).map(c => c.text).join('; ') + (list.length > 10 ? `; and ${list.length - 10} more` : '');
      await send(this.payload('alert', 'hold', flow, `Flow ${flow}: ${list.length} new ${list.length === 1 ? 'hold' : 'holds'}: ${names}`, 'warning'), list.map(c => c.key), mark(list[0]!));
    }
    const recovered = (key: string) => { delete active[key]; };
    const clearedHolds = new Map<string, string[]>();
    for (const [key, entry] of cleared) {
      if (entry.trigger === 'hold' && entry.flow) { clearedHolds.set(entry.flow, [...clearedHolds.get(entry.flow) ?? [], key]); continue; }
      const flow = entry.flow, gone = flow !== null && !flows.some(f => f.flow === flow);
      const summary = gone ? `Flow ${flow}: no longer configured` : entry.trigger === 'pause' ? (flow ? `Flow ${flow}: writes resumed` : 'Global pause lifted')
        : entry.trigger === 'stale' ? `Flow ${flow}: healthy again` : `Flow ${flow}: no rate-limit or error burst in the last 10 minutes`;
      await send(this.payload('recovery', entry.trigger, flow, summary), [key], recovered);
    }
    for (const [flow, keys] of clearedHolds)
      await send(this.payload('recovery', 'hold', flow, `Flow ${flow}: ${keys.length} ${keys.length === 1 ? 'hold' : 'holds'} resolved`), keys, recovered);
    if (changed) writePrivate(this.stateFile, {version: 1, active});
    return sent;
  }
}
