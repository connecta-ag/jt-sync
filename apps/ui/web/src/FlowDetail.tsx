import { ArrowRight, PauseCircle, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { FlowDetail, FlowSummary } from '../../server/api-types.ts';
import { ApiFailure, useCancelDraft, useFlow } from './api.ts';
import { fmtDateTime, fmtDuration, fmtNumber, relative, useNow } from './format.ts';
import { navigate, useLocation } from './router.ts';
import { CompleteAdoptionAction, CompleteAdoptionNotice, FlowControls, JobPanel, ReactivateDialog, useFlowJob } from './controls.tsx';
import { quietCompleteAdoption } from './onboarding-model.ts';
import { ConfigTab, IssuesTab, PairsTab, WritesTab } from './tabs.tsx';
import { Badge, Button, ButtonLink, Card, ConfirmDialog, Disclosure, Empty, HealthBadge, InternalLink, mono, Notice, PageHeader, Skeleton, Stat, SyncBridge, TabBar, textLink } from './ui.tsx';

const tabs = [
  { id: 'issues', label: 'Issues & Holds' },
  { id: 'writes', label: 'Recent Writes' },
  { id: 'pairs', label: 'Pairs' },
  { id: 'config', label: 'Configuration' }
] as const;
type TabId = typeof tabs[number]['id'];

/** What needs a person, as on the overview. Suspended pairs (archived cards) are listed on the tab but are no issue. */
export const issueCount = (d: FlowDetail) => d.heldFields.length + d.recordHolds.length + d.intake.held.length
  + d.unmappedPeople.length + d.unmappedLabels.length;

const counters = (c: FlowDetail['summary']['requestsTodayUtc']['jira']) => [c.rateLimited && `${c.rateLimited} × 429`, c.serverErrors && `${c.serverErrors} × 5xx`,
  c.timeouts && `${c.timeouts} timeouts`, c.readRetries && `${c.readRetries} retries`].filter(Boolean).join(' · ') || 'no errors';

/** Four day-to-day figures; service, poll and cycle bookkeeping behind "Runtime details". */
function MetricBar({ detail, now }: { detail: FlowDetail; now: number }) {
  const s = detail.summary, cycle = s.lastCycle, { jira, trello } = s.requestsTodayUtc;
  const errorHint = (c: typeof jira) => <span className={c.rateLimited || c.serverErrors ? 'text-red-600 dark:text-red-400' : undefined}>{counters(c)}</span>;
  const runtime: [string, ReactNode][] = [
    ['Service', <><span className="font-mono text-xs">{s.serviceState}</span> ({s.enabled === null ? 'enablement unknown' : s.enabled ? 'enabled' : 'not enabled'})</>],
    ['Poll', <>{fmtDuration(s.pollIntervalMs)} (stale after {fmtDuration(s.staleAfterMs)})</>],
    ['Completed cycles', <>{cycle ? fmtNumber(cycle.completedCycles) : '0'}{s.enabledAt ? ` since ${fmtDateTime(s.enabledAt)}` : ''}</>],
    ['Unit', <span className="font-mono text-xs">{s.serviceUnit}</span>],
    ['Flow id', <span className="font-mono text-xs">{s.flow}</span>]
  ];
  return (
    <Card>
      <dl className="grid grid-cols-2 gap-y-4 py-4 lg:grid-cols-4 lg:divide-x lg:divide-line-subtle [&>div]:px-5">
        <Stat label="Last cycle" value={cycle ? <span title={fmtDateTime(cycle.finishedAt ?? cycle.startedAt)}>{relative(cycle.finishedAt ?? cycle.startedAt, now)}</span> : 'never'}
          hint={cycle ? <span className={cycle.status === 'failed' ? 'text-red-600 dark:text-red-400' : undefined}>{cycle.status}{cycle.finishedAt ? '' : `, started ${relative(cycle.startedAt, now)}`}</span> : undefined} />
        <Stat label="Synced pairs" value={fmtNumber(s.counts.pairs)} hint={s.counts.suspendedPairs ? `${fmtNumber(s.counts.suspendedPairs)} suspended` : 'none suspended'} />
        <Stat label={<span title={`UTC day ${s.requestsTodayUtc.day}`}>Jira requests today</span>} value={fmtNumber(jira.requestsSent)} hint={errorHint(jira)} />
        <Stat label={<span title={`UTC day ${s.requestsTodayUtc.day}`}>Trello requests today</span>} value={fmtNumber(trello.requestsSent)} hint={errorHint(trello)} />
      </dl>
      <div className="border-t border-line-subtle px-5 py-3">
        <Disclosure summary={<span className="text-label">Runtime details</span>}>
          <dl className="flex flex-wrap gap-x-6 gap-y-2 pb-1 text-label">
            {runtime.map(([k, v]) => <div key={k} className="flex items-baseline gap-1.5"><dt className="text-fg-muted">{k}</dt><dd className="text-fg-secondary">{v}</dd></div>)}
          </dl>
        </Disclosure>
      </div>
    </Card>
  );
}

const message = (error: unknown) => error instanceof Error ? error.message : null;

/** A stopped wizard draft that never ran: continue its setup (adoption first) or discard it. */
function DraftNotice({ summary: s, busy, onJob }: { summary: FlowSummary; busy: boolean; onJob: (jobId: string) => void }) {
  const cancel = useCancelDraft();
  const [confirm, setConfirm] = useState(false);
  const close = () => { setConfirm(false); cancel.reset(); };
  return (
    <>
      <Notice tone="blue">
        <p className="font-medium">This flow is a draft of the onboarding wizard and has never run.</p>
        <p className="text-fg-secondary">Its mappings and adoption dry run are saved on the host. Continue the setup to check the mappings, run the dry run again and go live.
          It cannot simply be started: a plain start would sync without adopting the pairs that already exist.</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <ButtonLink variant="primary" size="sm" iconEnd={ArrowRight} to={`/flows/new?draft=${s.flow}`}>Continue setup</ButtonLink>
          <Button variant="danger-subtle" size="sm" icon={Trash2} disabled={busy} onClick={() => setConfirm(true)}>Discard draft</Button>
        </div>
      </Notice>
      <ConfirmDialog open={confirm} title={`Discard draft ${s.label}`} confirmLabel="Discard draft" variant="danger" busy={cancel.isPending} error={message(cancel.error)}
        onConfirm={() => cancel.mutate({ flow: s.flow }, { onSuccess: accepted => { close(); onJob(accepted.jobId); } })} onClose={close}>
        <p>Removes the stopped draft from the host: its configuration, its copy of the credentials, its adoption plan and dry run, and its registry entry. Trello and Jira stay untouched.</p>
        <p>Afterwards the board and the project can be onboarded again.</p>
      </ConfirmDialog>
    </>
  );
}

export function FlowDetailPage({ flow }: { flow: string }) {
  const { data, isPending, isError, error } = useFlow(flow);
  const { search } = useLocation();
  const now = useNow();
  const job = useFlowJob(flow);
  const [reactivate, setReactivate] = useState<number | null>(null);
  // A discarded draft has no page any more.
  const discarded = job.job?.action === 'cancel-draft' && job.job.status === 'succeeded';
  useEffect(() => { if (discarded) navigate('/'); }, [discarded]);
  if (isPending) return <div className="space-y-6"><Skeleton className="h-16" /><Skeleton className="h-24" /><Skeleton className="h-72" /></div>;
  if (isError && !data) {
    return error instanceof ApiFailure && error.status === 404
      ? <Card><Empty>No flow named “{flow}”. <InternalLink to="/" className={textLink}>Back to all flows</InternalLink></Empty></Card>
      : <Notice tone="red">Could not load the flow: {error.message}</Notice>;
  }
  const s = data.summary, issues = issueCount(data);
  const requested = search.get('tab') as TabId | null;
  const tab: TabId = requested && tabs.some(t => t.id === requested) ? requested : issues > 0 ? 'issues' : 'writes';
  const select = (id: TabId) => navigate(`/flows/${flow}?tab=${id}`, { replace: true });
  const counts: Record<TabId, number | undefined> = { issues, writes: undefined, pairs: s.counts.pairs, config: undefined };
  return (
    <div className="space-y-6">
      <PageHeader back={{ to: '/', label: 'All flows' }}
        title={<>{s.label}<HealthBadge health={s.health} running={s.lastCycle?.status === 'running'} />
          {s.dryRun && <Badge tone="amber">Dry run</Badge>}</>}
        subtitle={<SyncBridge jiraUrl={s.jiraUrl} projectKey={s.projectKey} trelloUrl={s.trelloUrl} boardShortLink={s.boardShortLink} size="md" />}
        actions={<>
          <ButtonLink to={`/flows/${flow}/settings`} icon={SlidersHorizontal}>Settings</ButtonLink>
          <FlowControls summary={s} busy={job.busy} onJob={job.setJobId} />
        </>} />
      <JobPanel flow={flow} job={job.job} error={job.error} onDismiss={() => job.setJobId(null)} />
      <ReactivateDialog flow={flow} pairId={reactivate} onClose={() => setReactivate(null)} onJob={job.setJobId} />
      {isError && <Notice tone="red">Latest refresh failed: {error.message}. Showing the last good data.</Notice>}
      {s.error && <Notice tone="red">{s.error}</Notice>}
      {s.pause.map(p => <Notice key={p.scope} tone="amber" icon={PauseCircle}>
        <strong>{p.scope === '*' ? 'Global pause' : 'Flow paused'}:</strong> {p.reason ?? 'no reason recorded'}
        <span className="block text-xs text-fg-muted">{p.scope === '*' ? 'Set by Pause all writes; lifted only by Resume all on the overview.' : 'This flow\'s own pause (also set by a loop breaker); lifted by Resume writes above.'}</span>
      </Notice>)}
      {data.adoptionWaiting > 0 && <CompleteAdoptionNotice summary={s} waiting={data.adoptionWaiting} busy={job.busy} onJob={job.setJobId} />}
      {s.health === 'stale' && <Notice tone="red">No cycle finished in the last {fmtDuration(s.staleAfterMs)}. Check <code className={mono}>journalctl -u {s.serviceUnit}</code>.</Notice>}
      {s.draft && <DraftNotice summary={s} busy={job.busy} onJob={job.setJobId} />}
      {s.health === 'never_started' && !s.draft && <Notice tone="slate">This flow is configured but has no state yet: its engine has never run.</Notice>}
      <MetricBar detail={data} now={now} />
      <div>
        <TabBar label="Flow sections" idPrefix="tab" controls={id => `panel-${id}`} selected={tab} onSelect={select}
          tabs={tabs.map(t => ({ id: t.id, label: t.label, count: counts[t.id], countTone: t.id === 'issues' && issues > 0 ? 'amber' as const : undefined }))} />
        <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="pt-5">
          {tab === 'issues' && <IssuesTab detail={data} now={now} actionsBusy={job.busy} onReactivate={setReactivate}
            suspendedAction={quietCompleteAdoption(data, job.busy) ? <CompleteAdoptionAction summary={s} onJob={job.setJobId} /> : undefined} />}
          {tab === 'writes' && <WritesTab flow={flow} now={now} />}
          {tab === 'pairs' && <PairsTab flow={flow} />}
          {tab === 'config' && <ConfigTab detail={data} />}
        </div>
      </div>
    </div>
  );
}
