import { useEffect, useState } from 'react';

const numberFormat = new Intl.NumberFormat('en-GB');
export const fmtNumber = (value: number) => numberFormat.format(value);
/** "1 pair", "2 pairs"; an irregular plural is passed as the third argument. */
export const plural = (count: number, one: string, many = `${one}s`) => `${fmtNumber(count)} ${count === 1 ? one : many}`;
const timeOnly = new Intl.DateTimeFormat('en-GB', { timeStyle: 'medium' });
export const fmtTime = (value: string | number) => timeOnly.format(new Date(value));
const dateTime = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'medium' });
export const fmtDateTime = (value: string | number) => dateTime.format(new Date(value));

/** "12 s ago", "4 min ago", "3 h ago", "2 d ago"; future times read "in …". */
export function relative(value: string | number | null | undefined, now: number): string {
  if (value === null || value === undefined) return 'never';
  const ms = now - new Date(value).getTime();
  if (Number.isNaN(ms)) return 'unknown';
  const abs = Math.abs(ms), suffix = (text: string) => ms >= 0 ? `${text} ago` : `in ${text}`;
  if (abs < 5_000) return 'just now';
  if (abs < 60_000) return suffix(`${Math.round(abs / 1000)} s`);
  if (abs < 3_600_000) return suffix(`${Math.round(abs / 60_000)} min`);
  if (abs < 86_400_000) return suffix(`${Math.round(abs / 3_600_000)} h`);
  return suffix(`${Math.round(abs / 86_400_000)} d`);
}
export const fmtDuration = (ms: number) => ms % 60_000 === 0 ? `${ms / 60_000} min` : ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;

/** The current time, re-rendered every interval so relative times stay live between polls. */
export function useNow(intervalMs = 5_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), intervalMs); return () => window.clearInterval(id); }, [intervalMs]);
  return now;
}
