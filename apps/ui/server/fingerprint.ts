// VS5 credential fingerprints: the short SHA-256 prefix of a credential file's normalized variables, computed in
// memory. It groups flows that share a token (credentials page, request budget) without any secret byte leaving the
// server. host-ui-action.sh computes the same value (FINGERPRINT_JS) to find the flows a shared rotation fans out to.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CredentialsError, readCredentials } from '../../sync/credentials.ts';

/** The two credential files of a directory: the shared one ($ETC/shared) or a flow's ($ETC/flows/<flow>). */
export const CREDENTIAL_FILES = { jira: 'jira.env', trello: 'trello.env' } as const;
export type CredentialProvider = keyof typeof CREDENTIAL_FILES;
export const CREDENTIAL_NAMES = { jira: ['JIRA_EMAIL', 'JIRA_API_TOKEN'], trello: ['TRELLO_API_KEY', 'TRELLO_API_TOKEN'] } as const;

/** sha256 of "NAME=value\n" per variable in a fixed order, first 12 hex digits; formatting (export, quotes) does not count. */
export function fingerprintOf(provider: CredentialProvider, values: Record<string, string>): string {
  return createHash('sha256').update(CREDENTIAL_NAMES[provider].map(name => `${name}=${values[name] ?? ''}\n`).join('')).digest('hex').slice(0, 12);
}
export const sharedCredentialDir = (etcDir: string) => join(etcDir, 'shared');
/** Every flow keeps its credentials in $ETC/flows/<flow>/. */
export const flowCredentialDir = (etcDir: string, flow: string) => join(etcDir, 'flows', flow);

export type CredentialFile =
  | { state: 'missing' }
  | { state: 'invalid'; error: string }
  | { state: 'ok'; fingerprint: string; values: Record<string, string> };
/** Reads one credential file as the engine does (regular file, mode 600 or 640, both variables). Values stay in memory. */
export function readCredentialFile(dir: string, provider: CredentialProvider): CredentialFile {
  const file = join(dir, CREDENTIAL_FILES[provider]);
  if (!existsSync(file)) return { state: 'missing' };
  try {
    const values: Record<string, string> = readCredentials(file, CREDENTIAL_NAMES[provider] as readonly string[]);
    return { state: 'ok', fingerprint: fingerprintOf(provider, values), values };
  } catch (error) {
    if (error instanceof CredentialsError) return { state: 'invalid', error: 'The credential file is unreadable, incomplete or not mode 600/640' };
    throw error;
  }
}
/** Only the fingerprint, for summaries; null when the file is missing or unreadable. */
export function fingerprintFile(dir: string, provider: CredentialProvider): string | null {
  try { const file = readCredentialFile(dir, provider); return file.state === 'ok' ? file.fingerprint : null; } catch { return null; }
}
