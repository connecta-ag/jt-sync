// Minimal typed routing over the History API: "/", "/flows/new" (VS4 wizard), "/flows/:flow", "/flows/:flow/settings",
// "/credentials" and "/alerts" (VS5), "/setup" (OS4 first-run setup and instance settings).
import { useSyncExternalStore, type MouseEvent } from 'react';

export type Route = { name: 'overview' } | { name: 'new-flow' } | { name: 'flow'; flow: string } | { name: 'settings'; flow: string }
  | { name: 'credentials' } | { name: 'alerts' } | { name: 'setup' } | { name: 'not-found' };

const subscribe = (notify: () => void) => { window.addEventListener('popstate', notify); return () => window.removeEventListener('popstate', notify); };
const snapshot = () => window.location.pathname + window.location.search;

export function useLocation(): { path: string; search: URLSearchParams } {
  const value = useSyncExternalStore(subscribe, snapshot);
  const [path, query = ''] = value.split('?');
  return { path: path!, search: new URLSearchParams(query) };
}

export function matchRoute(path: string): Route {
  if (path === '/' || path === '') return { name: 'overview' };
  if (path === '/flows/new' || path === '/flows/new/') return { name: 'new-flow' };
  if (path === '/credentials' || path === '/credentials/') return { name: 'credentials' };
  if (path === '/alerts' || path === '/alerts/') return { name: 'alerts' };
  if (path === '/setup' || path === '/setup/') return { name: 'setup' };
  const flow = /^\/flows\/([a-z0-9-]{1,32})(\/settings)?\/?$/.exec(path);
  return !flow ? { name: 'not-found' } : flow[2] ? { name: 'settings', flow: flow[1]! } : { name: 'flow', flow: flow[1]! };
}

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  if (to === snapshot()) return;
  if (options.replace) window.history.replaceState(null, '', to);
  else { window.history.pushState(null, '', to); window.scrollTo(0, 0); }
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** A plain left click navigates in place; modified clicks keep the browser's behaviour (new tab, download). */
export function onLinkClick(event: MouseEvent<HTMLAnchorElement>, to: string): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate(to);
}
