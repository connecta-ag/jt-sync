// Built-in HTTP Basic Auth, reverse-proxy auth mode, and fail-closed non-loopback bind guard.
// Zero external dependencies: node:crypto (scrypt, sha256, timingSafeEqual) only. Credentials and Authorization
// headers are never logged or returned.
import { createHash, randomBytes, scrypt as scryptCb, scryptSync, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { operatorOf } from './control.ts';

export const BASIC_REALM = 'Basic realm="JT Sync"';
export class AuthConfigError extends Error {}

type PasswordVerifier =
  | { kind: 'plain'; digest: Buffer }
  | { kind: 'scrypt'; salt: Buffer; hash: Buffer };

export type AuthConfig =
  | { mode: 'basic'; userDigest: Buffer; verifier: PasswordVerifier }
  | { mode: 'proxy' }
  | { mode: 'none' };

export interface AuthResult {
  authenticated: boolean;
  operator: string | null;
}

const sha256 = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

const scryptAsync = (password: string, salt: Buffer, keylen: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, (error, derived) => (error ? reject(error) : resolve(derived)));
  });

/** Formats a password as scrypt$<saltHex>$<hashHex> for JT_SYNC_ADMIN_PASSWORD_HASH. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function parseScryptHash(raw: string): { salt: Buffer; hash: Buffer } {
  const parts = raw.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    throw new AuthConfigError('Invalid JT_SYNC_ADMIN_PASSWORD_HASH: expected scrypt$<saltHex>$<hashHex>');
  }
  const [, saltHex, hashHex] = parts as [string, string, string];
  if (!/^[0-9a-f]{16,128}$/i.test(saltHex) || saltHex.length % 2 !== 0
    || !/^[0-9a-f]{64,128}$/i.test(hashHex) || hashHex.length % 2 !== 0) {
    throw new AuthConfigError('Invalid JT_SYNC_ADMIN_PASSWORD_HASH: malformed salt or hash hex');
  }
  return { salt: Buffer.from(saltHex, 'hex'), hash: Buffer.from(hashHex, 'hex') };
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const modeEnv = env.JT_SYNC_AUTH_MODE?.trim().toLowerCase() || '';
  if (modeEnv === 'proxy') return { mode: 'proxy' };
  if (modeEnv && modeEnv !== 'basic') throw new AuthConfigError('Invalid JT_SYNC_AUTH_MODE: expected "basic" or "proxy"');

  const hash = env.JT_SYNC_ADMIN_PASSWORD_HASH?.trim() || '';
  const plain = env.JT_SYNC_ADMIN_PASSWORD ?? '';
  if (!hash && !plain) {
    if (modeEnv === 'basic') {
      throw new AuthConfigError('JT_SYNC_AUTH_MODE=basic requires JT_SYNC_ADMIN_PASSWORD or JT_SYNC_ADMIN_PASSWORD_HASH');
    }
    return { mode: 'none' };
  }

  const user = env.JT_SYNC_ADMIN_USER?.trim() || 'admin';
  if (!user || user.includes(':') || /[\u0000-\u001f\u007f]/.test(user)) {
    throw new AuthConfigError('Invalid JT_SYNC_ADMIN_USER: must be a non-empty username without ":" or control characters');
  }

  const verifier: PasswordVerifier = hash
    ? { kind: 'scrypt', ...parseScryptHash(hash) }
    : { kind: 'plain', digest: sha256(plain) };
  return { mode: 'basic', userDigest: sha256(user), verifier };
}

export async function authenticateRequest(req: IncomingMessage, auth: AuthConfig, operatorHeader: string): Promise<AuthResult> {
  if (auth.mode === 'none') {
    return { authenticated: true, operator: operatorOf(req.headers[operatorHeader]) };
  }
  if (auth.mode === 'proxy') {
    const raw = req.headers[operatorHeader];
    if (typeof raw !== 'string') return { authenticated: false, operator: null };
    const trimmed = raw.trim();
    if (!trimmed || !/^[A-Za-z0-9._@+-]{1,64}$/.test(trimmed)) return { authenticated: false, operator: null };
    return { authenticated: true, operator: trimmed };
  }
  const header = req.headers.authorization;
  if (typeof header !== 'string') return { authenticated: false, operator: null };
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match) return { authenticated: false, operator: null };
  const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  if (sep < 0) return { authenticated: false, operator: null };
  const givenUser = decoded.slice(0, sep);
  const givenPass = decoded.slice(sep + 1);
  // Always evaluate both user and password checks to avoid timing leaks on username validity.
  const userOk = timingSafeEqual(sha256(givenUser), auth.userDigest);
  const passOk = auth.verifier.kind === 'plain'
    ? timingSafeEqual(sha256(givenPass), auth.verifier.digest)
    : timingSafeEqual(await scryptAsync(givenPass, auth.verifier.salt, auth.verifier.hash.length), auth.verifier.hash);
  if (!userOk || !passOk) return { authenticated: false, operator: null };
  return { authenticated: true, operator: operatorOf(givenUser) };
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

export function assertSafeBind(options: { host: string; activated: boolean; auth: AuthConfig; allowInsecureNoAuth: boolean }): void {
  if (options.activated || options.auth.mode !== 'none' || isLoopbackHost(options.host) || options.allowInsecureNoAuth) return;
  throw new AuthConfigError(
    `Refusing to listen on non-loopback host "${options.host}" without authentication. ` +
    'Set JT_SYNC_ADMIN_PASSWORD (or JT_SYNC_ADMIN_PASSWORD_HASH) for Basic Auth, ' +
    'JT_SYNC_AUTH_MODE=proxy behind an authenticating reverse proxy, ' +
    'or JT_SYNC_ALLOW_INSECURE_NO_AUTH=1 to opt out.'
  );
}
