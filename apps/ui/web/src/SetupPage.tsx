// OS4 first-run setup and instance settings (/setup): 1. the Jira Cloud site and the defaults of new flows,
// 2. the shared Jira account, 3. the shared Trello account. A guided checklist until all three are set, the same
// cards as the instance settings afterwards. Credential values are typed into password fields, sent once (verify,
// then save) and cleared from the page on submit; the server never returns them.
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, CheckCircle2, KeyRound, Lock, ShieldCheck } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import type { CredentialCandidate, InstanceResponse, InstanceUpdate, ProviderName } from '../../server/api-types.ts';
import { useFlows, useInstance, useJob, useSetCredentials, useTestCredentials, useUpdateInstance } from './api.ts';
import { JobPanel } from './controls.tsx';
import { Badge, Button, ButtonLink, Card, CardHeader, ControlLine, cx, Disclosure, ExternalLink, FormField, Input, Notice, PageHeader, SettingsRow, Skeleton, StatusText } from './ui.tsx';

const names: Record<ProviderName, string> = { jira: 'Jira', trello: 'Trello' };
const message = (error: unknown) => error instanceof Error ? error.message : null;
const zones = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return ['UTC', 'Europe/Berlin']; } })();
const browserZone = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; } })();

export interface SetupStep { n: 1 | 2 | 3; label: string; need: string; done: boolean }
/** The three things a server needs before its first flow, with what is already there. */
export const setupSteps = (instance: InstanceResponse): SetupStep[] => [
  { n: 1, label: 'Instance settings', need: 'Jira Cloud URL', done: !!instance.jiraSite },
  { n: 2, label: 'Shared Jira account', need: 'Shared Jira credentials', done: instance.sharedCredentials.jira },
  { n: 3, label: 'Shared Trello account', need: 'Shared Trello credentials', done: instance.sharedCredentials.trello }
];
/** A green check when the step is done, its number otherwise (filled for the step to do next). */
export function StepMark({ step, current }: { step: SetupStep; current?: boolean }) {
  return (
    <span className={cx('grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums',
      step.done ? 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/12 dark:text-emerald-300' : current ? 'bg-accent text-accent-contrast' : 'border border-line-strong text-fg-muted')}>
      {step.done ? <Check aria-hidden strokeWidth={3} className="size-3.5" /> : <span aria-hidden>{step.n}</span>}
      <span className="sr-only">Step {step.n}{step.done ? ', done' : ''}: </span>
    </span>
  );
}

function Progress({ steps, current }: { steps: SetupStep[]; current: number }) {
  return (
    <ol aria-label="Setup steps" className="grid gap-x-4 gap-y-3 rounded-xl border border-line bg-surface px-5 py-4 shadow-card sm:grid-cols-3">
      {steps.map(step => (
        <li key={step.n} aria-current={step.n === current ? 'step' : undefined}
          className={cx('flex items-center gap-2.5 text-sm', step.n === current ? 'font-semibold text-fg' : step.done ? 'font-medium text-fg-secondary' : 'text-fg-muted')}>
          <StepMark step={step} current={step.n === current} />{step.label}
        </li>))}
    </ol>
  );
}

function Ready({ hasFlows }: { hasFlows: boolean }) {
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-3 px-5 py-4">
        <div className="flex min-w-0 items-start gap-3">
          <CheckCircle2 aria-hidden className="mt-0.5 size-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <div className="min-w-0">
            <h2 className="text-sm leading-6 font-semibold">{hasFlows ? 'Setup is complete' : 'You are ready to sync'}</h2>
            <p className="text-label text-fg-muted">{hasFlows ? 'New flows start with the Jira site and the shared accounts below.'
              : 'This server knows your Jira site and both shared accounts. Next, connect a Trello board with a Jira project.'}</p>
          </div>
        </div>
        <ButtonLink variant="primary" to="/flows/new">{hasFlows ? 'Add a flow' : 'Add your first flow'}<ArrowRight aria-hidden className="size-4 shrink-0" /></ButtonLink>
      </div>
    </Card>
  );
}

function EnvLock({ name }: { name: string }) {
  return <Badge icon={Lock} title="Set by an environment variable of this server: change it there">Set via <span className="font-mono">{name}</span></Badge>;
}
/** "your-org.atlassian.net/" becomes "https://your-org.atlassian.net"; everything else is left for the server to judge. */
const normalizeSite = (value: string) => {
  const text = value.trim().replace(/\/+$/, '');
  return !text || /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
};
const markersOf = (value: string) => value.split(/[\s,]+/).filter(Boolean);

// ---- 1. Instance settings -------------------------------------------------------------------------
function InstanceCard({ instance, step, current, flowsExist }: { instance: InstanceResponse; step: SetupStep; current: boolean; flowsExist: boolean }) {
  const save = useUpdateInstance(), id = useId(), locked = instance.lockedByEnv;
  const [site, setSite] = useState(instance.jiraSite ?? ''), [zone, setZone] = useState(instance.defaultTimeZone);
  const [marker, setMarker] = useState(instance.footerMarker), [accepted, setAccepted] = useState(instance.acceptedFooterMarkers.join(', '));
  // Follows the server (a save, a refresh) without touching a draft whose saved values did not change.
  const saved = JSON.stringify([instance.jiraSite, instance.defaultTimeZone, instance.footerMarker, instance.acceptedFooterMarkers]);
  useEffect(() => {
    setSite(instance.jiraSite ?? ''); setZone(instance.defaultTimeZone); setMarker(instance.footerMarker); setAccepted(instance.acceptedFooterMarkers.join(', '));
  }, [saved]);
  const nextSite = normalizeSite(site), nextAccepted = markersOf(accepted);
  const siteLocked = locked.jiraSite || flowsExist;
  const changes: InstanceUpdate = {
    ...(!siteLocked && nextSite !== (instance.jiraSite ?? '') ? { jiraSite: nextSite } : {}),
    ...(!locked.defaultTimeZone && zone.trim() !== instance.defaultTimeZone ? { defaultTimeZone: zone.trim() } : {}),
    ...(!locked.footerMarker && marker.trim() !== instance.footerMarker ? { footerMarker: marker.trim() } : {}),
    ...(!locked.acceptedFooterMarkers && JSON.stringify(nextAccepted) !== JSON.stringify(instance.acceptedFooterMarkers) ? { acceptedFooterMarkers: nextAccepted } : {})
  };
  const dirty = Object.keys(changes).length > 0;
  const edit = (set: (value: string) => void) => (value: string) => { set(value); save.reset(); };
  const offerZone = instance.defaultTimeZone === 'UTC' && !instance.setupComplete && !locked.defaultTimeZone && !!browserZone && browserZone !== 'UTC' && zone !== browserZone;
  const customMarkers = instance.footerMarker !== 'jt-sync-v1' || instance.acceptedFooterMarkers.length > 0;
  return (
    <Card>
      <CardHeader title={<><StepMark step={step} current={current} />Instance settings</>} description="Your Jira Cloud site and the defaults new flows start with" />
      <form onSubmit={event => { event.preventDefault(); if (dirty && !save.isPending) save.mutate(changes); }}>
        <div className="divide-y divide-line-subtle">
          <SettingsRow title="Jira Cloud URL" htmlFor={`${id}-site`}
            help={flowsExist && !locked.jiraSite ? 'Locked while flows exist: every flow is approved for this Jira site.' : 'The address you open Jira at. Every flow on this server syncs with this site.'}>
            <ControlLine>
              <Input id={`${id}-site`} mono inputMode="url" spellCheck={false} autoComplete="off" placeholder="https://your-org.atlassian.net" value={site}
                disabled={siteLocked} onChange={event => edit(setSite)(event.target.value)} className="w-full max-w-md" />
              {locked.jiraSite && <EnvLock name="JT_SYNC_JIRA_SITE" />}
            </ControlLine>
            {changes.jiraSite !== undefined && !!instance.jiraSite && instance.sharedCredentials.jira && (
              <div className="mt-3"><Notice tone="amber">Saving a different Jira site removes the saved shared Jira credentials, so they are never sent to another site. You verify them again in step 2.</Notice></div>)}
          </SettingsRow>
          <SettingsRow title="Default time zone" htmlFor={`${id}-zone`} help="New flows use it for due dates. Each flow can choose its own.">
            <ControlLine>
              <Input id={`${id}-zone`} list={`${id}-zones`} spellCheck={false} autoComplete="off" placeholder="Europe/Berlin" value={zone} disabled={locked.defaultTimeZone}
                onChange={event => edit(setZone)(event.target.value)} className="w-full max-w-64" />
              <datalist id={`${id}-zones`}>{zones.map(z => <option key={z} value={z} />)}</datalist>
              {locked.defaultTimeZone && <EnvLock name="JT_SYNC_DEFAULT_TIMEZONE" />}
              {offerZone && <Button size="sm" onClick={() => edit(setZone)(browserZone!)}>Use browser time zone ({browserZone})</Button>}
            </ControlLine>
          </SettingsRow>
          <div className="px-5 py-4">
            <Disclosure defaultOpen={customMarkers} summary="Advanced: footer ownership marker">
              <div className="grid gap-5 pl-6 sm:grid-cols-2">
                <FormField label="Footer marker" help={<>JT Sync signs the footer it writes on cards and issues with this marker and recognises its own records by it. The default is <span className="font-mono">jt-sync-v1</span>.
                  3 to 32 lowercase letters, digits or hyphens.</>}>
                  {field => <ControlLine>
                    <Input {...field} mono spellCheck={false} autoComplete="off" value={marker} disabled={locked.footerMarker} onChange={event => edit(setMarker)(event.target.value)} className="w-full max-w-64" />
                    {locked.footerMarker && <EnvLock name="JT_SYNC_FOOTER_MARKER" />}
                  </ControlLine>}
                </FormField>
                <FormField label="Also accepted markers" help="Comma-separated, at most 8. Footers with these markers count as this server's own: use it to take over boards that were synced under another marker.">
                  {field => <ControlLine>
                    <Input {...field} mono spellCheck={false} autoComplete="off" placeholder="none" value={accepted} disabled={locked.acceptedFooterMarkers}
                      onChange={event => edit(setAccepted)(event.target.value)} className="w-full max-w-md" />
                    {locked.acceptedFooterMarkers && <EnvLock name="JT_SYNC_ACCEPTED_FOOTER_MARKERS" />}
                  </ControlLine>}
                </FormField>
              </div>
            </Disclosure>
          </div>
        </div>
        {save.error && <div className="border-t border-line-subtle px-5 py-4"><Notice tone="red">{message(save.error)}</Notice></div>}
        <div className="flex flex-wrap items-center justify-end gap-3 rounded-b-xl border-t border-line-subtle bg-surface-subtle px-5 py-3.5">
          {save.isSuccess && !dirty && <span role="status" className="inline-flex items-center gap-1.5 text-label text-fg-muted"><Check aria-hidden className="size-3.5 text-emerald-600 dark:text-emerald-400" />Saved</span>}
          <Button type="submit" variant="primary" disabled={!dirty || save.isPending}>{save.isPending ? 'Saving…' : 'Save settings'}</Button>
        </div>
      </form>
    </Card>
  );
}

// ---- 2. and 3. Shared accounts --------------------------------------------------------------------
const fields: Record<ProviderName, { first: string; firstHelp: ReactNode; tokenHelp: ReactNode }> = {
  jira: {
    first: 'Account email', firstHelp: 'The Atlassian account that does the syncing. A dedicated account keeps its changes easy to recognise.',
    tokenHelp: <><ExternalLink href="https://id.atlassian.com/manage-profile/security/api-tokens">Create an API token</ExternalLink> while signed in as that account.</>
  },
  trello: {
    first: 'API key', firstHelp: <><ExternalLink href="https://trello.com/power-ups/admin">Trello Power-Up admin</ExternalLink>: create a Power-Up and open its API key page.</>,
    tokenHelp: 'On the API key page, follow the Token link while signed in as the account that does the syncing.'
  }
};

function CredentialStep({ provider, step, current, site, flowsExist }: { provider: ProviderName; step: SetupStep; current: boolean; site: string | null; flowsExist: boolean }) {
  const client = useQueryClient(), id = useId(), test = useTestCredentials(), save = useSetCredentials();
  const [first, setFirst] = useState(''), [token, setToken] = useState(''), [replacing, setReplacing] = useState(false), [jobId, setJobId] = useState<string | null>(null);
  const job = useJob(jobId), status = job.data?.status, name = names[provider], copy = fields[provider];
  useEffect(() => {
    if (!status || status === 'running') return;
    for (const key of ['instance', 'credentials', 'flows', 'onboarding-sources']) void client.invalidateQueries({ queryKey: [key] });
    if (status === 'succeeded') setReplacing(false);
  }, [jobId, status]);
  useEffect(() => {
    if (provider === 'jira') test.reset();
  }, [provider, site]);
  // "saving" from the accepted save until its job has ended; a failed job (or a lost one) brings the form back.
  const view = provider === 'jira' && !site ? 'blocked' : step.done && !replacing ? 'saved' : jobId && !job.isError && status !== 'failed' ? 'saving' : 'form';
  const candidate = (): CredentialCandidate => provider === 'jira' ? { provider, email: first.trim(), apiToken: token.trim() } : { provider, apiKey: first.trim(), apiToken: token.trim() };
  const clear = () => { setFirst(''); setToken(''); test.reset(); };
  const edit = (set: (value: string) => void) => (value: string) => { set(value); test.reset(); save.reset(); };
  const verified = test.data?.ok ? test.data.account : null;
  const busy = test.isPending || save.isPending;
  const submit = () => {
    if (!verified || save.isPending) return;
    const body = candidate();
    clear(); setJobId(null);
    save.mutate({ target: 'shared', ...body }, { onSuccess: accepted => { setJobId(accepted.jobId); save.reset(); } });
  };
  return <>
    <Card>
      <CardHeader title={<><StepMark step={step} current={current} />Shared {name} account</>} description={`The ${name} account new flows sync with`} />
      {view === 'blocked' && <div className="px-5 py-4"><Notice tone="slate">Save your Jira Cloud URL in Step 1 first so we can verify your account against it.</Notice></div>}
      {view === 'saving' && <p className="px-5 py-4 text-sm text-fg-muted">Saving the credentials. The progress is shown below.</p>}
      {view === 'saved' && (
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4">
          <div className="min-w-0">
            <StatusText tone="green">Verified & saved</StatusText>
            <p className="mt-0.5 pl-4 text-xs text-fg-muted">Stored on this server and never shown again.</p>
          </div>
          <Button size="sm" icon={KeyRound} onClick={() => { clear(); save.reset(); setJobId(null); setReplacing(true); }}>Replace {name} credentials</Button>
        </div>)}
      {view === 'form' && (
        <form autoComplete="off" onSubmit={event => { event.preventDefault(); submit(); }}>
          <div className="divide-y divide-line-subtle">
            <div className="space-y-3 px-5 py-4 text-sm leading-6 text-fg-secondary">
              <p>We check the values with one read-only request{provider === 'jira' && site ? <> to <span className="font-mono text-xs">{site}</span></> : ' to Trello'}, then store them on this server. They are never shown again.</p>
              {step.done && flowsExist && <Notice tone="amber">Flows that use the current shared {name} credentials get the new ones automatically; running flows restart.</Notice>}
            </div>
            <SettingsRow title={copy.first} help={copy.firstHelp} htmlFor={`${id}-first`}>
              <Input id={`${id}-first`} mono required spellCheck={false} autoComplete="off" type={provider === 'jira' ? 'email' : 'password'} placeholder={provider === 'jira' ? 'sync-bot@example.com' : undefined}
                value={first} disabled={busy} onChange={event => edit(setFirst)(event.target.value)} className="w-full max-w-md" />
            </SettingsRow>
            <SettingsRow title="API token" help={copy.tokenHelp} htmlFor={`${id}-token`}>
              <Input id={`${id}-token`} mono required spellCheck={false} autoComplete="new-password" type="password" value={token} disabled={busy} onChange={event => edit(setToken)(event.target.value)} className="w-full max-w-md" />
            </SettingsRow>
          </div>
          {(verified || (test.data && !test.data.ok) || test.error || save.error) && (
            <div className="space-y-2 border-t border-line-subtle px-5 py-4">
              {verified && <Notice tone="green" icon={CheckCircle2}>Signs in as <strong>{verified.displayName || verified.accountId}</strong>{verified.username ? ` (${verified.username})` : ''}. Save to finish this step.</Notice>}
              {test.data && !test.data.ok && <Notice tone="red">{test.data.error}</Notice>}
              {test.error && <Notice tone="red">{message(test.error)}</Notice>}
              {save.error && <Notice tone="red">{message(save.error)} The fields were cleared: enter the credentials again.</Notice>}
            </div>)}
          <div className="flex flex-wrap justify-end gap-2 rounded-b-xl border-t border-line-subtle bg-surface-subtle px-5 py-3.5">
            {replacing && <Button variant="ghost" disabled={save.isPending} onClick={() => { clear(); save.reset(); setReplacing(false); }}>Cancel</Button>}
            <Button icon={ShieldCheck} disabled={!first.trim() || !token.trim() || test.isPending || save.isPending} onClick={() => test.mutate({ ...candidate(), target: 'shared' })}>{test.isPending ? 'Verifying…' : 'Verify'}</Button>
            <Button type="submit" variant="primary" icon={KeyRound} disabled={!verified || save.isPending} title={verified || save.isPending ? undefined : 'Verify the credentials first'}>
              {save.isPending ? 'Saving…' : `Save shared ${name} credentials`}
            </Button>
          </div>
        </form>)}
    </Card>
    {jobId && <JobPanel flow="shared" job={job.data} error={job.isError ? message(job.error) : null} onDismiss={() => setJobId(null)} />}
  </>;
}

export function SetupPage() {
  const instance = useInstance(), flows = useFlows();
  const data = instance.data, flowsExist = (flows.data?.flows.length ?? 0) > 0;
  const steps = data ? setupSteps(data) : [], current = steps.find(step => !step.done)?.n ?? 0;
  return (
    <div className="space-y-6">
      <PageHeader title="Setup" subtitle={!data ? 'Jira site, defaults and shared accounts of this server' : data.setupComplete ? 'Instance settings and the shared accounts new flows start with'
        : 'Three steps connect this server to your Jira site and your Trello account'} />
      {instance.isPending ? <Skeleton className="h-96" /> : !data ? <Notice tone="red">Could not read the instance settings: {message(instance.error)}</Notice> : <>
        {instance.isError && <Notice tone="red">Latest refresh failed: {message(instance.error)}. Showing the last result.</Notice>}
        {data.setupComplete ? <Ready hasFlows={flowsExist} /> : <Progress steps={steps} current={current} />}
        <div className="space-y-5">
          <InstanceCard instance={data} step={steps[0]!} current={current === 1} flowsExist={flowsExist} />
          <CredentialStep provider="jira" step={steps[1]!} current={current === 2} site={data.jiraSite} flowsExist={flowsExist} />
          <CredentialStep provider="trello" step={steps[2]!} current={current === 3} site={data.jiraSite} flowsExist={flowsExist} />
        </div>
        <p className="text-xs text-fg-muted">
          Runtime: {data.runtimeMode === 'supervisor' ? 'Built-in supervisor' : 'systemd'}{data.publicUrl && <> · Public URL: <span className="font-mono">{data.publicUrl}</span></>}
        </p>
      </>}
    </div>
  );
}
