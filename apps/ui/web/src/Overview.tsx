import { AlertTriangle, ArrowRight, ChevronRight, Gauge, Hand, PauseCircle, Plus, UserX } from 'lucide-react';
import type { FlowSummary, InstanceResponse } from '../../server/api-types.ts';
import type { ReactNode } from 'react';
import { useFlows, useInstance } from './api.ts';
import { useGlobalPauseControls } from './controls.tsx';
import { fmtDateTime, fmtNumber, relative, useNow } from './format.ts';
import { navigate } from './router.ts';
import { setupSteps, StepMark } from './SetupPage.tsx';
import { Badge, ButtonLink, Card, cx, Disclosure, Empty, HealthBadge, InternalLink, Notice, PageHeader, Skeleton, Stat, SyncBridge, textLink } from './ui.tsx';

/** Attention first: error, stale, paused, then held fields/records; then the rest by label. */
export function attentionRank(flow: FlowSummary): number {
  if (flow.health === 'error') return 0;
  if (flow.health === 'stale') return 1;
  if (flow.health === 'paused') return 2;
  if (flow.counts.heldFields + flow.counts.recordHolds > 0) return 3;
  return 4;
}
const needsAttention = (flow: FlowSummary) => attentionRank(flow) < 4;
const limitedOf = (flow: FlowSummary) => flow.requestsTodayUtc.jira.rateLimited + flow.requestsTodayUtc.trello.rateLimited;

function AttentionItem({ icon: Icon, tone, children, title }: { icon: typeof Hand; tone: 'amber' | 'red' | 'slate'; children: ReactNode; title?: string }) {
  return (
    <span title={title} className="inline-flex items-center gap-1.5 text-label font-medium whitespace-nowrap tabular-nums">
      <Icon aria-hidden className={cx('size-3.5', tone === 'red' ? 'text-red-500' : tone === 'amber' ? 'text-amber-500' : 'text-fg-muted')} />{children}
    </span>
  );
}

function FlowCard({ flow, now }: { flow: FlowSummary; now: number }) {
  const to = `/flows/${flow.flow}`;
  const limited = limitedOf(flow);
  const totalHolds = flow.counts.heldFields + flow.counts.recordHolds;
  const unmappedCount = flow.counts.unmappedPeople + flow.counts.unmappedLabels;
  const cycle = flow.lastCycle;
  return (
    <Card interactive className="group flex cursor-pointer flex-col">
      <div onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (window.getSelection()?.toString()) return;
        if (!(event.target as HTMLElement).closest('a')) navigate(to);
      }} className="flex flex-1 flex-col gap-4 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h2 className="flex min-w-0 items-center gap-2">
              <InternalLink to={to} className="truncate text-title font-semibold tracking-[-0.01em] hover:text-link">{flow.label}</InternalLink>
              {flow.dryRun && <Badge tone="amber">Dry run</Badge>}
            </h2>
            <SyncBridge jiraUrl={flow.jiraUrl} projectKey={flow.projectKey} trelloUrl={flow.trelloUrl} boardShortLink={flow.boardShortLink} />
          </div>
          <div className="shrink-0 pt-0.5"><HealthBadge health={flow.health} running={cycle?.status === 'running'} /></div>
        </div>
        {flow.error && <Notice tone="red">{flow.error}</Notice>}
        {flow.pause.length > 0 && <Notice tone="amber" icon={PauseCircle}>{flow.pause.map(p => `${p.scope === '*' ? 'Global' : 'Flow'}: ${p.reason ?? 'paused'}`).join(' · ')}</Notice>}
        <dl className="grid grid-cols-2 gap-4 border-t border-line-subtle pt-3.5">
          <Stat label="Last sync" value={cycle ? <span title={fmtDateTime(cycle.finishedAt ?? cycle.startedAt)}>{relative(cycle.finishedAt ?? cycle.startedAt, now)}</span> : 'never'}
            hint={cycle && cycle.status !== 'complete' ? <span className={cycle.status === 'failed' ? 'text-red-600 dark:text-red-400' : undefined}>{cycle.status}</span> : undefined} />
          <Stat label="Synced pairs" value={fmtNumber(flow.counts.pairs)} hint={flow.counts.suspendedPairs ? `${fmtNumber(flow.counts.suspendedPairs)} suspended` : undefined} />
        </dl>
        <div className="mt-auto flex min-h-6 flex-wrap items-center gap-x-4 gap-y-1.5">
          {totalHolds > 0 && <AttentionItem icon={Hand} tone="amber">{fmtNumber(totalHolds)} {totalHolds === 1 ? 'hold' : 'holds'}</AttentionItem>}
          {unmappedCount > 0 && <AttentionItem icon={UserX} tone="slate">{fmtNumber(unmappedCount)} unmapped</AttentionItem>}
          {limited > 0 && <AttentionItem icon={AlertTriangle} tone="red" title="HTTP 429 responses today (UTC)">{fmtNumber(limited)} × 429</AttentionItem>}
          {!totalHolds && !unmappedCount && !limited && <span className="text-label text-fg-muted">No open items</span>}
          <ChevronRight aria-hidden className="ml-auto size-4 text-fg-muted opacity-50 transition group-hover:translate-x-0.5 group-hover:text-accent group-hover:opacity-100" />
        </div>
      </div>
    </Card>
  );
}

/**
 * VS5 request budget: today's UTC counters (plain sums, no estimates) of the flows that share one Trello token,
 * grouped by the token's fingerprint. Amber with any 429, red from 5 (the alert threshold of a burst).
 * Collapsed while nothing is rate limited.
 */
function RequestBudget({ flows }: { flows: FlowSummary[] }) {
  const groups = new Map<string, FlowSummary[]>();
  for (const flow of flows) groups.set(flow.trelloTokenFingerprint ?? '', [...groups.get(flow.trelloTokenFingerprint ?? '') ?? [], flow]);
  const sum = (list: FlowSummary[], pick: (r: FlowSummary['requestsTodayUtc']) => number) => list.reduce((total, flow) => total + pick(flow.requestsTodayUtc), 0);
  const rows = [...groups].map(([fingerprint, list]) => ({
    fingerprint, list, trello: sum(list, r => r.trello.requestsSent), jira: sum(list, r => r.jira.requestsSent),
    limited: sum(list, r => r.trello.rateLimited + r.jira.rateLimited), trello429: sum(list, r => r.trello.rateLimited)
  })).sort((a, b) => b.trello - a.trello || a.fingerprint.localeCompare(b.fingerprint));
  const jira = sum(flows, r => r.jira.requestsSent), trello = sum(flows, r => r.trello.requestsSent), limited = flows.reduce((t, f) => t + limitedOf(f), 0);
  const tokens = rows.filter(r => r.fingerprint).length;
  const figure = (value: string, label: string) => <span className="whitespace-nowrap"><span className="font-semibold text-fg tabular-nums">{value}</span> {label}</span>;
  return (
    <Disclosure variant="card" defaultOpen={limited > 0} summary={
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-5 gap-y-1 text-sm">
        <span className="flex items-center gap-2 font-semibold"><Gauge aria-hidden className="size-4 text-fg-muted" />API usage & Trello token budget</span>
        <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-label text-fg-muted">
          {figure(fmtNumber(jira), 'Jira')}{figure(fmtNumber(trello), 'Trello today')}{figure(fmtNumber(tokens), tokens === 1 ? 'token' : 'tokens')}
          {limited > 0 ? <Badge tone="red" icon={AlertTriangle} title="HTTP 429 responses today (UTC), all flows">{fmtNumber(limited)} × 429</Badge> : figure('0', '× 429')}
        </span>
      </span>}>
      <div className="overflow-x-auto">
        <table className="min-w-[40rem]">
          <thead><tr><th>Trello token</th><th>Flows</th><th className="text-right">Trello</th><th className="text-right">Jira</th><th className="w-36 text-right">429 responses</th></tr></thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.fingerprint || 'none'}>
                <td>{row.fingerprint
                  ? <span className="font-mono text-xs font-medium" title="Fingerprint of the Trello key and token (not reversible)">{row.fingerprint}</span>
                  : <span className="text-xs text-fg-muted">Not readable</span>}</td>
                <td className="text-fg-secondary">{row.list.map(f => f.flow).join(', ')}</td>
                <td className="text-right font-medium tabular-nums">{fmtNumber(row.trello)}</td>
                <td className="text-right font-medium tabular-nums">{fmtNumber(row.jira)}</td>
                <td className="text-right">{row.limited > 0
                  ? <Badge tone={row.limited >= 5 ? 'red' : 'amber'} icon={AlertTriangle} title={`HTTP 429 today: Trello ${row.trello429}, Jira ${row.limited - row.trello429}`}>{fmtNumber(row.limited)} × 429</Badge>
                  : <span className="text-fg-muted tabular-nums">0</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="border-t border-line-subtle px-5 py-3 text-xs text-fg-muted">Requests sent today (UTC day), summed per Trello token. <InternalLink to="/credentials" className={textLink}>Manage credentials</InternalLink></p>
    </Disclosure>
  );
}

/** First run (or a shared account went missing): what this server still needs before a flow can be added. */
function SetupBanner({ instance, hasFlows }: { instance: InstanceResponse; hasFlows: boolean }) {
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4 p-5">
        <div className="min-w-0 space-y-3">
          <div className="space-y-0.5">
            <h2 className="text-title font-semibold tracking-[-0.01em]">{hasFlows ? 'Finish setup' : 'Welcome to JT Sync'}</h2>
            <p className="text-sm text-fg-secondary">{hasFlows ? 'New flows need three things on this server.' : 'Before your first flow, this server needs three things.'}</p>
          </div>
          <ul className="flex flex-wrap gap-x-6 gap-y-2">
            {setupSteps(instance).map(step => (
              <li key={step.n} className={cx('flex items-center gap-2 text-label font-medium', step.done ? 'text-fg-muted' : 'text-fg')}><StepMark step={step} />{step.need}</li>))}
          </ul>
        </div>
        <ButtonLink variant="primary" to="/setup">Complete Setup<ArrowRight aria-hidden className="size-4 shrink-0" /></ButtonLink>
      </div>
    </Card>
  );
}

export function Overview() {
  const { data, isPending, isError, error } = useFlows();
  const instance = useInstance();
  const now = useNow();
  const pause = useGlobalPauseControls(data?.flows ?? []);
  if (isPending) return <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">{[0, 1, 2, 3].map(i => <Skeleton key={i} className="h-56" />)}</div>;
  if (isError && !data) return <Notice tone="red">Could not load flows: {error.message}</Notice>;
  const flows = [...data.flows].sort((a, b) => attentionRank(a) - attentionRank(b) || a.label.localeCompare(b.label));
  const attention = flows.filter(needsAttention).length;
  const setupOpen = !!instance.data && !instance.data.setupComplete, firstFlow = flows.length === 0 && !!instance.data?.setupComplete;
  return (
    <div className="space-y-6">
      <PageHeader title="Sync flows"
        subtitle={<>{flows.length === 0 ? 'No flows yet' : attention ? `${attention} of ${flows.length} need attention` : `All ${flows.length} flows without attention items`} · refreshes every 15 s</>}
        actions={<>{flows.length > 0 && pause.button}{!firstFlow && <ButtonLink variant={setupOpen ? 'secondary' : 'primary'} to="/flows/new" icon={Plus}>Add Flow</ButtonLink>}</>} />
      {pause.banner}
      {isError && <Notice tone="red">Latest refresh failed: {error.message}. Showing the last good data.</Notice>}
      {setupOpen && <SetupBanner instance={instance.data!} hasFlows={flows.length > 0} />}
      {firstFlow ? (
        <Card>
          <div className="flex flex-col items-center gap-4 px-5 py-10 text-center">
            <div className="space-y-1">
              <h2 className="text-title font-semibold tracking-[-0.01em]">Connect your first board</h2>
              <p className="text-sm text-fg-muted">A flow keeps one Trello board and one Jira project in sync. Setup is complete, so you can add one now.</p>
            </div>
            <ButtonLink variant="primary" to="/flows/new" icon={Plus}>Add your first flow</ButtonLink>
          </div>
        </Card>
      ) : flows.length === 0 ? !setupOpen && <Card><Empty>No flows configured yet.</Empty></Card> : (
        <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {flows.map(flow => <FlowCard key={flow.flow} flow={flow} now={now} />)}
        </div>
      )}
      {flows.length > 0 && <RequestBudget flows={flows} />}
    </div>
  );
}
