import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

export class CredentialsError extends Error {}

// No shell evaluation or interpolation. Only the named variables leave this function.
export function readCredentials<const K extends readonly string[]>(filename: string, keys: K): Record<K[number], string> {
  let content: string;
  let fd: number | undefined;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = fstatSync(fd);
    // 640 serves a host where root owns the file and the service reads it through its group.
    if (!info.isFile() || ![0o600, 0o640].includes(info.mode & 0o777)) {
      throw new CredentialsError(`Credential file must be a regular file with mode 600 or 640: ${filename}`);
    }
    content = readFileSync(fd, 'utf8');
  } catch (error) {
    if (error instanceof CredentialsError) throw error;
    throw new CredentialsError(`Credentials missing or unreadable: ${filename}`);
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
  const values = parseCredentials(content);
  if (keys.some(key => !values[key])) throw new CredentialsError(`Required credential variables missing in ${filename}`);
  return Object.fromEntries(keys.map(key => [key, values[key]])) as Record<K[number], string>;
}

/** Every assignment of the file, as the runtime reads it; the release credential guard uses the same parser. */
export function parseCredentials(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    values[match[1]] = value;
  }
  return values;
}
