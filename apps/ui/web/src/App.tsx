import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bell, KeyRound, LogOut, Moon, RefreshCw, Rows3, SlidersHorizontal, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import logoDark from '../../../../assets/brand/jt-sync/logo-dark.svg';
import logo from '../../../../assets/brand/jt-sync/logo.svg';
import { AlertsPage } from './AlertsPage.tsx';
import { useFlows, useHealth, useInstance, useMe } from './api.ts';
import { CredentialsPage } from './CredentialsPage.tsx';
import { FlowDetailPage } from './FlowDetail.tsx';
import { FlowSettingsPage } from './FlowSettings.tsx';
import { fmtDateTime, fmtNumber, relative, useNow } from './format.ts';
import { OnboardingWizard } from './OnboardingWizard.tsx';
import { Overview } from './Overview.tsx';
import { matchRoute, useLocation, type Route } from './router.ts';
import { SetupPage } from './SetupPage.tsx';
import { Badge, CONTAINER, cx, Empty, IconButton, IconLink, InternalLink, segmentItem, segmentTrack, StatusDot, textLink } from './ui.tsx';

function ThemeToggle() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle('dark', next);
    try { localStorage.setItem('jt-sync-theme', next ? 'dark' : 'light'); } catch { /* private mode */ }
  };
  return <IconButton icon={dark ? Sun : Moon} label={dark ? 'Switch to light mode' : 'Switch to dark mode'} onClick={toggle} />;
}

const tabs = [
  { to: '/', label: 'Flows', icon: Rows3, active: (r: Route) => ['overview', 'flow', 'settings', 'new-flow'].includes(r.name) },
  { to: '/credentials', label: 'Credentials', icon: KeyRound, active: (r: Route) => r.name === 'credentials' },
  { to: '/alerts', label: 'Alerts', icon: Bell, active: (r: Route) => r.name === 'alerts' },
  { to: '/setup', label: 'Setup', icon: SlidersHorizontal, active: (r: Route) => r.name === 'setup' }
];
/** The section switcher: a macOS segmented control (recessed track, lifted active segment), centred in the toolbar. */
function Tabs({ route }: { route: Route }) {
  const instance = useInstance();
  const setupOpen = !!instance.data && !instance.data.setupComplete;
  return (
    <nav aria-label="Sections" className={cx(segmentTrack, 'h-8')}>
      {tabs.map(tab => {
        const active = tab.active(route);
        return (
          <InternalLink key={tab.to} to={tab.to} aria-current={active ? 'page' : undefined} className={cx(segmentItem(active), 'px-1.5 text-label sm:px-3')}>
            <tab.icon aria-hidden className={cx('size-3.5 shrink-0', active && 'text-accent')} /><span className="sr-only sm:not-sr-only">{tab.label}</span>
            {tab.to === '/setup' && setupOpen && <><StatusDot tone="amber" className="ml-0.5" /><span className="sr-only"> (not finished)</span></>}
          </InternalLink>
        );
      })}
    </nav>
  );
}

function TopBar({ route }: { route: Route }) {
  const flows = useFlows(), health = useHealth(), me = useMe(), fetching = useIsFetching() > 0, client = useQueryClient(), now = useNow(1000);
  const list = flows.data?.flows ?? [];
  const limited = list.reduce((total, f) => total + f.requestsTodayUtc.jira.rateLimited + f.requestsTodayUtc.trello.rateLimited, 0);
  const updated = flows.dataUpdatedAt || null;
  return (
    <header className="sticky top-0 z-20 border-b border-line bg-chrome/82 backdrop-blur-xl backdrop-saturate-180">
      <div className={cx(CONTAINER, 'grid h-14 grid-cols-[auto_1fr_auto] items-center gap-2 sm:gap-3 md:grid-cols-[1fr_auto_1fr] md:gap-5')}>
        <InternalLink to="/" className="justify-self-start rounded-md" aria-label="JT Sync: all flows">
          <img src={logo} alt="" className="h-7 w-auto max-w-none dark:hidden" />
          <img src={logoDark} alt="" className="hidden h-7 w-auto max-w-none dark:block" />
        </InternalLink>
        <div className="justify-self-center"><Tabs route={route} /></div>
        <div className="flex items-center justify-self-end gap-0.5 sm:gap-1">
          {limited > 0 && <Badge tone="red" icon={AlertTriangle} title="HTTP 429 responses today (UTC), all flows" className="mr-0.5 sm:mr-2">{fmtNumber(limited)}<span className="sr-only sm:not-sr-only">{'\u00a0'}× 429</span></Badge>}
          <span className={cx('mr-1 hidden text-xs whitespace-nowrap tabular-nums lg:inline', flows.isError ? 'text-red-600 dark:text-red-400' : 'text-fg-muted')}
            title={updated ? `Last update ${fmtDateTime(updated)}${health.data ? ` · UI build ${health.data.commit}` : ''}` : undefined}>
            {flows.isError ? 'Update failed' : updated ? `Updated ${relative(updated, now)}` : 'Loading…'}
          </span>
          <IconButton icon={RefreshCw} label="Refresh now" onClick={() => void client.invalidateQueries()} disabled={fetching} iconClassName={cx(fetching && 'animate-spin')} />
          <ThemeToggle />
          {me.data?.operator && <span className="ml-1.5 hidden max-w-56 truncate border-l border-line pl-3 text-xs text-fg-muted xl:inline" title={`Signed in as ${me.data.operator}`}>{me.data.operator}</span>}
          {me.data?.signOutUrl && <IconLink leave to={me.data.signOutUrl} icon={LogOut} label={me.data.operator ? `Sign out ${me.data.operator}` : 'Sign out'} />}
        </div>
      </div>
    </header>
  );
}

export function App() {
  const { path, search } = useLocation();
  const route = matchRoute(path);
  const draft = route.name === 'new-flow' ? search.get('draft') : null;
  const flow = route.name === 'flow' || route.name === 'settings' ? route.flow : '';
  useEffect(() => {
    document.title = route.name === 'new-flow' ? (draft ? `Continue setup · ${draft} · JT Sync` : 'Add flow · JT Sync') : route.name === 'credentials' ? 'Credentials · JT Sync' : route.name === 'alerts' ? 'Alerts · JT Sync' : route.name === 'setup' ? 'Setup · JT Sync'
      : flow ? `${route.name === 'settings' ? 'Settings · ' : ''}${flow} · JT Sync` : 'JT Sync';
  }, [route.name, flow, draft]);
  return (
    <div className="min-h-dvh">
      <TopBar route={route} />
      <main className={cx(CONTAINER, 'py-8')}>
        {route.name === 'overview' && <Overview />}
        {route.name === 'new-flow' && <OnboardingWizard key={draft ?? ''} draft={draft && /^[a-z0-9][a-z0-9-]{0,31}$/.test(draft) ? draft : null} />}
        {route.name === 'flow' && <FlowDetailPage key={route.flow} flow={route.flow} />}
        {route.name === 'settings' && <FlowSettingsPage key={route.flow} flow={route.flow} />}
        {route.name === 'credentials' && <CredentialsPage />}
        {route.name === 'alerts' && <AlertsPage />}
        {route.name === 'setup' && <SetupPage />}
        {route.name === 'not-found' && <Empty>Page not found. <InternalLink to="/" className={textLink}>Back to all flows</InternalLink></Empty>}
      </main>
    </div>
  );
}
