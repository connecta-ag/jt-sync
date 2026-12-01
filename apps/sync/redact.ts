// Logs never need a URL's query. Dropping it also covers encoded credential keys.
export function redactText(value: string): string {
  return value.replace(/https?:\/\/[^\s"'<>]+/gi, url => url.replace(/[?#].*$/, '?[redacted]'))
    .replace(/\bAuthorization\s*[:=]\s*[^\r\n]+/gi, 'Authorization: [redacted]');
}

export function logValue(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(logValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /authorization|token|secret|password|api.?key/i.test(key) ? '[redacted]' : logValue(item)]));
  return value;
}
