// VS2 controls: pause and resume (instant), global pause, start, stop and reactivate as jobs with live output.
import { CirclePause, CirclePlay, LoaderCircle, Play, RotateCcw, Square, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { FlowSummary, Job } from '../../server/api-types.ts';
import { useGlobalPause, useJob, useJobs, usePause, useRefreshFlows, useStartJob } from './api.ts';
import { fmtDateTime } from './format.ts';
import { Button, Card, ConfirmDialog, IconButton, mono, Notice, StatusText, type Tone } from './ui.tsx';

export const GLOBAL = '*';
const message = (error: unknown) => error instanceof Error ? error.message : null;

// ---- Overview: global pause ---------------------------------------------------------------------
/**
 * Pause All Writes for the overview bar (button) and, while any flow carries the global pause, the banner with
 * Resume All and the result of the last call (banner). Both share the dialogs, which render with the banner.
 */
export function useGlobalPauseControls(flows: FlowSummary[]): { button: ReactNode; banner: ReactNode } {
  const mutation = useGlobalPause();
  const [dialog, setDialog] = useState<'pause' | 'resume' | null>(null);
  const paused = flows.filter(flow => flow.pause.some(p => p.scope === GLOBAL));
  const reasons = [...new Set(paused.map(flow => flow.pause.find(p => p.scope === GLOBAL)?.reason ?? 'paused'))];
  const result = mutation.data;
  // Reset when a dialog opens, not when it closes: the result notice stays after a successful call.
  const show = (kind: 'pause' | 'resume') => { mutation.reset(); setDialog(kind); };
  const close = () => setDialog(null);
  const confirm = (reason: string) => mutation.mutate({ paused: dialog === 'pause', reason: reason || undefined }, { onSuccess: () => setDialog(null) });
  const button = <Button variant="danger-subtle" icon={CirclePause} onClick={() => show('pause')}>Pause all writes</Button>;
  const banner = (
    <>
      {paused.length > 0 && (
        <Card tone="warning" className="flex flex-wrap items-center gap-4 px-5 py-3.5" role="alert">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-amber-500/12 text-amber-700 dark:text-amber-300"><CirclePause aria-hidden className="size-5" /></span>
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-semibold">Global pause: writes stopped on {paused.length} of {flows.length} flows</p>
            <p className="truncate text-fg-muted">{reasons.join(' · ')}</p>
          </div>
          <Button variant="primary" icon={CirclePlay} onClick={() => show('resume')}>Resume all</Button>
        </Card>
      )}
      {result && !mutation.isPending && result.results.some(r => !r.ok || (r.skipped && result.paused)) && (
        <Notice tone={result.ok ? 'amber' : 'red'}>
          {result.paused ? 'Pause all' : 'Resume all'}: {result.results.filter(r => !r.ok || (r.skipped && result.paused)).map(r => `${r.flow}: ${r.message}`).join(' · ')}
        </Notice>
      )}
      <ConfirmDialog open={dialog === 'pause'} title="Pause all writes" confirmLabel="Pause all writes" variant="danger" busy={mutation.isPending} error={message(mutation.error)}
        reason={{ label: 'Reason (optional)', placeholder: 'e.g. Incident: wrong status mapping' }} onConfirm={confirm} onClose={close}>
        <p>Sets the global pause on every flow that has run. Each engine checks it before every write: no more writes from the next check on. Engines keep running and reading; nothing restarts.</p>
        <p>A flow's own pause (for example a loop breaker) keeps its reason. Lift the global pause with Resume all on the overview.</p>
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'resume'} title="Resume all writes" confirmLabel="Resume all" busy={mutation.isPending} error={message(mutation.error)} onConfirm={confirm} onClose={close}>
        <p>Lifts the global pause on every flow. Flows with their own pause (loop breaker or a flow pause) stay paused until resumed on their page.</p>
      </ConfirmDialog>
    </>
  );
  return { button, banner };
}

// ---- Flow detail: jobs --------------------------------------------------------------------------
/** The flow's current job: one started here, or a running one found on load. */
export function useFlowJob(flow: string) {
  const [jobId, setJobIdState] = useState<string | null>(null);
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const refresh = useRefreshFlows();
  const jobs = useJobs(flow);
  const running = jobs.data?.jobs.find(job => job.status === 'running');
  useEffect(() => { if (!jobId && running && running.id !== dismissedId) setJobIdState(running.id); }, [jobId, running?.id, dismissedId]);
  const job = useJob(jobId);
  useEffect(() => { if (job.isError && jobId) void refresh(flow); }, [job.isError, jobId, flow]);
  const setJobId = (next: string | null) => {
    if (next === null) {
      setDismissedId(jobId);
      setJobIdState(null);
      void refresh(flow);
    } else {
      setDismissedId(null);
      setJobIdState(next);
    }
  };
  // A failed poll (for example 404 after a UI restart) never locks the controls: the server still refuses a
  // second job for the flow.
  const polling = !!jobId && !job.isError && (job.data?.status === 'running' || !job.data);
  const activeRunning = !!running && running.id !== dismissedId && !(job.isError && running.id === jobId);
  return { jobId, setJobId, job: job.data, error: job.isError ? message(job.error) ?? 'The job could not be read' : null, busy: polling || activeRunning };
}

const statusTone: Record<Job['status'], Tone> = { running: 'blue', succeeded: 'green', failed: 'red' };
const actionLabels: Record<Job['action'], string> = {
  start: 'Start flow', stop: 'Stop flow', reactivate: 'Reactivate pair', 'update-config': 'Apply configuration',
  'prepare-dry-run': 'Register draft & adoption dry run', 'activate-flow': 'Adopt & start sync', 'cancel-draft': 'Discard draft', 'remove-flow': 'Remove flow',
  'set-credentials': 'Set credentials', 'use-shared-credentials': 'Switch to shared accounts'
};
const actionLabel = (job: Job) => job.action === 'reactivate' ? `Reactivate pair ${job.pairId}`
  : job.action === 'set-credentials' ? (job.flow === 'shared' ? 'Rotate shared credentials' : `Set credentials of ${job.flow}`) : actionLabels[job.action];

const dismissButton = (onDismiss: () => void) => <IconButton icon={X} label="Dismiss" size="sm" onClick={onDismiss} className="-my-1 ml-auto" />;

/** Live output of a job, or the error of its last poll; refreshes the flow when it ends. */
export function JobPanel({ flow, job, error, onDismiss }: { flow: string; job: Job | undefined; error?: string | null; onDismiss?: () => void }) {
  const refresh = useRefreshFlows(), log = useRef<HTMLPreElement>(null), status = job?.status;
  useEffect(() => { if (status && status !== 'running') void refresh(flow); }, [job?.id, status, flow]);
  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }); }, [job?.logs.length]);
  if (!job) {
    if (!error) return null;
    return (
      <Card tone="danger">
        <div className="flex items-start gap-2 px-5 py-3.5">
          <div className="min-w-0 flex-1"><Notice tone="red">Job status unavailable: {error}</Notice></div>
          {onDismiss && dismissButton(onDismiss)}
        </div>
      </Card>
    );
  }
  return (
    <Card tone={job.status === 'failed' ? 'danger' : 'default'}>
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-subtle px-5 py-3">
        {job.status === 'running' && !error && <LoaderCircle aria-hidden className="size-4 animate-spin text-accent" />}
        <h2 className="text-sm font-semibold">{actionLabel(job)}</h2>
        <StatusText tone={statusTone[job.status]} className="capitalize">{job.status}</StatusText>
        <span className="text-xs text-fg-muted">by {job.operator ?? 'unknown'} · started {fmtDateTime(job.startedAt)}{job.finishedAt ? ` · finished ${fmtDateTime(job.finishedAt)}` : ''}</span>
        {onDismiss && (job.status !== 'running' || error) && dismissButton(onDismiss)}
      </header>
      <pre ref={log} aria-live="polite" className="max-h-64 overflow-auto rounded-b-xl bg-surface-subtle px-5 py-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-fg-secondary">
        {job.logs.length ? job.logs.join('\n') : 'Waiting for the host…'}
      </pre>
      {job.error && <div className="px-5 py-3"><Notice tone="red">{job.error}</Notice></div>}
      {error && <div className="px-5 py-3"><Notice tone="red">Job status unavailable: {error}</Notice></div>}
    </Card>
  );
}

// ---- Flow detail: header controls ---------------------------------------------------------------
/** Pause or resume the flow's own writes; stop or start its units. */
export function FlowControls({ summary: s, busy, onJob }: { summary: FlowSummary; busy: boolean; onJob: (jobId: string) => void }) {
  const pause = usePause(s.flow), job = useStartJob(s.flow);
  const [dialog, setDialog] = useState<'pause' | 'resume' | 'start' | 'stop' | null>(null);
  const own = s.pause.find(p => p.scope === s.flow), global = s.pause.find(p => p.scope === GLOBAL);
  const noState = s.health === 'never_started';
  const close = () => { setDialog(null); pause.reset(); job.reset(); };
  const run = (action: 'start' | 'stop') => job.mutate({ action }, { onSuccess: accepted => { setDialog(null); onJob(accepted.jobId); } });
  return (
    <div className="flex flex-wrap items-center gap-2">
      {own
        ? <Button variant="primary" icon={CirclePlay} onClick={() => setDialog('resume')}>Resume writes</Button>
        : <Button icon={CirclePause} onClick={() => setDialog('pause')} disabled={noState} title={noState ? 'This flow has never run: no state to pause' : undefined}>Pause writes</Button>}
      {s.serviceState !== 'active' && <Button variant="primary" icon={Play} onClick={() => setDialog('start')} disabled={busy}>Start flow</Button>}
      {s.serviceState !== 'inactive' && s.serviceState !== 'failed' && <Button variant="danger-subtle" icon={Square} onClick={() => setDialog('stop')} disabled={busy}>Stop flow</Button>}

      <ConfirmDialog open={dialog === 'pause'} title={`Pause writes of ${s.label}`} confirmLabel="Pause writes" variant="danger" busy={pause.isPending} error={message(pause.error)}
        reason={{ label: 'Reason (optional)', placeholder: 'e.g. Maintenance window' }}
        onConfirm={reason => pause.mutate({ paused: true, reason: reason || undefined }, { onSuccess: () => setDialog(null) })} onClose={close}>
        <p>Sets this flow's own pause. The engine checks it before every write; it keeps running and reading, nothing restarts. Your name is added to the reason.</p>
        {global && <p>The global pause is active as well; it stays until Resume all on the overview.</p>}
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'resume'} title={`Resume writes of ${s.label}`} confirmLabel="Resume writes" busy={pause.isPending} error={message(pause.error)}
        onConfirm={() => pause.mutate({ paused: false }, { onSuccess: () => setDialog(null) })} onClose={close}>
        <p>Lifts this flow's own pause{own?.reason ? <> (<q>{own.reason}</q>)</> : null}, also when a loop breaker set it. Check the cause first: a loop breaker pauses after repeated writes.</p>
        {global && <p className="font-medium text-amber-700 dark:text-amber-300">The global pause stays active: this flow writes again only after Resume all on the overview.</p>}
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'start'} title={`Start ${s.label}`} confirmLabel="Start flow" busy={job.isPending} error={message(job.error)} onConfirm={() => run('start')} onClose={close}>
        <p>Enables and starts <code className={mono}>{s.serviceUnit}</code> and its backup timer after checking the configuration and credentials, then waits up to 120 seconds for a completed cycle.</p>
        <p>A pause stays in force: a paused flow starts reading but does not write.</p>
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'stop'} title={`Stop ${s.label}`} confirmLabel="Stop flow" variant="danger" busy={job.isPending} error={message(job.error)} onConfirm={() => run('stop')} onClose={close}>
        <p>Stops and disables <code className={mono}>{s.serviceUnit}</code> and its backup timer, and waits until no process of the flow remains. Nothing is removed.</p>
        <p>To stop writes but keep reading, use Pause writes instead.</p>
      </ConfirmDialog>
    </div>
  );
}

/** The Reactivate confirmation for one pair. */
export function ReactivateDialog({ flow, pairId, onClose, onJob }: { flow: string; pairId: number | null; onClose: () => void; onJob: (jobId: string) => void }) {
  const job = useStartJob(flow);
  return (
    <ConfirmDialog open={pairId !== null} title={`Reactivate pair ${pairId ?? ''}`} confirmLabel="Reactivate" busy={job.isPending} error={message(job.error)}
      onConfirm={() => job.mutate({ action: 'reactivate', pairId: pairId! }, { onSuccess: accepted => { onClose(); job.reset(); onJob(accepted.jobId); } })}
      onClose={() => { job.reset(); onClose(); }}>
      <p>Stores both current sides as the new baseline, lifts the hold/suspension, sends no writes, and briefly restarts the flow.</p>
      <p>Check both records first: after the reactivation the next change on either side syncs again.</p>
    </ConfirmDialog>
  );
}

export function ReactivateButton({ reactivable, note, disabled, onClick }: { reactivable: boolean; note: string | null; disabled: boolean; onClick: () => void }) {
  if (!reactivable) return <span className="text-xs text-fg-muted" title={note ?? undefined}>{note ?? 'Not reactivable'}</span>;
  return <Button size="sm" icon={RotateCcw} onClick={onClick} disabled={disabled} title={disabled ? 'Another job of this flow is running' : undefined}>Reactivate</Button>;
}
