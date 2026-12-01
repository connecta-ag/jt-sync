// VS5 credentials: who each credential file signs in as (live whoami), the shared default accounts with set and
// rotate (fan-out to every flow on the previous shared token), and per flow: switch to shared or set its own.
// Values are typed into password fields and sent once (verify, then save); the server never returns them.
import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, KeyRound, RefreshCw, Share2, ShieldCheck } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { CredentialCandidate, CredentialIdentity, CredentialsResponse, FlowCredentials, ProviderName, SharedCredential } from '../../server/api-types.ts';
import { useCredentials, useInstance, useJob, useSetCredentials, useTestCredentials, useUseShared } from './api.ts';
import { JobPanel } from './controls.tsx';
import { fmtDateTime } from './format.ts';
import { Button, Card, CardHeader, ConfirmDialog, cx, dialogClass, DialogFooter, DialogTitle, Empty, FormField, Input, Notice, PageHeader, Skeleton, StatusDot, type Tone } from './ui.tsx';

const names: Record<ProviderName, string> = { jira: 'Jira', trello: 'Trello' };
const message = (error: unknown) => error instanceof Error ? error.message : null;
const statusTone: Record<CredentialIdentity['status'], Tone> = { ok: 'green', missing: 'slate', invalid: 'red' };
const statusLabel: Record<CredentialIdentity['status'], string> = { ok: 'Verified', missing: 'Not set', invalid: 'Refused' };

function Fingerprint({ value }: { value: string | null }) {
  if (!value) return null;
  return <span className="font-mono text-caption text-fg-muted" title="Fingerprint: first 12 hex digits of SHA-256 over the credential variables (not reversible)">{value}</span>;
}
/** Dot and account name first; status word, username, fingerprint and source as one quiet line below. */
function Identity({ id, source }: { id: CredentialIdentity; source?: string }) {
  const meta = [id.account?.username, statusLabel[id.status]].filter(Boolean);
  return (
    <div className="min-w-0">
      <p className="flex min-w-0 items-center gap-2 text-sm font-medium">
        <StatusDot tone={statusTone[id.status]} />
        <span className="truncate" title={id.account?.accountId}>{id.account ? id.account.displayName || id.account.accountId : statusLabel[id.status]}</span>
      </p>
      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 pl-4 text-xs text-fg-muted">
        {id.account && <span>{meta.join(' · ')}</span>}
        <Fingerprint value={id.fingerprint} />
        {source && <span>{source}</span>}
      </p>
      {id.error && <p className="mt-1 pl-4 text-xs text-red-700 dark:text-red-300">{id.error}</p>}
    </div>
  );
}

/** The credential form in a native modal dialog: verify, then save as a host job whose output streams here. */
function CredentialDialog({ open, target, provider, shared, onClose }: {
  open: boolean; target: string; provider: ProviderName; shared: SharedCredential | null; onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null), id = useId(), client = useQueryClient();
  const test = useTestCredentials(), save = useSetCredentials(), instance = useInstance();
  const [first, setFirst] = useState(''), [token, setToken] = useState(''), [jobId, setJobId] = useState<string | null>(null);
  const job = useJob(jobId);
  const running = !!jobId && (job.data?.status === 'running' || (!job.data && !job.isError));
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) { setFirst(''); setToken(''); setJobId(null); test.reset(); save.reset(); dialog.showModal(); }
    else if (!open && dialog.open) dialog.close();
  }, [open]);
  useEffect(() => {
    if (job.data && job.data.status !== 'running') {
      for (const key of ['instance', 'credentials', 'flows', 'onboarding-sources']) void client.invalidateQueries({ queryKey: [key] });
    }
  }, [job.data?.status]);
  const candidate = (): CredentialCandidate => provider === 'jira' ? { provider, email: first.trim(), apiToken: token.trim() } : { provider, apiKey: first.trim(), apiToken: token.trim() };
  const edited = () => { test.reset(); save.reset(); };
  const verified = test.data?.ok ? test.data.account : null;
  const busy = test.isPending || save.isPending;
  const close = () => { if (!running && !save.isPending) onClose(); };
  const fanOut = target === 'shared' ? shared?.matchingFlows ?? [] : [];
  return (
    <dialog ref={ref} aria-labelledby={`${id}-title`} onClose={onClose} onCancel={event => { if (running || save.isPending) event.preventDefault(); }}
      className={cx(dialogClass, 'w-[min(40rem,calc(100vw-2rem))]')}>
      <form onSubmit={event => { event.preventDefault(); if (verified && !save.isPending && !jobId) save.mutate({ target, ...candidate() }, { onSuccess: accepted => { setJobId(accepted.jobId); setToken(''); setFirst(''); save.reset(); } }); }}
        autoComplete="off">
        <div className="space-y-5 px-6 py-5">
        <DialogTitle id={`${id}-title`}>{target === 'shared' ? `Set or rotate the shared ${names[provider]} account` : `${names[provider]} credentials of ${target}`}</DialogTitle>
        {!jobId && <>
          <div className="space-y-3 text-sm leading-6 text-fg-secondary">
            <p>The values are checked with one read-only request to {names[provider]} and written {instance.data?.runtimeMode === 'supervisor' ? 'as a private file (mode 600)' : 'by the host helper as a root-owned file (mode 640)'}. They are never shown again.</p>
            {target === 'shared' && (fanOut.length
              ? <Notice tone="amber">{fanOut.length} {fanOut.length === 1 ? 'flow uses' : 'flows use'} the current shared {names[provider]} credentials ({fanOut.join(', ')}). They get the new ones automatically; running flows restart.</Notice>
              : <Notice tone="blue" icon={Share2}>No flow uses the current shared {names[provider]} credentials: only the shared file changes. Switch flows to it from the table below.</Notice>)}
            {target !== 'shared' && <p>A running flow restarts with the new credentials and must complete a cycle.</p>}
          </div>
          <div className="space-y-4">
            <FormField label={provider === 'jira' ? 'Account e-mail' : 'API key'}>
              {field => <Input {...field} mono value={first} disabled={busy} onChange={event => { setFirst(event.target.value); edited(); }} type={provider === 'jira' ? 'email' : 'password'} required spellCheck={false}
                autoComplete="off" placeholder={provider === 'jira' ? 'sync-bot@example.com' : '32 hex characters'} className="w-full" />}
            </FormField>
            <FormField label="API token">
              {field => <Input {...field} mono value={token} disabled={busy} onChange={event => { setToken(event.target.value); edited(); }} type="password" required spellCheck={false} autoComplete="new-password" className="w-full" />}
            </FormField>
          </div>
          {verified && <Notice tone="green" icon={CheckCircle2}>Signs in as <strong>{verified.displayName || verified.accountId}</strong>{verified.username ? ` (${verified.username})` : ''}.</Notice>}
          {test.data && !test.data.ok && <Notice tone="red">{test.data.error}</Notice>}
          {(test.error || save.error) && <Notice tone="red">{message(test.error ?? save.error)}</Notice>}
        </>}
        {jobId && <JobPanel flow={target} job={job.data} error={job.isError ? message(job.error) : null} />}
        </div>
        {!jobId && <DialogFooter>
            <Button onClick={close}>Cancel</Button>
            <Button icon={ShieldCheck} disabled={!first.trim() || !token.trim() || test.isPending} onClick={() => test.mutate({ ...candidate(), target })}>{test.isPending ? 'Verifying…' : 'Verify credentials'}</Button>
            <Button type="submit" variant="primary" icon={KeyRound} disabled={!verified || save.isPending}
              title={verified ? undefined : 'Verify the credentials first'}>{save.isPending ? 'Saving…' : target === 'shared' && fanOut.length ? `Save and update ${fanOut.length} ${fanOut.length === 1 ? 'flow' : 'flows'}` : 'Save'}</Button>
        </DialogFooter>}
        {jobId && <DialogFooter><Button onClick={onClose} disabled={running}>{running ? 'Running…' : 'Close'}</Button></DialogFooter>}
      </form>
    </dialog>
  );
}

function SharedCard({ provider, shared, onEdit }: { provider: ProviderName; shared: SharedCredential; onEdit: () => void }) {
  return (
    <Card className="flex flex-col">
      <CardHeader as="h3" title={<>{names[provider]} shared account</>} aside={<Button size="sm" icon={KeyRound} onClick={onEdit}>{shared.status === 'missing' ? 'Set' : 'Rotate'}</Button>} />
      <div className="flex flex-1 flex-col gap-4 px-5 py-4">
        <Identity id={shared} />
        <p className="border-t border-line-subtle pt-3 text-label text-fg-secondary">
          {shared.status === 'missing' ? 'No shared credentials yet. New flows and Switch to shared use them once set.'
            : `${shared.matchingFlows.length} ${shared.matchingFlows.length === 1 ? 'flow uses' : 'flows use'} these credentials${shared.matchingFlows.length ? `: ${shared.matchingFlows.join(', ')}` : ''}.`}
        </p>
      </div>
    </Card>
  );
}

function ProviderCell({ id, usesShared, sharedOk, onEdit }: { id: CredentialIdentity; usesShared: boolean; sharedOk: boolean; onEdit: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <Identity id={id} source={id.status !== 'missing' && sharedOk ? (usesShared ? 'shared account' : 'own token') : undefined} />
      <Button size="sm" variant="ghost" onClick={onEdit} className="shrink-0">Update</Button>
    </div>
  );
}

function FlowTable({ data, onEdit, onShare }: { data: CredentialsResponse; onEdit: (flow: string, provider: ProviderName) => void; onShare: (flow: FlowCredentials, providers: ProviderName[]) => void }) {
  const sharedOk = (p: ProviderName) => data.shared[p].status === 'ok';
  return (
    <Card>
      <CardHeader title="Flow accounts" count={data.flows.length} />
      {data.flows.length === 0 ? <Empty>No flows configured.</Empty> : (
        <div className="overflow-x-auto">
          <table className="min-w-[56rem]">
            <thead><tr><th className="w-56">Flow</th><th>Jira</th><th>Trello</th><th className="w-44"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {data.flows.map(flow => {
                const switchable = (['jira', 'trello'] as const).filter(p => sharedOk(p) && !(p === 'jira' ? flow.usesSharedJira : flow.usesSharedTrello));
                return (
                  <tr key={flow.flow}>
                    <td className="py-3.5"><p className="font-medium">{flow.label}</p><p className="font-mono text-xs text-fg-muted">{flow.flow}</p></td>
                    <td><ProviderCell id={flow.jira} usesShared={flow.usesSharedJira} sharedOk={sharedOk('jira')} onEdit={() => onEdit(flow.flow, 'jira')} /></td>
                    <td><ProviderCell id={flow.trello} usesShared={flow.usesSharedTrello} sharedOk={sharedOk('trello')} onEdit={() => onEdit(flow.flow, 'trello')} /></td>
                    <td className="text-right">{switchable.length > 0 && <Button size="sm" icon={Share2} onClick={() => onShare(flow, switchable)}>Switch to shared</Button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export function CredentialsPage() {
  const credentials = useCredentials(), client = useQueryClient(), share = useUseShared();
  const [edit, setEdit] = useState<{ target: string; provider: ProviderName } | null>(null);
  const [switching, setSwitching] = useState<{ flow: FlowCredentials; providers: ProviderName[] } | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useJob(jobId);
  useEffect(() => {
    if (job.data && job.data.status !== 'running') {
      void client.invalidateQueries({ queryKey: ['credentials'] });
      void client.invalidateQueries({ queryKey: ['flows'] });
    }
  }, [job.data?.status]);
  const data = credentials.data;
  let body: ReactNode;
  if (credentials.isPending) body = <div className="grid gap-5 md:grid-cols-2"><Skeleton className="h-40" /><Skeleton className="h-40" /></div>;
  else if (!data) body = <Notice tone="red">Could not read the credentials: {message(credentials.error)}</Notice>;
  else body = <>
    <section className="space-y-3">
      <h2 className="text-label font-semibold text-fg-secondary">Shared default accounts</h2>
      <div className="grid gap-5 md:grid-cols-2">
        {(['jira', 'trello'] as const).map(p => <SharedCard key={p} provider={p} shared={data.shared[p]} onEdit={() => setEdit({ target: 'shared', provider: p })} />)}
      </div>
    </section>
    {jobId && <JobPanel flow={job.data?.flow ?? ''} job={job.data} error={job.isError ? message(job.error) : null} onDismiss={() => setJobId(null)} />}
    <FlowTable data={data} onEdit={(flow, provider) => setEdit({ target: flow, provider })} onShare={(flow, providers) => { share.reset(); setSwitching({ flow, providers }); }} />
  </>;
  return (
    <div className="space-y-6">
      <PageHeader title="Credentials" subtitle={<>Live identity checks (one read per distinct token){data ? ` · read ${fmtDateTime(data.readAt)}` : ''}</>}
        actions={<Button icon={RefreshCw} iconClassName={credentials.isFetching ? 'animate-spin' : undefined} onClick={() => void credentials.refetch()} disabled={credentials.isFetching}>{credentials.isFetching ? 'Checking…' : 'Check again'}</Button>} />
      {credentials.isError && data && <Notice tone="red">Latest check failed: {message(credentials.error)}. Showing the last result.</Notice>}
      {body}
      {edit && <CredentialDialog open target={edit.target} provider={edit.provider} shared={data?.shared[edit.provider] ?? null} onClose={() => setEdit(null)} />}
      <ConfirmDialog open={!!switching} title={`Switch ${switching?.flow.label ?? ''} to the shared accounts`} confirmLabel="Switch to shared" busy={share.isPending} error={message(share.error)}
        onClose={() => setSwitching(null)}
        onConfirm={() => switching && share.mutate({ flow: switching.flow.flow, providers: switching.providers }, { onSuccess: accepted => { setSwitching(null); setJobId(accepted.jobId); } })}>
        <p>Copies the shared {switching?.providers.map(p => names[p]).join(' and ')} credentials into this flow. A running flow restarts and must complete a cycle.</p>
        <p>Afterwards a rotation of the shared account updates this flow too.</p>
      </ConfirmDialog>
    </div>
  );
}
