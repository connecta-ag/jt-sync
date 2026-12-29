// VS3 settings page (/flows/:flow/settings): a draft of the flow's editable configuration in five sections, a sticky
// bar with the write budget, and Review & Apply (engine validation, change summary, raw diff, update-config job).
// VS4: a danger zone at the bottom removes a stopped added flow (typed name confirmation, remove-flow job).
import { CalendarClock, FileDiff, Gauge, ListChecks, Puzzle, RotateCcw, ShieldCheck, Trash2, Users } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { ConfigFieldError, ConfigRequest, FlowConfigResponse, Job } from '../../server/api-types.ts';
import { ApiFailure, useApplyConfig, useDiscovery, useFlowConfig, useFlows, useJob, useRemoveFlow, useValidateConfig } from './api.ts';
import { JobPanel, useFlowJob } from './controls.tsx';
import { navigate, useLocation } from './router.ts';
import { FieldsSection, GeneralSection, LabelsSection, ListsSection, PeopleSection, type Discovered } from './settings-sections.tsx';
import { applyStatusDiscovery, applyUserDiscovery, asWritten, budget, canonical, intakeLimit, lineDiff, pruneOwner, sectionOf, type Draft, type SectionId } from './settings-model.ts';
import { Badge, Button, Card, CardHeader, CONTAINER, cx, dialogClass, DialogFooter, DialogTitle, Disclosure, Empty, Input, InternalLink, mono, Notice, PageHeader, Skeleton, StatusText, TabBar, textLink } from './ui.tsx';

const sections: { id: SectionId; label: string; icon: typeof Gauge }[] = [
  { id: 'general', label: 'General & sync', icon: Gauge },
  { id: 'lists', label: 'Lists & statuses', icon: ListChecks },
  { id: 'people', label: 'People', icon: Users },
  { id: 'labels', label: 'Labels & due dates', icon: CalendarClock },
  { id: 'fields', label: 'Custom & footer fields', icon: Puzzle }
];
const message = (error: unknown) => error instanceof Error ? error.message : null;

function discovered<T>(mutation: { data: T | undefined; isPending: boolean; error: Error | null }, run: () => void, notes?: string[]): Discovered<T> {
  return { data: mutation.data, pending: mutation.isPending, error: message(mutation.error), run, notes };
}

export function FlowSettingsPage({ flow }: { flow: string }) {
  const query = useFlowConfig(flow), job = useFlowJob(flow), { search } = useLocation();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [errors, setErrors] = useState<ConfigFieldError[]>([]);
  const [reviewing, setReviewing] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const statuses = useDiscovery(flow, 'statuses'), users = useDiscovery(flow, 'users'), fields = useDiscovery(flow, 'fields');
  const data = query.data;
  // Discovery results are applied with a functional update; their notes come from the same pure function on the latest draft.
  const latest = useRef(draft);
  latest.current = draft;
  // The draft starts from the configuration read on this visit, not from a cached one that a job may have replaced.
  useEffect(() => { if (data && !draft && !query.isFetching && !query.isError) setDraft(structuredClone(data.config)); }, [data, draft, query.isFetching, query.isError]);
  const dirty = !!data && !!draft && canonical(asWritten(draft)) !== canonical(data.config);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  if (query.isPending || (!draft && query.isFetching)) return <div className="space-y-6"><Skeleton className="h-16" /><Skeleton className="h-96" /></div>;
  if (query.isError || !data) {
    return query.error instanceof ApiFailure && query.error.status === 404
      ? <Card><Empty>No flow named “{flow}”. <InternalLink to="/" className={textLink}>Back to all flows</InternalLink></Empty></Card>
      : <Notice tone="red">Could not load the configuration: {message(query.error)}</Notice>;
  }
  if (!draft) return null;

  // Every edit keeps the owner field valid against the people table (pruneOwner).
  const update = (change: (d: Draft) => void) => { setErrors([]); setDraft(current => { const next = structuredClone(current!); change(next); pruneOwner(next); return next; }); };
  const requested = search.get('section') as SectionId | null;
  const section: SectionId = requested && sections.some(s => s.id === requested) ? requested : 'general';
  const errorsOf = (id: SectionId) => errors.filter(e => sectionOf(e.path) === id);
  const reload = async () => { const result = await query.refetch(); if (result.data) setDraft(structuredClone(result.data.config)); setErrors([]); setNotes([]); setFresh(new Set()); };
  const b = budget(draft);
  const base = { draft, update, readOnly: false };
  return (
    <>
      <div className="space-y-6 pb-24">
        <PageHeader back={{ to: `/flows/${flow}?tab=config`, label: data.label }}
          title={<>Settings<span className="font-normal text-fg-muted">·</span>{data.label}</>}
          subtitle={<span className="font-mono text-xs">{data.flow}</span>} />
        <JobPanel flow={flow} job={reviewing ? undefined : job.job} error={reviewing ? null : job.error} onDismiss={() => job.setJobId(null)} />
        <TabBar label="Settings sections" idPrefix="settings-tab" controls={() => 'settings-panel'} selected={section}
          onSelect={id => navigate(`/flows/${flow}/settings?section=${id}`, { replace: true })}
          tabs={sections.map(t => { const count = errorsOf(t.id).length; return { ...t, count: count || undefined, countTone: 'red' as const }; })} />
        <div role="tabpanel" id="settings-panel" aria-labelledby={`settings-tab-${section}`}>
          {section === 'general' && <GeneralSection {...base} errors={errorsOf('general')} info={data} />}
          {section === 'lists' && <ListsSection {...base} errors={errorsOf('lists')} found={discovered(statuses, () => statuses.mutate(undefined, {
            onSuccess: found => { setNotes(applyStatusDiscovery(structuredClone(latest.current!), found)); update(d => { applyStatusDiscovery(d, found); }); }
          }), notes)} />}
          {section === 'people' && <PeopleSection {...base} errors={errorsOf('people')} fresh={fresh} found={discovered(users, () => users.mutate(undefined, {
            onSuccess: found => { const added = applyUserDiscovery(structuredClone(latest.current!), found); setFresh(prev => new Set([...prev, ...added])); update(d => { applyUserDiscovery(d, found); }); }
          }))} fields={discovered(fields, () => fields.mutate())} />}
          {section === 'labels' && <LabelsSection {...base} errors={errorsOf('labels')} />}
          {section === 'fields' && <FieldsSection {...base} errors={errorsOf('fields')} found={discovered(fields, () => fields.mutate())} />}
        </div>
        <DangerZone flow={flow} label={data.label} serviceState={data.serviceState} />
      </div>
      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-chrome shadow-[0_-4px_16px_-8px_rgb(15_23_42/0.12)] dark:shadow-[0_-6px_20px_-8px_rgb(0_0_0/0.45)]">
        <div className={cx(CONTAINER, 'flex flex-wrap items-center gap-x-4 gap-y-2 py-3')}>
          <StatusText tone={dirty ? 'amber' : 'slate'}>{dirty ? 'Unsaved changes' : 'No changes'}</StatusText>
          <Badge tone={b.ok ? 'green' : 'red'} icon={Gauge} title="Intake per cycle × worst-case writes per new record (limit 40 of 50 writes per cycle)">Write budget {b.total} / {intakeLimit}</Badge>
          {job.busy && <Badge tone="blue">A job of this flow is running</Badge>}
          <div className="ml-auto flex flex-wrap gap-2">
            <Button icon={RotateCcw} disabled={!dirty} onClick={() => { setDraft(structuredClone(data.config)); setErrors([]); setNotes([]); setFresh(new Set()); }}>Discard</Button>
            <Button variant="primary" icon={ShieldCheck} disabled={!dirty || job.busy} onClick={() => setReviewing(true)}>Review & Apply</Button>
          </div>
        </div>
      </div>
      <ReviewDialog open={reviewing} flow={flow} info={data} request={{ version: data.version, config: draft }} job={job}
        onErrors={setErrors} onReload={reload} onClose={() => setReviewing(false)} />
    </>
  );
}

function RawDiff({ before, after }: { before: string; after: string }) {
  const lines = lineDiff(before, after);
  return (
    <pre className="max-h-72 overflow-auto rounded-lg border border-line-subtle bg-surface-subtle py-2 font-mono text-xs leading-relaxed">
      {lines.map((l, i) => (
        <div key={i} className={cx('px-3', l.kind === '+' && 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300', l.kind === '-' && 'bg-red-500/10 text-red-800 dark:text-red-300', l.kind === '…' && 'text-fg-muted')}>
          {l.kind === '…' ? '  …' : `${l.kind} ${l.text}`}
        </div>))}
    </pre>
  );
}

/** Validates on open; Apply starts the update-config job and follows it here until it ends. */
function ReviewDialog({ open, flow, info, request, job, onErrors, onReload, onClose }: {
  open: boolean; flow: string; info: FlowConfigResponse; request: ConfigRequest; job: ReturnType<typeof useFlowJob>;
  onErrors: (errors: ConfigFieldError[]) => void; onReload: () => Promise<void>; onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null), id = useId();
  const validate = useValidateConfig(flow), apply = useApplyConfig(flow);
  const [jobId, setJobId] = useState<string | null>(null);
  const handled = useRef<string | null>(null);
  const ours: Job | undefined = jobId && job.job?.id === jobId ? job.job : undefined;
  const running = !!jobId && (!ours || ours.status === 'running') && !job.error;
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setJobId(null); validate.reset(); apply.reset(); dialog.showModal();
      validate.mutate(request, { onSuccess: result => onErrors(result.errors) });
    } else if (!open && dialog.open) dialog.close();
  }, [open]);
  useEffect(() => {
    if (ours && ours.status === 'succeeded' && handled.current !== ours.id) { handled.current = ours.id; void onReload(); }
  }, [ours?.status, ours?.id]);
  const close = () => { if (!running) onClose(); };
  const result = validate.data, failure = validate.error;
  const stale = (failure instanceof ApiFailure && failure.code === 'config_changed')
    || (apply.error instanceof ApiFailure && apply.error.code === 'config_changed');
  return (
    <dialog ref={ref} aria-labelledby={`${id}-title`} onClose={onClose} onCancel={event => { if (running) event.preventDefault(); }}
      onClick={event => { if (event.target === ref.current) close(); }} className={cx(dialogClass, 'w-[min(48rem,calc(100vw-2rem))]')}>
      <div className="space-y-4 px-6 py-5">
        <DialogTitle id={`${id}-title`}><FileDiff aria-hidden className="size-5 text-fg-muted" />Review & apply · {info.label}</DialogTitle>
        {validate.isPending && <p className="text-sm text-fg-muted">Validating with the engine's rules…</p>}
        {failure && <Notice tone="red">{message(failure)}</Notice>}
        {stale && <Button icon={RotateCcw} onClick={() => { void onReload(); onClose(); }}>Reload the installed configuration (drops your edits)</Button>}
        {result && !result.valid && (
          <div className="space-y-2">
            <Notice tone="red">The engine refuses this configuration. Fix these points, then review again:</Notice>
            <ul className="list-disc space-y-1 pl-6 text-sm">{result.errors.map((e, i) => <li key={i}>{e.message}{e.path && <span className="ml-1 font-mono text-xs text-fg-muted">({e.path})</span>}</li>)}</ul>
          </div>)}
        {result?.valid && !result.changed && <Notice tone="slate">Nothing to apply: the edited configuration equals the installed one.</Notice>}
        {result?.valid && result.changed && (
          <>
            <section className="space-y-2">
              <h3 className="text-sm font-semibold">Changes</h3>
              <ul className="space-y-1 text-sm">{result.diff.summary.map((line, i) => <li key={i} className="rounded-md border border-line-subtle bg-surface-subtle px-3 py-1.5">{line}</li>)}</ul>
              {!result.diff.summary.length && <p className="text-sm text-fg-muted">Only formatting or ordering changed; see the raw diff.</p>}
            </section>
            <p className="text-sm leading-6 text-fg-secondary">
              Write budget: {result.worstCycleWrites} of {result.intakeLimit} writes per cycle ({result.intakeWorstCase} per new record).{' '}
              {result.willRestart ? 'The flow runs: applying stops it briefly, installs the configuration (checked again by the installed release) and starts it again, waiting for the first cycle.'
                : result.serviceState === 'unknown' ? 'If the flow runs, applying stops it briefly and starts it again; a stopped flow stays stopped.'
                : 'The flow is stopped: applying installs the configuration and leaves it stopped.'}
            </p>
            <Disclosure summary="Raw JSON diff (host paths omitted)"><RawDiff before={result.diff.beforeJson} after={result.diff.afterJson} /></Disclosure>
          </>)}
        {apply.error && <Notice tone="red">{message(apply.error)}</Notice>}
        {jobId && <JobPanel flow={flow} job={ours} error={job.error} onDismiss={() => { job.setJobId(null); onClose(); }} />}
        {ours?.status === 'succeeded' && <Notice tone="green" icon={ShieldCheck}>Configuration applied. The page now shows the installed configuration.</Notice>}
      </div>
      <DialogFooter>
          <Button onClick={close} disabled={running}>{ours && ours.status !== 'running' ? 'Close' : 'Cancel'}</Button>
          {!jobId && <Button variant="primary" icon={ShieldCheck} disabled={validate.isPending || !result?.valid || !result.changed || apply.isPending || job.busy}
            onClick={() => apply.mutate(request, { onSuccess: accepted => { setJobId(accepted.jobId); job.setJobId(accepted.jobId); } })}>
            {apply.isPending ? 'Starting…' : result?.willRestart ? 'Apply and restart flow' : 'Apply configuration'}
          </Button>}
      </DialogFooter>
    </dialog>
  );
}


/** VS4: removes a stopped added flow (configuration and credentials); its state file, backups and adoption files stay. */
function DangerZone({ flow, label, serviceState }: { flow: string; label: string; serviceState: FlowConfigResponse['serviceState'] }) {
  const summary = useFlows().data?.flows.find(f => f.flow === flow);
  const running = (summary?.serviceState ?? serviceState) === 'active' || summary?.enabled === true;
  const ref = useRef<HTMLDialogElement>(null), id = useId();
  const [typed, setTyped] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const remove = useRemoveFlow(), job = useJob(jobId);
  const busy = remove.isPending || job.data?.status === 'running';
  useEffect(() => { if (job.data?.status === 'succeeded') { ref.current?.close(); navigate('/'); } }, [job.data?.status]);
  const open = () => { setTyped(''); setJobId(null); remove.reset(); ref.current?.showModal(); };
  return (
    <Card tone="danger">
      <CardHeader title={<span className="text-red-700 dark:text-red-300">Danger zone: Remove flow</span>} />
      <div className="flex flex-wrap items-center gap-4 px-5 py-4 text-sm">
        <p className="min-w-0 flex-1 leading-6 text-fg-secondary">
          Removes the configuration and credentials of {label} from the host and its approval entry. The state file, backups and adoption files stay.
          {running && <span className="mt-1 block font-medium text-amber-700 dark:text-amber-300">The flow runs or is enabled: stop it on its page first.</span>}
        </p>
        <Button variant="danger" icon={Trash2} disabled={running} onClick={open}>Remove flow…</Button>
      </div>
      <dialog ref={ref} aria-labelledby={`${id}-title`} onCancel={event => { if (busy) event.preventDefault(); }}
        className={cx(dialogClass, 'w-[min(32rem,calc(100vw-2rem))]')}>
        <form method="dialog" onSubmit={event => { event.preventDefault(); if (typed === flow && !busy) remove.mutate({ flow }, { onSuccess: accepted => setJobId(accepted.jobId) }); }}>
          <div className="space-y-4 px-6 py-5">
            <DialogTitle id={`${id}-title`}>Remove flow {label}?</DialogTitle>
            <p className="text-sm leading-6 text-fg-secondary">Type <code className={cx(mono, 'rounded bg-surface-muted px-1.5 py-0.5 text-fg')}>{flow}</code> to confirm. Starting it again later needs the onboarding wizard.</p>
            <Input autoFocus mono value={typed} onChange={event => setTyped(event.target.value)} aria-label="Flow name" className="w-full" disabled={!!jobId} />
            {remove.error && <Notice tone="red">{remove.error.message}</Notice>}
            {jobId && <JobPanel flow={flow} job={job.data} error={job.isError ? job.error.message : null} onDismiss={() => setJobId(null)} />}
          </div>
          <DialogFooter>
            <Button onClick={() => ref.current?.close()} disabled={busy}>Cancel</Button>
            <Button type="submit" variant="danger" icon={Trash2} disabled={typed !== flow || busy || job.data?.status === 'succeeded'}>{busy ? 'Removing…' : 'Remove flow'}</Button>
          </DialogFooter>
        </form>
      </dialog>
    </Card>
  );
}
