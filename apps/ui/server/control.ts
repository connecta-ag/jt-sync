// VS2 pause and resume: written in-process through the engine's Store, which never needs the engine's process lock
// (the sidecar lock), so a running engine sees the change before its next write. No restart, no root.
// The flow pause row is the flow's name (also where loop breakers pause); the global pause row is '*', written to
// every flow's own state file, so a loop breaker's reason on the flow row is never overwritten.
import { existsSync } from 'node:fs';
import { Store } from '../../sync/store.ts';
import { redactText } from '../../sync/redact.ts';
import type { PauseAllResponse, PauseResponse, PauseRow } from './api-types.ts';
import { discoverFlows, findFlow, type FlowSource } from './flows.ts';

export const GLOBAL = '*';
export class Conflict extends Error { constructor(readonly code: string, message: string) { super(message); } }

/** Operator name from the configured operator header (default X-Remote-User) or Basic Auth user: a bounded name without control or markup characters. */
export function operatorOf(header: string | string[] | undefined): string | null {
  const value = (Array.isArray(header) ? header[0] : header ?? '').replace(/[^A-Za-z0-9._@+-]/g, '').slice(0, 64);
  return value || null;
}
/**
 * The sign-out address a reverse proxy names when a sign-in gate sits in front: a path of the gate on this origin,
 * nothing else (the web app navigates to it).
 */
export function signOutOf(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] ?? '' : header ?? '';
  return /^\/oauth2\/sign_out(\?[A-Za-z0-9._~%&=+-]{1,400})?$/.test(value) ? value : null;
}
/** One line of at most 200 characters; " (by OPERATOR)" appended when the operator is known. */
export function pauseReason(reason: unknown, operator: string | null, fallback: string): string {
  const text = typeof reason === 'string' ? reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200) : '';
  return `${text || fallback}${operator ? ` (by ${operator})` : ''}`;
}

function rows(store: Store, flow: string): PauseRow[] {
  return (store.pauseState() as {flow: string; paused: number; reason: string | null}[])
    .filter(row => row.paused === 1 && (row.flow === GLOBAL || row.flow === flow))
    .map(row => ({scope: row.flow, reason: row.reason === null ? null : redactText(row.reason)}));
}
function withStore<T>(file: string, work: (store: Store) => T): T {
  const store = new Store(file);
  try { return work(store); } finally { store.close(); }
}
/** The state file of one discovered flow; a flow that never ran has none, and none is created here. */
function stateOf(source: FlowSource, flow: string): string | undefined {
  const found = findFlow(source, flow);
  if (!found) return undefined;
  if (!found.config || !found.stateFile) throw new Conflict('flow_config_error', found.error ?? 'The flow configuration cannot be read');
  if (!existsSync(found.stateFile)) throw new Conflict('state_missing', 'This flow has never run: there is no state file to pause. Start it first, or pause it on the host (host-pause.sh --flow).');
  return found.stateFile;
}

export function pauseFlow(source: FlowSource, flow: string, reason: unknown, operator: string | null): PauseResponse | undefined {
  const file = stateOf(source, flow);
  if (!file) return undefined;
  const text = pauseReason(reason, operator, 'Operator pause from the web UI');
  return {flow, pause: withStore(file, store => { store.pause(flow, text); return rows(store, flow); })};
}
/** Lifts only the flow's own row; a global pause stays until Resume All. */
export function resumeFlow(source: FlowSource, flow: string): PauseResponse | undefined {
  const file = stateOf(source, flow);
  if (!file) return undefined;
  return {flow, pause: withStore(file, store => { store.resume(flow); return rows(store, flow); })};
}

/** '*' set or cleared on every discovered flow with a state file; each flow is reported, one failure stops nothing. */
export function setGlobalPause(source: FlowSource, paused: boolean, reason: unknown, operator: string | null): PauseAllResponse {
  const text = pauseReason(reason, operator, 'Operator pause of everything from the web UI');
  const results = discoverFlows(source).map(found => {
    if (!found.config || !found.stateFile) return {flow: found.flow, ok: false, skipped: false, message: found.error ?? 'Configuration cannot be read'};
    if (!existsSync(found.stateFile)) return {flow: found.flow, ok: true, skipped: true, message: paused ? 'Never ran (no state file): not paused, it would start unpaused' : 'Never ran (no state file)'};
    try {
      withStore(found.stateFile, store => paused ? store.pause(GLOBAL, text) : store.resume(GLOBAL));
      return {flow: found.flow, ok: true, skipped: false, message: paused ? 'Paused globally' : 'Global pause lifted'};
    } catch (error) {
      return {flow: found.flow, ok: false, skipped: false, message: redactText(error instanceof Error ? error.message.replace(/\/[^\s'"]+/g, '[path]') : 'Failed')};
    }
  });
  return {ok: results.every(result => result.ok), paused, reason: paused ? text : null, results};
}
