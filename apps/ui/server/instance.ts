// Instance-wide configuration: reads/writes <configDir>/instance.json (mode 600 or 640) merged with environment
// variable overrides. No secrets or host paths are stored or exposed; GET /api/v1/instance serves the safe view.
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { footerMarkerPattern, normalizeJiraSite, validJiraSite } from '../../sync/config.ts';

export const INSTANCE_FILE = 'instance.json';
export const DEFAULT_FOOTER_MARKER = 'jt-sync-v1';
export const DEFAULT_TIME_ZONE = 'UTC';
export const DEFAULT_OPERATOR_HEADER = 'x-remote-user';

export interface InstanceConfig {
  jiraSite: string | null;
  publicUrl: string | null;
  defaultTimeZone: string;
  footerMarker: string;
  acceptedFooterMarkers: string[];
  operatorHeader: string;
}

export type InstanceKey = keyof InstanceConfig;
export type InstanceLockedByEnv = Record<InstanceKey, boolean>;
export interface LoadedInstance { config: InstanceConfig; lockedByEnv: InstanceLockedByEnv }

export class InstanceConfigError extends Error {}

export const DEFAULT_INSTANCE: Readonly<InstanceConfig> = Object.freeze({
  jiraSite: null,
  publicUrl: null,
  defaultTimeZone: DEFAULT_TIME_ZONE,
  footerMarker: DEFAULT_FOOTER_MARKER,
  acceptedFooterMarkers: [],
  operatorHeader: DEFAULT_OPERATOR_HEADER
});

const INSTANCE_KEYS: readonly InstanceKey[] = [
  'jiraSite', 'publicUrl', 'defaultTimeZone', 'footerMarker', 'acceptedFooterMarkers', 'operatorHeader'
];
const FORBIDDEN_HEADERS = new Set(['authorization', 'cookie', 'host', 'origin', 'content-type']);
const ENV_MAP: Record<InstanceKey, string> = {
  jiraSite: 'JT_SYNC_JIRA_SITE',
  publicUrl: 'JT_SYNC_PUBLIC_URL',
  defaultTimeZone: 'JT_SYNC_DEFAULT_TIMEZONE',
  footerMarker: 'JT_SYNC_FOOTER_MARKER',
  acceptedFooterMarkers: 'JT_SYNC_ACCEPTED_FOOTER_MARKERS',
  operatorHeader: 'JT_SYNC_OPERATOR_HEADER'
};

function validMarker(value: unknown): value is string {
  return typeof value === 'string' && footerMarkerPattern.test(value) && value !== 'jira' && value !== 'trello';
}

function normalizePublicUrl(value: unknown, allowLocalHttp: boolean): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f\s]/.test(value)) throw new InstanceConfigError('Invalid publicUrl');
  let url: URL;
  try { url = new URL(value); } catch { throw new InstanceConfigError('Invalid publicUrl: must be a valid origin URL'); }
  if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || value.includes('?') || value.includes('#')) {
    throw new InstanceConfigError('Invalid publicUrl: must be an origin without path, query, fragment or credentials');
  }
  const host = url.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (url.protocol === 'https:') return url.origin;
  if (url.protocol === 'http:' && allowLocalHttp && isLocal) return url.origin;
  throw new InstanceConfigError(allowLocalHttp ? 'Invalid publicUrl: must use https:// (or http://localhost in development)' : 'Invalid publicUrl: must use https://');
}

function validateTimeZone(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) throw new InstanceConfigError('Invalid defaultTimeZone');
  try { new Intl.DateTimeFormat('en', { timeZone: value }); } catch { throw new InstanceConfigError(`Invalid defaultTimeZone: unknown IANA time zone "${value}"`); }
  return value;
}

function validateOperatorHeader(value: unknown): string {
  if (typeof value !== 'string') throw new InstanceConfigError('Invalid operatorHeader');
  const name = value.trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(name) || FORBIDDEN_HEADERS.has(name)) {
    throw new InstanceConfigError('Invalid operatorHeader: must be a safe HTTP header name');
  }
  return name;
}

function validateAcceptedMarkers(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 8 || !value.every(validMarker) || new Set(value).size !== value.length) {
    throw new InstanceConfigError('Invalid acceptedFooterMarkers: up to 8 unique valid markers (not jira/trello)');
  }
  return [...value];
}

export function validateInstanceConfig(raw: Record<string, unknown>, options: { allowLocalHttp?: boolean } = {}): InstanceConfig {
  const unknown = Object.keys(raw).filter(k => !(INSTANCE_KEYS as readonly string[]).includes(k));
  if (unknown.length) throw new InstanceConfigError(`Unknown instance config keys: ${unknown.join(', ')}`);
  const allowLocalHttp = !!options.allowLocalHttp;
  let jiraSite: string | null = null;
  if (raw.jiraSite !== undefined && raw.jiraSite !== null) {
    if (!validJiraSite(raw.jiraSite)) throw new InstanceConfigError('Invalid jiraSite: must be an https:// origin without path or credentials');
    jiraSite = normalizeJiraSite(raw.jiraSite);
  }
  const publicUrl = raw.publicUrl === undefined ? null : normalizePublicUrl(raw.publicUrl, allowLocalHttp);
  const defaultTimeZone = raw.defaultTimeZone === undefined ? DEFAULT_TIME_ZONE : validateTimeZone(raw.defaultTimeZone);
  const footerMarker = raw.footerMarker === undefined ? DEFAULT_FOOTER_MARKER : (() => {
    if (!validMarker(raw.footerMarker)) throw new InstanceConfigError('Invalid footerMarker: must match [a-z0-9][a-z0-9-]{2,31} and not be jira/trello');
    return raw.footerMarker;
  })();
  const acceptedFooterMarkers = raw.acceptedFooterMarkers === undefined ? [] : validateAcceptedMarkers(raw.acceptedFooterMarkers);
  const operatorHeader = raw.operatorHeader === undefined ? DEFAULT_OPERATOR_HEADER : validateOperatorHeader(raw.operatorHeader);
  return { jiraSite, publicUrl, defaultTimeZone, footerMarker, acceptedFooterMarkers, operatorHeader };
}

function readInstanceFile(configDir: string): Record<string, unknown> {
  const file = join(configDir, INSTANCE_FILE);
  let info: ReturnType<typeof lstatSync>;
  try { info = lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new InstanceConfigError('Instance configuration file is unreadable');
  }
  if (info.isSymbolicLink() || !info.isFile() || ![0o600, 0o640].includes(info.mode & 0o777)) {
    throw new InstanceConfigError('instance.json must be a regular file with mode 600 or 640');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new InstanceConfigError('instance.json is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new InstanceConfigError('instance.json must be a JSON object');
  return parsed as Record<string, unknown>;
}

export function loadInstanceConfig(configDir: string, options: { env?: NodeJS.ProcessEnv; allowLocalHttp?: boolean } = {}): LoadedInstance {
  const env = options.env ?? process.env;
  const allowLocalHttp = !!options.allowLocalHttp;
  const fileValues = readInstanceFile(configDir);
  // Validate file values first so a corrupt instance.json is never silently masked.
  const base = validateInstanceConfig(fileValues, { allowLocalHttp });
  const merged: Record<string, unknown> = { ...base };
  const lockedByEnv: InstanceLockedByEnv = {
    jiraSite: false, publicUrl: false, defaultTimeZone: false,
    footerMarker: false, acceptedFooterMarkers: false, operatorHeader: false
  };
  for (const key of INSTANCE_KEYS) {
    const raw = env[ENV_MAP[key]];
    if (raw === undefined || !raw.trim()) continue;
    lockedByEnv[key] = true;
    merged[key] = key === 'acceptedFooterMarkers'
      ? raw.split(',').map(s => s.trim()).filter(Boolean)
      : raw.trim();
  }
  return { config: validateInstanceConfig(merged, { allowLocalHttp }), lockedByEnv };
}

/** Writes <configDir>/instance.json atomically with mode 0600 after strict validation. */
export function writeInstanceConfig(configDir: string, input: Partial<InstanceConfig>, options: { allowLocalHttp?: boolean } = {}): InstanceConfig {
  const validated = validateInstanceConfig(input as Record<string, unknown>, options);
  const file = join(configDir, INSTANCE_FILE);
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(validated, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } catch (error) { rmSync(temp, { force: true }); throw error; }
  return validated;
}
