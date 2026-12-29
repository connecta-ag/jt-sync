// Request handler of the UI server: GET /api/v1/* JSON, instance config, built-in/proxy auth, VS2 controls (POST,
// CSRF guarded), VS3 configuration editor (validate POST, apply PUT, live discovery GET behind the same origin guard),
// VS4 onboarding, VS5 credentials and alerts, and the built SPA.
import { rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { redactText } from '../../sync/redact.ts';
import { version } from '../../sync/version.ts';
import type { AlertService } from './alerts.ts';
import type { ActivateRequest, HealthResponse, InstanceResponse, JobAccepted, JobAction, MeResponse, RuntimeMode } from './api-types.ts';
import { authenticateRequest, BASIC_REALM, type AuthConfig } from './auth.ts';
import { checkVersion, configResponse, mergeConfig, readInstalled, validation } from './config-edit.ts';
import { Conflict, pauseFlow, resumeFlow, setGlobalPause, signOutOf } from './control.ts';
import { credentialChange, listCredentials, SHARED_TARGET, testCredentials, useSharedProviders } from './credentials.ts';
import { CREDENTIAL_FILES, readCredentialFile, sharedCredentialDir } from './fingerprint.ts';
import { credentialReader, DiscoveryError, discoveryKinds, type DiscoveryKind, type Fetch, type ReaderFactory } from './discovery.ts';
import { adoptionState, approvedOf, BadRequest, discoverFlows, findFlow, flowDetail, flowPairs, flowWrites, instanceSite, isFlowBreaker, isRegisteredDraft, listFlows, pairReactivation, resolveInstance, unitState, validFlowName, type Discovered, type FlowSource } from './flows.ts';
import { InstanceConfigError, loadInstanceConfig, validateInstanceConfig, writeInstanceConfig, type InstanceConfig, type InstanceLockedByEnv } from './instance.ts';
import { JobConflict, MAX_ACTION_LINE, type ActionRequest, type JobStore } from './jobs.ts';
import { adoptablePairCount, activationConfig, draftResume, dryRunSummary, isOnboardingDraft, onboardingSources, planOf, prepareRequest, propose, stateUse } from './onboarding.ts';

export interface UiOptions extends FlowSource {
  /** The built web app (index.html and assets/). */
  webDir: string;
  startedAt?: number;
  log?: (line: string) => void;
  /** Host actions (start, stop, reactivate); without it those routes answer 503. */
  jobs?: JobStore;
  /** Accepted Origin values of mutating requests; overrides instance.publicUrl when provided. */
  origins?: string[];
  /** Development: also accept http://localhost, http://127.0.0.1 and http://[::1] on any port. */
  allowLocalOrigins?: boolean;
  /** Built-in Basic Auth, reverse-proxy mode, or none (default: none). */
  auth?: AuthConfig;
  /** Which InstanceConfig fields were locked by environment variables (for GET /api/v1/instance). */
  instanceLockedByEnv?: InstanceLockedByEnv;
  /** VS3 discovery: GET-only provider reads of one flow; default its credential files over the network. */
  discovery?: ReaderFactory;
  /** VS5 whoami checks of credentials (wrapped in the GET-only guard); default the global fetch. */
  providerFetch?: Fetch;
  /** VS5 health alerts; without it the alert routes answer 503. */
  alerts?: AlertService;
  /** How flows run: the built-in supervisor or systemd units (default systemd). */
  runtimeMode?: RuntimeMode;
}
const MAX_BODY = 16 * 1024;
/** Configuration requests: nginx client_max_body_size 256k. */
const CONFIG_MAX_BODY = 256 * 1024;
const UNLOCKED_ENV: InstanceLockedByEnv = {
  jiraSite: false, publicUrl: false, defaultTimeZone: false,
  footerMarker: false, acceptedFooterMarkers: false, operatorHeader: false
};

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.map': 'application/json; charset=utf-8'
};
const security = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
};

function send(req: IncomingMessage, res: ServerResponse, status: number, body: string | Buffer, headers: Record<string, string>): void {
  const unreadBody = !req.readableEnded && (req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined);
  res.writeHead(status, {...security, ...headers, ...(unreadBody ? {Connection: 'close'} : {}), 'Content-Length': String(Buffer.byteLength(body))});
  res.end(req.method === 'HEAD' ? undefined : body);
}
const json = (req: IncomingMessage, res: ServerResponse, status: number, value: unknown, extra: Record<string, string> = {}) =>
  send(req, res, status, JSON.stringify(value), {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra});
const fail = (req: IncomingMessage, res: ServerResponse, status: number, code: string, message: string, extra: Record<string, string> = {}) =>
  json(req, res, status, {error: {code, message: redactText(message)}}, extra);

/**
 * CSRF guard of every mutating request: JSON only (a cross-site form cannot send it without a CORS preflight, which
 * this server never answers), Origin, when sent, must be ours, and Sec-Fetch-Site, when sent, same-origin or none.
 */
export function csrfRefusal(req: IncomingMessage, options: Pick<UiOptions, 'origins' | 'allowLocalOrigins' | 'instance' | 'auth'>): string | null {
  const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/json') return 'Content-Type must be application/json';
  return originRefusal(req, options);
}
/** The origin half of the guard; also protects the provider-reading discovery GETs (request budget). */
export function originRefusal(req: IncomingMessage, options: Pick<UiOptions, 'origins' | 'allowLocalOrigins' | 'instance' | 'auth'>): string | null {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const allowed = options.origins ?? (options.instance?.publicUrl ? [options.instance.publicUrl] : []);
    const local = !!options.allowLocalOrigins && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(origin);
    const host = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
    const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim().toLowerCase();
    const sameProxyHost = options.auth?.mode === 'proxy' && allowed.length === 0 && !!host && proto === 'https' && origin.toLowerCase() === `https://${host.toLowerCase()}`;
    if (!allowed.includes(origin) && !local && !sameProxyHost) return 'Origin not allowed';
  }
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return 'Cross-site request refused';
  return null;
}

async function body(req: IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new BadRequest(`Request body larger than ${limit / 1024} KiB`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new BadRequest('Request body is not valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequest('Request body must be a JSON object');
  return value as Record<string, unknown>;
}

interface RequestContext {
  options: UiOptions;
  operator: string | null;
  lockedByEnv: InstanceLockedByEnv;
}

/** POST /api/v1/...: pause and resume (synchronous), host actions (202 with a job id). */
async function mutate(req: IncomingMessage, res: ServerResponse, parts: string[], ctx: RequestContext): Promise<void> {
  const { options, operator } = ctx;
  const refusal = csrfRefusal(req, options);
  if (refusal) return fail(req, res, 403, 'csrf', refusal);
  if (parts.length === 4 && parts[0] === 'flows' && parts[2] === 'config' && parts[3] === 'validate' && validFlowName(parts[1]!)) {
    return configChange(req, res, parts[1]!, ctx, 'validate');
  }
  const input = await body(req);
  if (parts.length === 1 && (parts[0] === 'pause-all' || parts[0] === 'resume-all')) {
    const paused = parts[0] === 'pause-all';
    const result = setGlobalPause(options, paused, input.reason, operator);
    options.log?.(`${paused ? 'pause-all' : 'resume-all'} by ${operator ?? 'unknown'}: ${result.results.map(r => `${r.flow} ${r.ok ? (r.skipped ? 'skipped' : 'ok') : 'FAILED'}`).join(', ')}`);
    return json(req, res, 200, result);
  }
  if (parts[0] !== 'flows' || !parts[1] || !validFlowName(parts[1])) return fail(req, res, 404, 'not_found', 'Unknown API route');
  const flow = parts[1];
  if (parts.length === 3 && parts[2] === 'remove') return removeFlow(req, res, flow, input, operator, options);
  if (parts.length === 3 && parts[2] === 'complete-adoption') return completeAdoption(req, res, flow, operator, options);
  if (parts.length === 3 && (parts[2] === 'pause' || parts[2] === 'resume')) {
    const result = parts[2] === 'pause' ? pauseFlow(options, flow, input.reason, operator) : resumeFlow(options, flow);
    if (!result) return fail(req, res, 404, 'flow_not_found', 'No such flow');
    options.log?.(`${parts[2]} ${flow} by ${operator ?? 'unknown'}`);
    return json(req, res, 200, result);
  }
  let action: JobAction, pairId: number | undefined;
  if (parts.length === 3 && (parts[2] === 'start' || parts[2] === 'stop')) action = parts[2];
  else if (parts.length === 5 && parts[2] === 'pairs' && parts[4] === 'reactivate') {
    if (!/^[1-9][0-9]{0,8}$/.test(parts[3]!)) throw new BadRequest('pairId must be an integer from 1 to 999999999');
    action = 'reactivate'; pairId = Number(parts[3]);
  } else return fail(req, res, 404, 'not_found', 'Unknown API route');
  if (!findFlow(options, flow)) return fail(req, res, 404, 'flow_not_found', 'No such flow');
  if (action === 'start' && isOnboardingDraft(options, flow)) {
    return fail(req, res, 409, 'draft_not_activated', 'Complete activation in the onboarding wizard before starting this draft');
  }
  if (pairId !== undefined) {
    const check = pairReactivation(options, flow, pairId)!;
    if (!check.reactivable) return fail(req, res, 409, 'not_reactivable', check.reactivateNote ?? 'This pair cannot be reactivated');
  }
  if (!options.jobs) return fail(req, res, 503, 'actions_unavailable', 'Host actions are not available on this server');
  const job = options.jobs.start({action, flow, operator, ...(pairId ? {pairId} : {})});
  const accepted: JobAccepted = {jobId: job.id, job};
  return json(req, res, 202, accepted);
}

/** VS3: POST .../config/validate answers the validation and diff; PUT .../config also starts the update-config job. */
async function configChange(req: IncomingMessage, res: ServerResponse, flow: string, ctx: RequestContext, mode: 'validate' | 'apply'): Promise<void> {
  const { options, operator } = ctx;
  const installed = readInstalled(options, flow);
  if (!installed) return fail(req, res, 404, 'flow_not_found', 'No such flow');
  const input = await body(req, CONFIG_MAX_BODY);
  checkVersion(installed, input.version);
  const merged = mergeConfig(installed.raw, input.config, options.instance!.defaultTimeZone);
  const serviceState = (await unitState(options, installed.found.unit)).state;
  const result = validation(installed, merged, serviceState, approvedOf(options));
  if (mode === 'validate') return json(req, res, 200, result);
  if (!result.valid) return json(req, res, 400, {error: {code: 'invalid_config', message: result.errors.map(e => e.message).join('; '), details: result.errors}});
  if (!result.changed) return fail(req, res, 400, 'no_changes', 'Nothing to apply: the edited configuration equals the installed one');
  if (!options.jobs) return fail(req, res, 503, 'actions_unavailable', 'Host actions are not available on this server');
  const configJson = JSON.stringify(merged);
  if (Buffer.byteLength(JSON.stringify({action: 'update-config', flow, operator: operator ?? 'unknown', configJson})) > MAX_ACTION_LINE)
    return fail(req, res, 413, 'too_large', 'The configuration is larger than the root helper accepts (256 KiB)');
  const job = options.jobs.start({action: 'update-config', flow, operator, configJson});
  options.log?.(`update-config ${flow} by ${operator ?? 'unknown'}: ${result.diff.summary.length} changes`);
  const accepted: JobAccepted = {jobId: job.id, job};
  return json(req, res, 202, accepted);
}

/** Starts one host job and answers 202; refuses a line larger than the root helper reads. */
function startJob(req: IncomingMessage, res: ServerResponse, options: UiOptions, request: Omit<ActionRequest, 'operator'> & {operator: string | null}): void {
  if (!options.jobs) return fail(req, res, 503, 'actions_unavailable', 'Host actions are not available on this server');
  if (Buffer.byteLength(JSON.stringify({...request, operator: request.operator ?? 'unknown'})) > MAX_ACTION_LINE)
    return fail(req, res, 413, 'too_large', 'The configuration is larger than the root helper accepts (256 KiB)');
  const job = options.jobs.start(request);
  options.log?.(`${request.action} ${request.flow} by ${request.operator ?? 'unknown'}`);
  const accepted: JobAccepted = {jobId: job.id, job};
  return json(req, res, 202, accepted);
}
const discoveryFailure = (req: IncomingMessage, res: ServerResponse, options: UiOptions, what: string, error: unknown) => {
  if (error instanceof DiscoveryError) {
    options.log?.(`${what}: ${redactText(error.message)}`);
    const status = error.code === 'instance_not_configured' ? 409 : error.code === 'credentials_unavailable' ? 503 : 502;
    return fail(req, res, status, error.code, error.message);
  }
  throw error;
};

/**
 * POST /api/v1/flows/:flow/complete-adoption: an adopted flow with its plan, not under the global pause or a pause
 * other than the flow breaker's. The supervisor / root helper checks all of it again under its lock.
 */
function completeAdoption(req: IncomingMessage, res: ServerResponse, flow: string, operator: string | null, options: UiOptions): void {
  const found = findFlow(options, flow);
  if (!found) return fail(req, res, 404, 'flow_not_found', 'No such flow');
  const refused = adoptionRefusal(found);
  if (refused) return fail(req, res, 409, refused.code, refused.message);
  return startJob(req, res, options, {action: 'complete-adoption', flow, operator});
}
/** The flow detail with whether Complete adoption would run now (an unreadable state: no). */
function withAdoption<T extends {completeAdoption: boolean}>(options: UiOptions, flow: string, detail: T | undefined): T | undefined {
  if (!detail) return detail;
  const found = findFlow(options, flow);
  try { detail.completeAdoption = !!found && !adoptionRefusal(found); } catch { detail.completeAdoption = false; }
  return detail;
}
/** Why complete-adoption would be refused for this flow now; null when it would run (FlowDetail.completeAdoption). */
function adoptionRefusal(found: Discovered): {code: string; message: string} | null {
  if (!planOf(found)) return {code: 'no_plan', message: 'This flow has no adoption plan: it goes live through the onboarding wizard'};
  const state = adoptionState(found);
  if (!state || (!state.adopted && !state.waiting)) return {code: 'not_adopted', message: 'This flow was never adopted: it goes live through the onboarding wizard'};
  if (state.globalPause) return {code: 'paused', message: 'The global pause is set: lift it with Resume all first'};
  if (state.flowPause && !isFlowBreaker(state.flowPause))
    return {code: 'paused', message: `The flow is paused (${state.flowPause}); only a flow breaker pause is lifted by Complete adoption. Check the cause and resume the flow first`};
  return null;
}

/** VS4: POST /api/v1/flows/:flow/remove (typed name confirmation; stopped flows only). */
async function removeFlow(req: IncomingMessage, res: ServerResponse, flow: string, input: Record<string, unknown>, operator: string | null, options: UiOptions): Promise<void> {
  if (input.confirmFlow !== flow) return fail(req, res, 400, 'confirmation_mismatch', `Type the flow name ${flow} to confirm the removal`);
  const found = findFlow(options, flow);
  if (!found) return fail(req, res, 404, 'flow_not_found', 'No such flow');
  const unit = await unitState(options, found.unit);
  if (unit.state === 'active' || unit.enabled) return fail(req, res, 409, 'flow_running', 'Stop the flow before removing it');
  return startJob(req, res, options, {action: 'remove-flow', flow, operator});
}

/**
 * Why a flow is no draft the wizard may continue or discard: not registered by the wizard, it has run, or its unit
 * runs or is enabled. Null for a stopped, never-started draft. The supervisor / root helper checks again under lock.
 */
async function draftRefusal(found: Discovered, options: UiOptions, registered = isRegisteredDraft(found)): Promise<{code: string; message: string} | null> {
  if (!registered) return {code: 'not_a_draft', message: `Flow ${found.flow} is not a draft of the onboarding wizard`};
  const use = stateUse(found);
  if (use.started) return {code: 'not_a_draft', message: `Flow ${found.flow} has run (${use.cycles} completed cycles, ${use.pairs} pairs): remove it from its settings page instead`};
  const unit = await unitState(options, found.unit);
  if (unit.state === 'active' || unit.enabled) return {code: 'flow_running', message: 'The flow runs or is enabled'};
  return null;
}

/** VS4 onboarding: GET sources and dry-run summaries, POST propose (reads only) and the three host jobs. */
async function onboarding(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL, ctx: RequestContext): Promise<void> {
  const { options, operator } = ctx;
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (parts.length === 2 && parts[1] === 'sources') {
      const refusal = originRefusal(req, options);
      if (refusal) return fail(req, res, 403, 'csrf', refusal);
      try { return json(req, res, 200, await onboardingSources(options, url.searchParams.get('credentialSource'))); }
      catch (error) { return discoveryFailure(req, res, options, 'onboarding sources', error); }
    }
    if (parts.length === 3 && parts[1] === 'dry-run') {
      const found = validFlowName(parts[2]!) ? findFlow(options, parts[2]!) : undefined;
      if (!found) return fail(req, res, 404, 'flow_not_found', 'No such flow');
      const summary = dryRunSummary(found);
      return summary ? json(req, res, 200, summary) : fail(req, res, 404, 'no_plan', 'No adoption plan for this flow yet: run the dry run');
    }
    if (parts.length === 3 && parts[1] === 'draft') {
      const found = validFlowName(parts[2]!) ? findFlow(options, parts[2]!) : undefined;
      if (!found) return fail(req, res, 404, 'flow_not_found', 'No such flow');
      const refusal = await draftRefusal(found, options);
      if (refusal) return fail(req, res, 409, refusal.code, refusal.message);
      return json(req, res, 200, draftResume(options, found as Parameters<typeof draftResume>[1]));
    }
    return fail(req, res, 404, 'not_found', 'Unknown API route');
  }
  if (req.method !== 'POST') { res.setHeader('Allow', 'GET, HEAD, POST'); return fail(req, res, 405, 'method_not_allowed', 'Method not allowed'); }
  const refusal = csrfRefusal(req, options);
  if (refusal) return fail(req, res, 403, 'csrf', refusal);
  const input = await body(req, CONFIG_MAX_BODY);
  const route = parts.slice(1).join('/');
  if (route === 'propose') {
    try { return json(req, res, 200, await propose(options, input)); }
    catch (error) { return discoveryFailure(req, res, options, 'onboarding propose', error); }
  }
  if (route === 'prepare-dry-run') {
    const {identity, candidate, result} = prepareRequest(options, input);
    if (!result.valid) return json(req, res, 400, {error: {code: 'invalid_config', message: result.errors.map(e => e.message).join('; '), details: result.errors}});
    return startJob(req, res, options, {action: 'prepare-dry-run', flow: identity.flowName, operator, configJson: JSON.stringify(candidate),
      label: identity.label, credentialSource: identity.credentialSource});
  }
  if (route === 'activate') {
    const a = input as Partial<ActivateRequest>;
    if (typeof a.flow !== 'string' || !validFlowName(a.flow)) throw new BadRequest('flow must be a valid flow name');
    if (typeof a.planSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a.planSha256)) throw new BadRequest('planSha256 of the reviewed dry run is required');
    if (a.priorSyncOffConfirmed !== undefined && typeof a.priorSyncOffConfirmed !== 'boolean') {
      return fail(req, res, 400, 'prior_sync_not_confirmed', 'priorSyncOffConfirmed must be true or false');
    }
    const found = findFlow(options, a.flow);
    if (!found) return fail(req, res, 404, 'flow_not_found', 'No such flow');
    const plan = planOf(found);
    if (!plan) return fail(req, res, 409, 'no_plan', 'No adoption plan for this flow: run the dry run first');
    if (plan.sha !== a.planSha256) return fail(req, res, 409, 'plan_changed', 'The adoption plan changed since you reviewed it: run the dry run again and review the new result');
    const unit = await unitState(options, found.unit);
    if (unit.state === 'active' || unit.enabled) return fail(req, res, 409, 'flow_running', 'The flow runs or is enabled; only a stopped draft is activated');
    const installed = readInstalled(options, a.flow)!;
    const configJson = activationConfig(options, installed, a.adoptionOptions);
    const manualPairs = a.adoptionOptions?.manualPairs ?? installed.raw.adoption?.manualPairs ?? [];
    const adoptable = adoptablePairCount(plan.bytes, manualPairs.length);
    if (adoptable > 0 && a.priorSyncOffConfirmed !== true) {
      return fail(req, res, 400, 'prior_sync_not_confirmed', 'Confirm that any previous sync tool for this board is switched off');
    }
    return startJob(req, res, options, {
      action: 'activate-flow', flow: a.flow, operator, planSha256: a.planSha256,
      ...(a.priorSyncOffConfirmed === true ? {priorSyncOffConfirmed: true} : {}),
      ...(configJson ? {configJson} : {})
    });
  }
  if (route === 'cancel') {
    const flow = input.flow;
    if (typeof flow !== 'string' || !validFlowName(flow)) throw new BadRequest('flow must be a valid flow name');
    let registered = false;
    try { registered = approvedOf(options).some(entry => entry.flow === flow && 'approvedAt' in entry); } catch { /* refused below */ }
    if (!registered) return fail(req, res, 409, 'not_a_draft', `Flow ${flow} is not a draft of the onboarding wizard`);
    // A draft whose directory an earlier failure removed has no flow left to check; the helper discards its rest.
    const found = findFlow(options, flow);
    const refusal = found ? await draftRefusal(found, options, true) : null;
    if (refusal) return fail(req, res, 409, refusal.code, refusal.message);
    return startJob(req, res, options, {action: 'cancel-draft', flow, operator});
  }
  return fail(req, res, 404, 'not_found', 'Unknown API route');
}

/** VS3 discovery: provider reads, one at a time per flow and kind (a second click joins the running read). */
const inflight = new WeakMap<UiOptions, Map<string, Promise<unknown>>>();
async function discovery(req: IncomingMessage, res: ServerResponse, flow: string, kind: string, rawOptions: UiOptions, options: UiOptions): Promise<void> {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return fail(req, res, 405, 'method_not_allowed', 'Discovery answers GET only'); }
  const refusal = originRefusal(req, options);
  if (refusal) return fail(req, res, 403, 'csrf', refusal);
  if (!Object.hasOwn(discoveryKinds, kind)) return fail(req, res, 404, 'not_found', 'Unknown API route');
  const found = findFlow(options, flow);
  if (!found) return fail(req, res, 404, 'flow_not_found', 'No such flow');
  if (!found.config) throw new Conflict('flow_config_error', found.error ?? 'The flow configuration cannot be read');
  const config = found.config;
  let running = inflight.get(rawOptions);
  if (!running) inflight.set(rawOptions, running = new Map());
  const key = `${flow}:${kind}`;
  let read = running.get(key);
  if (!read) {
    read = (async () => discoveryKinds[kind as DiscoveryKind](config, (options.discovery ?? credentialReader)(config)))();
    running.set(key, read);
    void read.catch(() => {}).finally(() => running!.delete(key));
  }
  try { return json(req, res, 200, await read); }
  catch (error) {
    if (error instanceof DiscoveryError) {
      options.log?.(`discovery ${kind} ${flow}: ${redactText(error.message)}`);
      const status = error.code === 'instance_not_configured' ? 409 : error.code === 'credentials_unavailable' ? 503 : 502;
      return fail(req, res, status, error.code, error.message);
    }
    options.log?.(`discovery ${kind} ${flow} failed: ${redactText(error instanceof Error ? error.message : String(error))}`);
    return fail(req, res, 502, 'provider_error', 'Unexpected answer from Jira or Trello');
  }
}

/** VS5: GET /credentials (whoami, origin guarded), POST /credentials/test, PUT /credentials/:target (a job). */
async function credentials(req: IncomingMessage, res: ServerResponse, parts: string[], ctx: RequestContext): Promise<void> {
  const { options, operator } = ctx;
  if (parts.length === 1 && (req.method === 'GET' || req.method === 'HEAD')) {
    const refusal = originRefusal(req, options);
    if (refusal) return fail(req, res, 403, 'csrf', refusal);
    return json(req, res, 200, await listCredentials(options, options.providerFetch, options.now?.() ?? Date.now()));
  }
  const write = parts.length === 2 && ((req.method === 'POST' && parts[1] === 'test') || (req.method === 'PUT' && parts[1] !== 'test'));
  if (!write) { res.setHeader('Allow', 'GET, HEAD, POST, PUT'); return fail(req, res, parts.length <= 2 ? 405 : 404, parts.length <= 2 ? 'method_not_allowed' : 'not_found', 'Unknown credentials route'); }
  const refusal = csrfRefusal(req, options);
  if (refusal) return fail(req, res, 403, 'csrf', refusal);
  const input = await body(req);
  if (parts[1] === 'test') {
    const { target: testTarget, ...candidateInput } = input;
    let testSite = instanceSite(options) ?? null;
    if (testTarget !== undefined && testTarget !== SHARED_TARGET) {
      const targetFlow = typeof testTarget === 'string' && validFlowName(testTarget) ? findFlow(options, testTarget) : undefined;
      if (!targetFlow) return fail(req, res, 404, 'flow_not_found', 'No such flow (target: shared or a flow)');
      testSite = targetFlow.config?.jira.site ?? testSite;
    }
    return json(req, res, 200, await testCredentials(candidateInput, options.providerFetch, testSite));
  }
  const target = parts[1]!;
  const targetFlow = target === SHARED_TARGET ? undefined : (validFlowName(target) ? findFlow(options, target) : undefined);
  if (target !== SHARED_TARGET && !targetFlow) return fail(req, res, 404, 'flow_not_found', 'No such flow (target: shared or a flow)');
  const jiraSite = target === SHARED_TARGET ? (instanceSite(options) ?? null) : (targetFlow!.config?.jira.site ?? null);
  const checked = await credentialChange(input, options.providerFetch, jiraSite);
  if (!checked.ok) return fail(req, res, 400, 'invalid_credentials', `Not saved: ${checked.error}`);
  const {provider, ...values} = checked.candidate;
  return startJob(req, res, options, {action: 'set-credentials', flow: target, operator, provider, ...values});
}

/** VS5: GET and PUT /alerts/config, POST /alerts/test. */
async function alerts(req: IncomingMessage, res: ServerResponse, parts: string[], ctx: RequestContext): Promise<void> {
  const { options, operator } = ctx;
  const route = parts.slice(1).join('/');
  if (route !== 'config' && route !== 'test') return fail(req, res, 404, 'not_found', 'Unknown API route');
  const allowed = route === 'config' ? ['GET', 'HEAD', 'PUT'] : ['POST'];
  if (!allowed.includes(req.method ?? '')) { res.setHeader('Allow', allowed.join(', ')); return fail(req, res, 405, 'method_not_allowed', 'Method not allowed'); }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const refusal = csrfRefusal(req, options);
    if (refusal) return fail(req, res, 403, 'csrf', refusal);
  }
  if (!options.alerts) return fail(req, res, 503, 'alerts_unavailable', 'Alerts are not available on this server');
  if (req.method === 'GET' || req.method === 'HEAD') return json(req, res, 200, options.alerts.view());
  const input = await body(req);
  if (route === 'test') return json(req, res, 200, await options.alerts.sendTest(operator));
  const view = options.alerts.save(input);
  options.log?.(`alerts configuration saved by ${operator ?? 'unknown'}: ${view.enabled ? 'enabled' : 'disabled'}`);
  return json(req, res, 200, view);
}

/** GET /api/v1/instance: the safe instance view, the runtime mode and whether first-run setup is complete. */
function instanceResponse(options: UiOptions, lockedByEnv: InstanceLockedByEnv): InstanceResponse {
  const shared = sharedCredentialDir(options.etcDir);
  const present = (provider: 'jira' | 'trello') => { try { return readCredentialFile(shared, provider).state === 'ok'; } catch { return false; } };
  const sharedCredentials = { jira: present('jira'), trello: present('trello') };
  const instance = options.instance!;
  return { ...instance, acceptedFooterMarkers: [...instance.acceptedFooterMarkers], lockedByEnv, runtimeMode: options.runtimeMode ?? 'systemd',
    setupComplete: Boolean(instance.jiraSite && sharedCredentials.jira && sharedCredentials.trello), sharedCredentials };
}

const EDITABLE_INSTANCE = ['jiraSite', 'defaultTimeZone', 'footerMarker', 'acceptedFooterMarkers'] as const;
/**
 * PUT /api/v1/instance: validates the changed fields, refuses fields pinned by environment variables and a new Jira
 * site while flows exist, writes <etcDir>/instance.json (0600, atomic) and updates the live configuration in place,
 * so every module that reads options.instance sees the new values without a restart.
 */
async function updateInstance(req: IncomingMessage, res: ServerResponse, ctx: RequestContext): Promise<void> {
  const { options, operator, lockedByEnv } = ctx;
  const input = await body(req);
  const unknown = Object.keys(input).filter(key => !(EDITABLE_INSTANCE as readonly string[]).includes(key));
  if (unknown.length) throw new BadRequest(`Unknown or read-only instance field: ${unknown.map(key => key.replace(/[^A-Za-z0-9_]/g, '').slice(0, 32)).join(', ')}`);
  const given = EDITABLE_INSTANCE.filter(key => input[key] !== undefined);
  if (!given.length) throw new BadRequest(`Nothing to change: send any of ${EDITABLE_INSTANCE.join(', ')}`);
  const allowLocalHttp = !!options.allowLocalOrigins, current = options.instance!;
  let fileValues: InstanceConfig, next: InstanceConfig;
  try { fileValues = loadInstanceConfig(options.etcDir, { env: {}, allowLocalHttp }).config; }
  catch (error) { if (error instanceof InstanceConfigError) return fail(req, res, 409, 'instance_invalid', error.message); throw error; }
  try { next = validateInstanceConfig({ ...current, ...Object.fromEntries(given.map(key => [key, input[key]])) }, { allowLocalHttp }); }
  catch (error) { if (error instanceof InstanceConfigError) return fail(req, res, 400, 'invalid_instance', error.message); throw error; }
  const changed = given.filter(key => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
  const locked = changed.filter(key => lockedByEnv[key]);
  if (locked.length) return fail(req, res, 409, 'env_locked', `Set by an environment variable, change it there: ${locked.join(', ')}`);
  if (changed.includes('jiraSite')) {
    let flows = discoverFlows(options).length > 0;
    try { flows ||= approvedOf(options).length > 0; } catch { flows = true; }
    if (flows) return fail(req, res, 409, 'flows_exist', 'The Jira site cannot change while flows exist: every flow is approved for its site');
  }
  if (changed.length) {
    const previousSite = current.jiraSite;
    const written: Record<string, unknown> = { ...fileValues };
    for (const key of changed) written[key] = next[key];
    // Delete previously saved shared Jira credentials BEFORE writing the new Jira site so an interruption can never send them to the new origin.
    if (changed.includes('jiraSite') && previousSite !== null) {
      rmSync(join(sharedCredentialDir(options.etcDir), CREDENTIAL_FILES.jira), { force: true });
      options.log?.(`shared Jira credentials cleared because Jira site changed (by ${operator ?? 'unknown'})`);
    }
    writeInstanceConfig(options.etcDir, written as Partial<InstanceConfig>, { allowLocalHttp });
    Object.assign(current, Object.fromEntries(changed.map(key => [key, next[key]])));
    options.log?.(`instance settings saved by ${operator ?? 'unknown'}: ${changed.join(', ')}`);
  }
  return json(req, res, 200, instanceResponse(options, lockedByEnv));
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL, rawOptions: UiOptions, ctx: RequestContext): Promise<void> {
  const { options, operator, lockedByEnv } = ctx;
  const parts = url.pathname.slice('/api/v1/'.length).split('/');
  if (parts.length === 1 && parts[0] === 'me' && (req.method === 'GET' || req.method === 'HEAD')) {
    const me: MeResponse = {operator, signOutUrl: options.auth?.mode === 'proxy' ? signOutOf(req.headers['x-sign-out-url']) : null};
    return json(req, res, 200, me);
  }
  if (url.pathname === '/api/v1/instance') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const refusal = csrfRefusal(req, options);
      if (refusal) return fail(req, res, 403, 'csrf', refusal);
      if (req.method === 'PUT') return updateInstance(req, res, ctx);
      res.setHeader('Allow', 'GET, HEAD, PUT');
      return fail(req, res, 405, 'method_not_allowed', 'Method not allowed');
    }
    return json(req, res, 200, instanceResponse(options, lockedByEnv));
  }
  if (parts[0] === 'onboarding') return onboarding(req, res, parts, url, ctx);
  if (parts[0] === 'credentials') return credentials(req, res, parts, ctx);
  if (parts[0] === 'alerts') return alerts(req, res, parts, ctx);
  if (parts[0] === 'flows' && parts[1] && validFlowName(parts[1]) && parts.length === 4 && parts[2] === 'credentials' && parts[3] === 'use-shared') {
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return fail(req, res, 405, 'method_not_allowed', 'Method not allowed'); }
    const refusal = csrfRefusal(req, options);
    if (refusal) return fail(req, res, 403, 'csrf', refusal);
    const input = await body(req);
    if (!findFlow(options, parts[1])) return fail(req, res, 404, 'flow_not_found', 'No such flow');
    return startJob(req, res, options, {action: 'use-shared-credentials', flow: parts[1], operator, providers: useSharedProviders(options, input)});
  }
  if (parts[0] === 'flows' && parts[1] && validFlowName(parts[1])) {
    if (parts.length === 4 && parts[2] === 'discovery') return discovery(req, res, parts[1], parts[3]!, rawOptions, options);
    if (parts.length === 3 && parts[2] === 'config') {
      if (req.method === 'PUT') {
        const refusal = csrfRefusal(req, options);
        return refusal ? fail(req, res, 403, 'csrf', refusal) : configChange(req, res, parts[1], ctx, 'apply');
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const installed = readInstalled(options, parts[1]);
        return installed ? json(req, res, 200, await configResponse(options, installed)) : fail(req, res, 404, 'flow_not_found', 'No such flow');
      }
    }
  }
  if (req.method === 'PUT') {
    const refusal = csrfRefusal(req, options);
    res.setHeader('Allow', 'GET, HEAD, POST');
    return refusal ? fail(req, res, 403, 'csrf', refusal) : fail(req, res, 405, 'method_not_allowed', 'PUT is only for flow configurations, credentials, the instance and the alert settings');
  }
  if (req.method === 'POST') return mutate(req, res, parts, ctx);
  if (parts[0] === 'jobs' && parts.length <= 2) {
    if (!options.jobs) return parts[1] ? fail(req, res, 404, 'job_not_found', 'No such job (host actions are not available on this server)') : json(req, res, 200, {jobs: []});
    if (parts[1]) {
      const job = options.jobs.get(parts[1]);
      return job ? json(req, res, 200, job) : fail(req, res, 404, 'job_not_found', 'No such job (jobs are kept in memory: the last 100 since the UI service started)');
    }
    const flow = url.searchParams.get('flow') || null, limitText = url.searchParams.get('limit') ?? '20';
    if (flow !== null && !validFlowName(flow)) throw new BadRequest('Invalid flow');
    if (!/^\d{1,3}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > 100) throw new BadRequest('limit must be an integer from 1 to 100');
    return json(req, res, 200, {jobs: options.jobs.list(flow, Number(limitText))});
  }
  if (url.pathname === '/api/v1/health') {
    const response: HealthResponse = {
      ok: true, commit: version.commit, builtAt: version.builtAt,
      uptimeSeconds: Math.round((Date.now() - (options.startedAt ?? Date.now())) / 1000),
      flowCount: discoverFlows(options).length, now: new Date(options.now?.() ?? Date.now()).toISOString()
    };
    return json(req, res, 200, response);
  }
  if (url.pathname === '/api/v1/flows') return json(req, res, 200, {now: new Date(options.now?.() ?? Date.now()).toISOString(), flows: await listFlows(options)});
  if (parts[0] === 'flows' && parts[1] && parts.length <= 3) {
    const flow = parts[1], view = parts[2];
    const result = view === undefined ? withAdoption(options, flow, await flowDetail(options, flow))
      : view === 'writes' ? flowWrites(options, flow, url.searchParams)
      : view === 'pairs' ? flowPairs(options, flow, url.searchParams) : null;
    if (result === null) return fail(req, res, 404, 'not_found', 'Unknown API route');
    if (result === undefined) return fail(req, res, 404, 'flow_not_found', 'No such flow');
    return json(req, res, 200, result);
  }
  return fail(req, res, 404, 'not_found', 'Unknown API route');
}

async function file(path: string): Promise<Buffer | undefined> {
  try { return (await stat(path)).isFile() ? await readFile(path) : undefined; } catch { return undefined; }
}

async function staticFile(req: IncomingMessage, res: ServerResponse, rawPath: string, options: UiOptions): Promise<void> {
  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return fail(req, res, 400, 'bad_path', 'Malformed path'); }
  // Traversal is refused before any path is resolved; the containment check below is a second guard.
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').includes('..')) return fail(req, res, 400, 'bad_path', 'Invalid path');
  const root = resolve(options.webDir), target = resolve(root, '.' + decoded);
  if (target !== root && !target.startsWith(root + sep)) return fail(req, res, 403, 'forbidden', 'Outside the web root');
  const hidden = decoded.split('/').some(segment => segment.startsWith('.'));
  const assets = decoded.startsWith('/assets/');
  const content = !hidden && target !== root ? await file(target) : undefined;
  if (content) {
    return send(req, res, 200, content, {'Content-Type': mime[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': assets ? 'public, max-age=31536000, immutable' : 'no-cache'});
  }
  // A missing asset or any other file name is a 404; only route-like paths fall back to the SPA.
  if (hidden || assets || extname(decoded)) return fail(req, res, 404, 'not_found', 'Not found');
  const index = await file(resolve(root, 'index.html'));
  if (!index) return fail(req, res, 503, 'ui_not_built', 'The web app is not built');
  return send(req, res, 200, index, {'Content-Type': mime['.html']!, 'Cache-Control': 'no-cache'});
}

export function createHandler(rawOptions: UiOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const auth: AuthConfig = rawOptions.auth ?? { mode: 'none' };
  const lockedByEnv: InstanceLockedByEnv = rawOptions.instanceLockedByEnv ?? UNLOCKED_ENV;
  return (req, res) => {
    void (async () => {
      const raw = req.url ?? '/';
      if (!raw.startsWith('/')) return fail(req, res, 400, 'bad_path', 'Invalid request target');
      const rawPath = raw.split(/[?#]/)[0]!;
      const isApi = rawPath === '/api' || rawPath.startsWith('/api/');
      const instance = resolveInstance(rawOptions);
      const options: UiOptions = rawOptions.instance ? rawOptions : { ...rawOptions, instance };

      // Protect all API and static routes; only minimal GET/HEAD /api/v1/health answers unauthenticated.
      const authResult = await authenticateRequest(req, auth, instance.operatorHeader);
      if (!authResult.authenticated) {
        if ((req.method === 'GET' || req.method === 'HEAD') && rawPath === '/api/v1/health') {
          const minimal: HealthResponse = { ok: true, commit: version.commit };
          return json(req, res, 200, minimal);
        }
        const challenge: Record<string, string> = auth.mode === 'basic' ? {'WWW-Authenticate': BASIC_REALM} : {};
        if (isApi) return fail(req, res, 401, 'unauthorized', 'Authentication required', challenge);
        return send(req, res, 401, 'Authentication required', {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...challenge});
      }

      const allowed = isApi ? ['GET', 'HEAD', 'POST', 'PUT'] : ['GET', 'HEAD'];
      if (!allowed.includes(req.method ?? '')) {
        res.setHeader('Allow', allowed.join(', '));
        // A refused write still passes the CSRF guard first, so a cross-site PUT or DELETE learns nothing more.
        const refusal = isApi && ['DELETE', 'PATCH'].includes(req.method ?? '') ? csrfRefusal(req, options) : null;
        return refusal ? fail(req, res, 403, 'csrf', refusal) : fail(req, res, 405, 'method_not_allowed', 'Method not allowed');
      }
      if (isApi) {
        if (!rawPath.startsWith('/api/v1/')) return fail(req, res, 404, 'not_found', 'Unknown API route');
        return api(req, res, new URL(raw, 'http://localhost'), rawOptions, { options, operator: authResult.operator, lockedByEnv });
      }
      return staticFile(req, res, rawPath, options);
    })().catch(error => {
      if (error instanceof BadRequest) return fail(req, res, 400, 'bad_request', error.message);
      if (error instanceof Conflict) return fail(req, res, 409, error.code, error.message);
      if (error instanceof JobConflict) return json(req, res, 409, {error: {code: 'job_running', message: error.message, details: {jobId: error.jobId}}});
      rawOptions.log?.(`request failed: ${redactText(error instanceof Error ? error.message : String(error))}`);
      if (!res.headersSent) fail(req, res, 500, 'internal', 'Internal error');
      else res.destroy();
    });
  };
}
