// VS4 onboarding wizard (/flows/new): 1. board & project, 2. mappings (the VS3 editor sections on a local draft),
// 3. adoption dry run (a stopped draft flow on the host, GET requests only), 4. confirm & go live (prior-sync
// confirmation when adopting existing pairs, direct activation for greenfield boards). Every host change is a job with live output.
import { ArrowLeft, ArrowRight, CalendarClock, Check, FlaskConical, Gauge, ListChecks, Play, Puzzle, RefreshCw, Rocket, Search, ShieldCheck, Trash2, Users } from 'lucide-react';
import { useEffect, useId, useMemo, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import type {
  AdoptionRule, ArchivedHandling, ConfigFieldError, DryRunSummary, EditableFlowConfig, ManualPair, OnboardingIdentity, ProposeResponse
} from '../../server/api-types.ts';
import { ApiFailure, useActivateFlow, useCancelDraft, useDryRun, useFlows, useJob, useOnboardingSources, usePrepareDryRun, usePropose } from './api.ts';
import { JobPanel } from './controls.tsx';
import { fmtDateTime, fmtNumber } from './format.ts';
import { flowNameProblem, suggestFlowName, unmapped } from './onboarding-model.ts';
import { navigate } from './router.ts';
import { FieldsSection, GeneralSection, LabelsSection, ListsSection, PeopleSection, type Discovered } from './settings-sections.tsx';
import { applyStatusDiscovery, applyUserDiscovery, budget, intakeLimit, sectionOf, type Draft, type SectionId } from './settings-model.ts';
import { Select } from './Select.tsx';
import { Badge, Button, Card, CardHeader, Checkbox, CheckboxField, cx, Disclosure, Empty, ExternalLink, FormField, hint, Input, mono, Notice, PageHeader, Skeleton, TabBar } from './ui.tsx';

const message = (error: unknown) => error instanceof Error ? error.message : null;
type Step = 1 | 2 | 3 | 4;
const steps: { n: Step; label: string }[] = [{ n: 1, label: 'Board & Project' }, { n: 2, label: 'Review Mappings' }, { n: 3, label: 'Adoption Dry Run' }, { n: 4, label: 'Confirm & Go Live' }];
interface Options { rule: AdoptionRule; archived: ArchivedHandling; manualPairs: ManualPair[] }
const sameOptions = (a: Options | null, b: Options) => !!a && a.rule === b.rule && a.archived === b.archived
  && JSON.stringify([...a.manualPairs].sort((x, y) => x.cardId.localeCompare(y.cardId))) === JSON.stringify([...b.manualPairs].sort((x, y) => x.cardId.localeCompare(y.cardId)));

function Progress({ step }: { step: Step }) {
  return (
    <ol className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl border border-line bg-surface px-5 py-4 shadow-card sm:grid-cols-4" aria-label="Steps">
      {steps.map(s => (
        <li key={s.n} aria-current={s.n === step ? 'step' : undefined}
          className={cx('flex items-center gap-2.5 text-sm', s.n === step ? 'font-semibold text-fg' : s.n < step ? 'font-medium text-fg-secondary' : 'text-fg-muted')}>
          <span className={cx('grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums', s.n < step ? 'bg-accent/12 text-accent'
            : s.n === step ? 'bg-accent text-accent-contrast shadow-[0_0_0_4px] shadow-accent/15' : 'border border-line-strong text-fg-muted')}>
            {s.n < step ? <Check aria-hidden strokeWidth={3} className="size-3.5" /> : s.n}
          </span>
          {s.label}
        </li>))}
    </ol>
  );
}

export function OnboardingWizard() {
  const [step, setStep] = useState<Step>(1);
  const [proposal, setProposal] = useState<ProposeResponse | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [manualPairs, setManualPairs] = useState<ManualPair[]>([]);
  const [ranWith, setRanWith] = useState<Options | null>(null);
  const [prepareJob, setPrepareJob] = useState<string | null>(null);
  const identity = proposal?.identity;
  const options: Options = { rule: draft?.adoption.rule ?? 'trello-leads', archived: draft?.adoption.archived ?? 'suspended', manualPairs };
  const setOptions = (next: Options) => {
    setManualPairs(next.manualPairs);
    setDraft(current => current ? { ...current, adoption: { ...current.adoption, rule: next.rule, archived: next.archived } } : current);
  };
  const dirty = step > 1;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  return (
    <div className="space-y-6 pb-8">
      <PageHeader back={{ to: '/', label: 'All flows' }} title="Add flow"
        subtitle={identity ? <>{identity.label} · <span className={mono}>{identity.flowName}</span></> : 'Connect a Trello board and a Jira project in four checked steps'} />
      <Progress step={step} />
      {step === 1 && <BoardStep initial={identity} onProposed={p => {
        setProposal(p); setDraft(structuredClone(p.draft)); setManualPairs([]);
        setStep(2);
      }} />}
      {step === 2 && proposal && draft && <MappingStep proposal={proposal} setProposal={setProposal} draft={draft} setDraft={setDraft} options={options}
        onBack={() => setStep(1)} onStarted={jobId => { setPrepareJob(jobId); setRanWith(options); setStep(3); }} />}
      {step === 3 && proposal && draft && <DryRunStep identity={proposal.identity} draft={draft} jobId={prepareJob} options={options} setOptions={setOptions} ranWith={ranWith}
        onRerun={jobId => { setPrepareJob(jobId); setRanWith(options); }} onBack={() => setStep(2)} onNext={() => setStep(4)} />}
      {step === 4 && proposal && <GoLiveStep identity={proposal.identity} run={prepareJob} options={options} onBack={() => setStep(3)} />}
    </div>
  );
}

// ---- 1. Board & project ---------------------------------------------------------------------------
function Picker<T extends { alreadySyncedBy: string | null }>({ title, items, selected, ownDraft, onSelect, search, setSearch, render, keyOf, empty }: {
  title: string; items: T[]; selected: string; ownDraft?: string; onSelect: (item: T) => void; search: string; setSearch: (text: string) => void;
  render: (item: T) => ReactNode; keyOf: (item: T) => string; empty: string;
}) {
  const id = useId();
  const isSyncedOther = (item: T) => !!item.alreadySyncedBy && item.alreadySyncedBy !== ownDraft;
  return (
    <Card>
      <CardHeader title={title} count={items.filter(i => !isSyncedOther(i)).length} aside={<span className={hint}>synced ones are disabled</span>} />
      <div className="px-4 py-3">
        <Input icon={Search} id={id} aria-label={`Search ${title}`} value={search} onChange={e => setSearch(e.target.value)} placeholder="Search…" className="w-full" />
      </div>
      <ul role="listbox" aria-label={title} className="max-h-80 overflow-y-auto border-t border-line-subtle p-1.5">
        {items.map(item => {
          const key = keyOf(item), on = key === selected, synced = isSyncedOther(item);
          return (
            <li key={key} role="option" aria-selected={on} aria-disabled={synced}>
              <button type="button" disabled={synced} onClick={() => onSelect(item)}
                className={cx('flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-colors', on ? 'bg-accent/10' : 'hover:bg-surface-muted', synced && 'opacity-60')}>
                <span className={cx('grid size-4 shrink-0 place-items-center rounded-full border', on ? 'border-accent bg-accent' : 'border-line-strong bg-surface')}>{on && <Check aria-hidden strokeWidth={3} className="size-2.5 text-accent-contrast" />}</span>
                <span className="min-w-0 flex-1 truncate">{render(item)}</span>
                {synced && <Badge tone="slate">synced by {item.alreadySyncedBy}</Badge>}
              </button>
            </li>);
        })}
      </ul>
      {!items.length && <Empty>{empty}</Empty>}
    </Card>
  );
}

function BoardStep({ initial, onProposed }: { initial?: OnboardingIdentity; onProposed: (p: ProposeResponse) => void }) {
  const flows = useFlows();
  const [source, setSource] = useState<string | null>(initial?.credentialSource ?? null);
  const sources = useOnboardingSources(source);
  const [boardId, setBoardId] = useState(initial?.boardId ?? ''), [projectId, setProjectId] = useState(initial?.projectId ?? ''), [typeId, setTypeId] = useState(initial?.issueTypeId ?? '');
  const [flowName, setFlowName] = useState(initial?.flowName ?? ''), [label, setLabel] = useState(initial?.label ?? '');
  const [flowEdited, setFlowEdited] = useState(!!initial), [labelEdited, setLabelEdited] = useState(!!initial);
  const [boardSearch, setBoardSearch] = useState(''), [projectSearch, setProjectSearch] = useState('');
  const propose = usePropose();
  const data = sources.data;
  const board = data?.boards.find(b => b.id === boardId), project = data?.projects.find(p => p.id === projectId);
  const type = project?.issueTypes.find(t => t.id === typeId);
  const ownDraft = initial?.flowName && (flows.data?.flows ?? []).some(f => f.flow === initial.flowName && f.health === 'never_started') ? initial.flowName : undefined;
  const taken = (flows.data?.flows ?? []).filter(f => f.flow !== ownDraft).map(f => f.flow);
  const problem = flowNameProblem(flowName, taken);
  const match = (text: string, query: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const id = useId();
  if (sources.isPending) return <div className="grid gap-4 lg:grid-cols-2"><Skeleton className="h-80" /><Skeleton className="h-80" /></div>;
  if (sources.isError && !data) return <Notice tone="red" action={<Button size="sm" icon={RefreshCw} onClick={() => void sources.refetch()}>Try again</Button>}>Could not read boards and projects: {message(sources.error)}</Notice>;
  if (!data) return null;
  if (!data.credentialSource) return <Notice tone="amber">No credential source configured yet: set up shared Jira and Trello accounts on the Credentials page first.</Notice>;
  const identity: OnboardingIdentity | null = board && project && type && !problem && label.trim()
    ? { flowName, label: label.trim(), credentialSource: data.credentialSource, boardId: board.id, boardShortLink: board.shortLink, projectId: project.id, projectKey: project.key, issueTypeId: type.id, issueTypeName: type.name }
    : null;
  return (
    <div className="space-y-5">
      <Card>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
          <label htmlFor={`${id}-source`} className="text-sm font-medium">Credentials</label>
          <Select id={`${id}-source`} value={data.credentialSource} onChange={setSource} options={data.credentialSources.map(s => ({ value: s.id, label: s.label }))} />
          <span className={hint}>Boards and projects as this account sees them; read {fmtDateTime(data.readAt)} with GET requests only.</span>
          <Button className="ml-auto" size="sm" icon={RefreshCw} iconClassName={sources.isFetching ? 'animate-spin' : undefined} disabled={sources.isFetching} onClick={() => void sources.refetch()}>{sources.isFetching ? 'Reading…' : 'Refresh'}</Button>
        </div>
      </Card>
      <div className="grid gap-5 lg:grid-cols-2">
        <Picker title="Trello board" items={data.boards.filter(b => match(b.name, boardSearch))} selected={boardId} ownDraft={ownDraft} search={boardSearch} setSearch={setBoardSearch} keyOf={b => b.id}
          empty="No open board matches." render={b => <>{b.name} <span className={cx(mono, 'text-fg-muted')}>{b.shortLink}</span></>}
          onSelect={b => { setBoardId(b.id); if (!labelEdited) setLabel(b.name); }} />
        <Picker title="Jira project" items={data.projects.filter(p => match(`${p.key} ${p.name}`, projectSearch))} selected={projectId} ownDraft={ownDraft} search={projectSearch} setSearch={setProjectSearch} keyOf={p => p.id}
          empty="No project matches." render={p => <><span className={cx(mono, 'font-semibold')}>{p.key}</span> {p.name}</>}
          onSelect={p => { setProjectId(p.id); setTypeId((p.issueTypes.find(t => t.name === 'Task') ?? p.issueTypes[0])?.id ?? ''); if (!flowEdited) setFlowName(suggestFlowName(p.key)); }} />
      </div>
      <Card>
        <CardHeader title="New flow" />
        <div className="grid gap-5 px-5 py-5 sm:grid-cols-3">
          <FormField label="Issue type">
            {field => <Select {...field} value={typeId} disabled={!project} onChange={setTypeId} className="w-full" placeholder="Choose a project first"
              options={project?.issueTypes.map(t => ({ value: t.id, label: t.name })) ?? []} />}
          </FormField>
          <FormField label="Flow name" error={flowName && problem ? problem : undefined} help="Lower-case; names the service, state file and URL">
            {field => <Input {...field} mono value={flowName} onChange={e => { setFlowEdited(true); setFlowName(e.target.value.trim()); }} placeholder="e.g. mobile-app" invalid={!!flowName && !!problem} className="w-full" />}
          </FormField>
          <FormField label="Display label">
            {field => <Input {...field} value={label} maxLength={80} onChange={e => { setLabelEdited(true); setLabel(e.target.value); }} placeholder="Board name" className="w-full" />}
          </FormField>
        </div>
      </Card>
      {propose.error && <Notice tone="red">{message(propose.error)}</Notice>}
      <div className="flex justify-end">
        <Button variant="primary" icon={ArrowRight} disabled={!identity || propose.isPending} onClick={() => identity && propose.mutate(identity, { onSuccess: onProposed })}>
          {propose.isPending ? 'Reading lists, statuses, people and fields…' : 'Next: Propose Mappings'}
        </Button>
      </div>
    </div>
  );
}

// ---- 2. Mappings ------------------------------------------------------------------------------------
const sections: { id: SectionId; label: string; icon: typeof Gauge }[] = [
  { id: 'general', label: 'General & sync', icon: Gauge }, { id: 'lists', label: 'Lists & statuses', icon: ListChecks }, { id: 'people', label: 'People', icon: Users },
  { id: 'labels', label: 'Labels & due dates', icon: CalendarClock }, { id: 'fields', label: 'Custom & footer fields', icon: Puzzle }
];
/** The reviewed draft with the adoption choices of step 3 (manual pairs travel in the candidate's adoption section). */
const withOptions = (draft: Draft, options: Options) => ({ ...draft, adoption: { rule: options.rule, archived: options.archived, ...(options.manualPairs.length ? { manualPairs: options.manualPairs } : {}) } }) as EditableFlowConfig;

function MappingStep({ proposal, setProposal, draft, setDraft, options, onBack, onStarted }: {
  proposal: ProposeResponse; setProposal: (p: ProposeResponse) => void; draft: Draft; setDraft: Dispatch<SetStateAction<Draft | null>>; options: Options;
  onBack: () => void; onStarted: (jobId: string) => void;
}) {
  const [section, setSection] = useState<SectionId>('lists');
  const [errors, setErrors] = useState<ConfigFieldError[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set(proposal.draft.users.filter(u => !u.confirmed).map(u => u.trelloMemberId)));
  const refresh = usePropose(), prepare = usePrepareDryRun();
  const update = (change: (d: Draft) => void) => { setErrors([]); setDraft(current => { const next = structuredClone(current!); change(next); return next; }); };
  const rerun = (apply: (p: ProposeResponse) => void) => refresh.mutate(proposal.identity, { onSuccess: p => { setProposal({ ...proposal, statusDiscovery: p.statusDiscovery, userDiscovery: p.userDiscovery, fieldDiscovery: p.fieldDiscovery }); apply(p); } });
  const found = <T,>(data: T, run: () => void, extra?: string[]): Discovered<T> => ({ data, pending: refresh.isPending, error: message(refresh.error), run, notes: extra });
  const gaps = unmapped(draft), b = budget(draft);
  const other = proposal.warnings.filter(w => !/^(Trello list|Jira status) “/.test(w));
  const errorsOf = (id: SectionId) => errors.filter(e => sectionOf(e.path) === id);
  const base = { draft, update, readOnly: false };
  const i = proposal.identity;
  const info = { flow: i.flowName, jira: { site: '', projectKey: i.projectKey, projectId: i.projectId, issueType: { id: i.issueTypeId, name: i.issueTypeName } },
    trello: { boardShortLink: i.boardShortLink, boardId: i.boardId, lists: draft.trello.lists, listsResolvedAt: draft.trello.listsResolvedAt } };
  const start = () => prepare.mutate({ ...i, config: withOptions(draft, options) }, {
    onSuccess: accepted => onStarted(accepted.jobId),
    onError: error => { if (error instanceof ApiFailure && Array.isArray(error.details)) { setErrors(error.details as ConfigFieldError[]); const first = (error.details as ConfigFieldError[])[0]; if (first) setSection(sectionOf(first.path)); } }
  });
  return (
    <div className="space-y-5">
      {(gaps.lists.length > 0 || gaps.statuses.length > 0) && (
        <Notice tone="amber">
          {gaps.lists.length > 0 && <p><strong>Trello lists without a Jira status</strong> (their cards are not synced): {gaps.lists.join(', ')}</p>}
          {gaps.statuses.length > 0 && <p><strong>Jira statuses without a Trello list</strong> (their issues are not synced): {gaps.statuses.join(', ')}</p>}
        </Notice>)}
      {other.map((w, n) => <Notice key={n} tone="blue">{w}</Notice>)}
      <TabBar label="Mapping sections" idPrefix="wizard-tab" controls={() => 'wizard-panel'} selected={section} onSelect={setSection}
        tabs={sections.map(t => { const count = errorsOf(t.id).length; return { ...t, count: count || undefined, countTone: 'red' as const }; })} />
      <div role="tabpanel" id="wizard-panel" aria-labelledby={`wizard-tab-${section}`}>
        {section === 'general' && <GeneralSection {...base} errors={errorsOf('general')} info={info} />}
        {section === 'lists' && <ListsSection {...base} errors={errorsOf('lists')} found={found(proposal.statusDiscovery, () => rerun(p => {
          setNotes(applyStatusDiscovery(structuredClone(draft), p.statusDiscovery)); update(d => { applyStatusDiscovery(d, p.statusDiscovery); });
        }), notes)} />}
        {section === 'people' && <PeopleSection {...base} errors={errorsOf('people')} fresh={fresh} found={found(proposal.userDiscovery, () => rerun(p => {
          const added = applyUserDiscovery(structuredClone(draft), p.userDiscovery); setFresh(prev => new Set([...prev, ...added])); update(d => { applyUserDiscovery(d, p.userDiscovery); });
        }))} />}
        {section === 'labels' && <LabelsSection {...base} errors={errorsOf('labels')} />}
        {section === 'fields' && <FieldsSection {...base} errors={errorsOf('fields')} found={found(proposal.fieldDiscovery, () => rerun(() => {}))} />}
      </div>
      {prepare.error && !(prepare.error instanceof ApiFailure && Array.isArray(prepare.error.details)) && <Notice tone="red">{message(prepare.error)}</Notice>}
      {errors.length > 0 && <Notice tone="red">The engine refuses this configuration: {errors.map(e => e.message).join('; ')}</Notice>}
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface px-5 py-3.5 shadow-card">
        <Button icon={ArrowLeft} onClick={onBack}>Back</Button>
        <Badge tone={b.ok ? 'green' : 'red'} icon={Gauge} title="Intake per cycle × worst-case writes per new record (limit 40 of 50 writes per cycle)">Write budget {b.total} / {intakeLimit}</Badge>
        <span className={hint}>The dry run registers the flow on the host in stopped state and reads both sides with GET requests only.</span>
        <Button className="ml-auto" variant="primary" icon={FlaskConical} disabled={prepare.isPending || !b.ok} onClick={start}>{prepare.isPending ? 'Starting…' : 'Run Adoption Dry Run'}</Button>
      </div>
    </div>
  );
}

// ---- 3. Dry run -------------------------------------------------------------------------------------
function Radio<T extends string>({ name, value, options, onChange }: { name: string; value: T; options: { value: T; label: string; help: string }[]; onChange: (value: T) => void }) {
  return (
    <fieldset className="space-y-2.5">
      <legend className="mb-2.5 text-sm font-medium">{name}</legend>
      {options.map(o => (
        <label key={o.value} className="flex items-start gap-3 text-sm">
          <input type="radio" name={name} checked={value === o.value} onChange={() => onChange(o.value)}
            className="mt-0.5 size-4 shrink-0 appearance-none rounded-full border border-line-strong bg-control shadow-button transition-[border] checked:border-[5px] checked:border-accent" />
          <span className="leading-5"><span className="font-medium">{o.label}</span><span className="block text-label text-fg-muted">{o.help}</span></span>
        </label>))}
    </fieldset>
  );
}
function StatCard({ label, value, tone, help }: { label: string; value: ReactNode; tone?: 'amber' | 'red' | 'green'; help?: string }) {
  return (
    <Card tone={tone === 'red' ? 'danger' : tone === 'amber' ? 'warning' : 'default'} className="px-5 py-4">
      <dl>
        <dt className="text-xs font-medium text-fg-muted">{label}</dt>
        <dd className="mt-1 text-2xl font-semibold tracking-tight tabular-nums">{value}</dd>
        {help && <dd className="mt-0.5 text-xs text-fg-muted">{help}</dd>}
      </dl>
    </Card>
  );
}
function Lines({ title, lines }: { title: string; lines: { issue: string; card: string; issueUrl: string | null; cardUrl: string | null; text: string }[] }) {
  if (!lines.length) return null;
  return (
    <Disclosure variant="panel" summary={`${title} (${lines.length})`}>
      <ul className="space-y-1 px-4 py-3 text-sm">{lines.map((l, n) => <li key={n}><ExternalLink href={l.issueUrl}>{l.issue}</ExternalLink> / <ExternalLink href={l.cardUrl}>{l.card}</ExternalLink>: {l.text}</li>)}</ul>
    </Disclosure>
  );
}

function Summary({ s, options, setOptions }: { s: DryRunSummary; options: Options; setOptions: (o: Options) => void }) {
  const d = s.dryRun;
  if (!d) return <Notice tone="red">The dry run produced no summary (it failed before its result). Read its output below, then run it again.</Notice>;
  const holds = d.pairs.held + s.descriptions.filter(x => x.action === 'hold').length;
  const untouched = (record: Record<string, number>) => Object.entries(record).map(([k, n]) => `${n} ${k}`).join(', ') || 'none';
  const toggle = (pair: ManualPair, on: boolean) => setOptions({ ...options, manualPairs: on ? [...options.manualPairs, pair] : options.manualPairs.filter(p => p.cardId !== pair.cardId) });
  return (
    <div className="space-y-4">
      <p className="text-sm leading-6 text-fg-secondary">
        Board <ExternalLink href={s.board.url}>{s.board.name}</ExternalLink> ({fmtNumber(s.counts.cards)} cards, {fmtNumber(s.counts.archivedCards)} archived) and project{' '}
        <ExternalLink href={s.project.url}>{s.project.key}</ExternalLink> ({fmtNumber(s.counts.issues)} issues), read {fmtDateTime(s.readAt)}. Nothing was written to Trello or Jira.
      </p>
      <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
        <StatCard label="Pairs to adopt" value={fmtNumber(d.pairs.adopt)} help={`${s.counts.mutualPairs} mutual, ${s.counts.repairablePairs} repaired, ${d.pairs.alreadyAdopted} already adopted`} />
        <StatCard label="Suspended archived" value={fmtNumber(d.pairs.suspended)} help={`archived cards: ${d.archived}`} />
        <StatCard label="Footers to write" value={fmtNumber(d.footers.cards + d.footers.issues)} help={`${d.footers.cards} cards, ${d.footers.issues} issues, ${d.footers.attachmentLines} attachment lines`} />
        <StatCard label="First-cycle writes" value={<>{fmtNumber(d.firstCycleWrites)} <span className="text-sm font-medium text-fg-muted">/ {d.budget}</span></>} tone={d.firstCycleWrites > d.budget ? 'red' : undefined}
          help={d.pairs.deferred ? `${d.pairs.deferred} pairs deferred to a later run` : 'within the budget'} />
        <StatCard label="Held" value={fmtNumber(holds)} tone={holds ? 'amber' : undefined} help={`${d.pairs.held} pairs held, ${s.descriptions.filter(x => x.action === 'hold').length} descriptions held, ${d.pairs.skipped} skipped`} />
      </div>
      {d.fields.length > 0 && (
        <Card>
          <CardHeader title="Per field" aside={<span className={hint}>rule {d.rule}</span>} />
          <div className="overflow-x-auto">
            <table>
              <thead><tr><th>Field</th><th>Equal</th><th>To Jira</th><th>To Trello</th><th>Not written</th></tr></thead>
              <tbody>{d.fields.map(f => <tr key={f.field}><td className="font-medium">{f.field}</td><td>{f.equal}</td><td>{f.toJira}</td><td>{f.toTrello}</td><td>{f.notWritten}</td></tr>)}</tbody>
            </table>
          </div>
        </Card>)}
      <p className={hint}>Not adopted (left as they are; new records are created by the running flow): cards {untouched(s.untouched.cards)}; issues {untouched(s.untouched.issues)}.</p>
      {s.descriptions.length > 0 && (
        <Disclosure variant="panel" summary={`Descriptions to rewrite or hold (${s.descriptions.length})`}>
          <ul className="space-y-1.5 px-4 py-3 text-sm">{s.descriptions.map((x, n) => (
            <li key={n} className="flex flex-wrap items-center gap-2"><Badge tone={x.action === 'hold' ? 'amber' : 'blue'}>{x.action}</Badge>
              <ExternalLink href={x.issueUrl}>{x.issue}</ExternalLink> / <ExternalLink href={x.cardUrl}>{x.card}</ExternalLink> {x.title}: <span className={hint}>{x.reason}</span></li>))}</ul>
        </Disclosure>)}
      <Lines title="Pairs repaired by rule or confirmed manually" lines={d.repaired} />
      <Lines title="Held pairs" lines={d.held} />
      <Lines title="Skipped pairs" lines={d.skipped} />
      <Lines title="Deferred pairs" lines={d.deferred} />
      {s.attention.length > 0 && (
        <Disclosure variant="panel" summary={`Ambiguous or one-sided records (${s.attention.length})`}>
          <ul className="space-y-1.5 px-4 py-3 text-sm">{s.attention.map((r, n) => <li key={n}><Badge tone="slate">{r.class}</Badge> <ExternalLink href={r.url}>{r.provider === 'jira' ? r.ref : r.title}</ExternalLink>{r.archived ? ' (archived)' : ''}: <span className={hint}>{r.detail}</span></li>)}</ul>
        </Disclosure>)}
      {s.manualCandidates.length > 0 && (
        <Disclosure variant="panel" defaultOpen warning summary={`Possible pairs the planner could not prove (${s.manualCandidates.length})`}>
          <div className="px-4 py-3 text-sm">
          <p className={hint}>Check a pair only after comparing both records; confirmed pairs are adopted as manual pairs (re-run the dry run to preview them).</p>
          <ul className="mt-3 space-y-2.5">{s.manualCandidates.map(m => {
            const checked = options.manualPairs.some(p => p.cardId === m.cardId);
            const conflict = !checked && options.manualPairs.some(p => p.issueKey === m.issueKey);
            return (
              <li key={m.cardId}><label className={cx('flex items-start gap-3', conflict && 'opacity-60')}>
                <Checkbox className="mt-0.5" checked={checked} disabled={conflict} onChange={on => toggle({ cardId: m.cardId, issueKey: m.issueKey }, on)} />
                <span><ExternalLink href={m.cardUrl}>{m.cardTitle}</ExternalLink>{m.archived ? ' (archived)' : ''} ↔ <ExternalLink href={m.issueUrl}>{m.issueKey} {m.issueTitle}</ExternalLink> <span className={hint}>{conflict ? `${m.issueKey} already paired above` : m.reason}</span></span>
              </label></li>);
          })}</ul>
          </div>
        </Disclosure>)}
      {s.reportText && (
        <Disclosure summary="Dry-run output">
          <pre className="max-h-72 overflow-auto rounded-lg border border-line-subtle bg-surface-subtle p-3 font-mono text-xs whitespace-pre-wrap text-fg-secondary">{s.reportText}</pre></Disclosure>)}
    </div>
  );
}

function DryRunStep({ identity, draft, jobId, options, setOptions, ranWith, onRerun, onBack, onNext }: {
  identity: OnboardingIdentity; draft: Draft; jobId: string | null; options: Options; setOptions: (o: Options) => void; ranWith: Options | null;
  onRerun: (jobId: string) => void; onBack: () => void; onNext: () => void;
}) {
  const flow = identity.flowName;
  const job = useJob(jobId), prepare = usePrepareDryRun(), cancel = useCancelDraft();
  const [cancelJob, setCancelJob] = useState<string | null>(null);
  const [logHidden, setLogHidden] = useState<string | null>(null);
  const cancelled = useJob(cancelJob);
  const done = job.data?.status === 'succeeded';
  const summary = useDryRun(flow, done ? jobId : null);
  const changed = !sameOptions(ranWith, options);
  useEffect(() => { if (cancelled.data?.status === 'succeeded') navigate('/'); }, [cancelled.data?.status]);
  const rerun = () => prepare.mutate({ ...identity, config: withOptions(draft, options) }, { onSuccess: accepted => onRerun(accepted.jobId) });
  const busy = job.data?.status === 'running' || prepare.isPending || cancel.isPending || cancelled.data?.status === 'running';
  return (
    <div className="space-y-5">
      {logHidden !== jobId && <JobPanel flow={flow} job={job.data} error={job.isError ? message(job.error) : null} onDismiss={() => setLogHidden(jobId)} />}
      {cancelJob && <JobPanel flow={flow} job={cancelled.data} error={cancelled.isError ? message(cancelled.error) : null} onDismiss={() => setCancelJob(null)} />}
      {job.data?.status === 'failed' && <Notice tone="red">The dry run failed. Read the output above; go back to the mappings or run it again. The draft flow stays stopped until you discard it.</Notice>}
      {done && summary.isPending && <Skeleton className="h-40" />}
      {summary.error && <Notice tone="red">Could not read the dry-run result: {message(summary.error)}</Notice>}
      {summary.data && <Summary s={summary.data} options={options} setOptions={setOptions} />}
      <Card>
        <CardHeader title="Adoption options" aside={changed ? <Badge tone="amber">changed: re-run the dry run to preview</Badge> : undefined} />
        <div className="grid gap-6 px-5 py-5 sm:grid-cols-2">
          <Radio name="Conflict rule" value={options.rule} onChange={rule => setOptions({ ...options, rule })} options={[
            { value: 'trello-leads', label: 'Trello leads', help: 'differing fields take the card value' },
            { value: 'last-change-wins', label: 'Last change wins', help: 'the side changed last wins per pair' }]} />
          <Radio name="Archived cards" value={options.archived} onChange={archived => setOptions({ ...options, archived })} options={[
            { value: 'suspended', label: 'Store suspended', help: 'pairs of archived cards are kept but not synced' },
            { value: 'skip', label: 'Skip', help: 'pairs of archived cards are left out' }]} />
        </div>
      </Card>
      {(prepare.error || cancel.error) && <Notice tone="red">{message(prepare.error ?? cancel.error)}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <Button icon={ArrowLeft} disabled={busy} onClick={onBack}>Back to Mappings</Button>
        <Button variant="danger-subtle" icon={Trash2} disabled={busy || !!cancelJob} onClick={() => cancel.mutate({ flow }, { onSuccess: accepted => setCancelJob(accepted.jobId) })}>Discard Draft</Button>
        <Button icon={RefreshCw} disabled={busy} onClick={rerun}>Re-run Dry Run</Button>
        <Button className="ml-auto" variant="primary" icon={ArrowRight} disabled={busy || !summary.data?.dryRun || changed || !!cancelJob} onClick={onNext}
          title={changed ? 'Re-run the dry run to preview your changed options first' : undefined}>Continue to Go Live</Button>
      </div>
    </div>
  );
}

// ---- 4. Go live -------------------------------------------------------------------------------------
function GoLiveStep({ identity, run, options, onBack }: { identity: OnboardingIdentity; run: string | null; options: Options; onBack: () => void }) {
  const flow = identity.flowName;
  const summary = useDryRun(flow, run), activate = useActivateFlow();
  const [confirmed, setConfirmed] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useJob(jobId);
  const ok = job.data?.status === 'succeeded';
  useEffect(() => { if (!ok) return; const timer = window.setTimeout(() => navigate(`/flows/${flow}`), 2500); return () => window.clearTimeout(timer); }, [ok, flow]);
  const s = summary.data, d = s?.dryRun;
  const stale = activate.error instanceof ApiFailure && activate.error.code === 'plan_changed';
  const items = useMemo(() => !s || !d ? [] : [
    `Verify that the adoption plan on the host is still the one you reviewed (fingerprint ${s.planSha256.slice(0, 12)}).`,
    d.pairs.adopt + d.pairs.suspended > 0
      ? `Adopt ${d.pairs.adopt} pairs${options.manualPairs.length ? ` (including ${options.manualPairs.length} manual)` : ''}, store ${d.pairs.suspended} archived pairs ${options.archived === 'skip' ? '(skipped)' : 'suspended'}, and write ${d.footers.cards + d.footers.issues} footers (rule ${options.rule}).`
      : 'Nothing to adopt: the board and project have no linked records, so adoption is skipped.',
    `Start jt-sync-engine@${flow}.service and its daily backup, then wait for the first completed cycle (about ${d.firstCycleWrites} engine writes, budget ${d.budget}).`
  ], [s, d, options, flow]);
  if (summary.isPending) return <Skeleton className="h-60" />;
  if (!s || !d) return <Notice tone="red" action={<Button size="sm" icon={ArrowLeft} onClick={onBack}>Back</Button>}>The dry-run result is not available: {message(summary.error) ?? 'run the dry run again'}</Notice>;
  const adoptablePairs = s.counts.mutualPairs + s.counts.repairablePairs + options.manualPairs.length;
  const needsConfirm = adoptablePairs > 0;
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="What happens now" aside={<span className={hint}>plan <span className={mono} title={s.planSha256}>{s.planSha256.slice(0, 12)}</span> · planned {fmtDateTime(s.plannedAt)}</span>} />
        <ol className="list-decimal space-y-2 py-4 pr-5 pl-10 text-sm leading-6 marker:text-fg-muted">{items.map((line, n) => <li key={n}>{line}</li>)}</ol>
      </Card>
      {needsConfirm ? (
        <Card tone="warning">
          <CheckboxField className="px-5 py-4" checked={confirmed} disabled={!!jobId} onChange={setConfirmed}
            label="I have switched off any previous sync tool (e.g., Unito) for this board."
            description="Two sync tools on one board write against each other; switch off the previous tool before starting JT Sync." />
        </Card>
      ) : (
        <Notice tone="blue" icon={ShieldCheck}>
          New board — no existing pairs to adopt. Sync will start for newly created cards and issues.
        </Notice>
      )}
      {jobId && <JobPanel flow={flow} job={job.data} error={job.isError ? message(job.error) : null} />}
      {activate.error && <Notice tone="red">{message(activate.error)}</Notice>}
      {ok && <Notice tone="green" icon={ShieldCheck}>Flow {identity.label} is live. Opening its page…</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <Button icon={ArrowLeft} disabled={!!jobId && !job.data?.finishedAt} onClick={onBack}>{stale ? 'Back: re-run the dry run' : 'Back'}</Button>
        {ok ? <Button className="ml-auto" variant="primary" icon={Play} onClick={() => navigate(`/flows/${flow}`)}>Open flow</Button>
          : <Button className="ml-auto" variant="primary" icon={Rocket} disabled={(needsConfirm && !confirmed) || activate.isPending || (!!jobId && job.data?.status !== 'failed')}
            onClick={() => activate.mutate({ flow, planSha256: s.planSha256, ...(needsConfirm ? { priorSyncOffConfirmed: true } : {}), adoptionOptions: options }, { onSuccess: accepted => setJobId(accepted.jobId) })}>
            {activate.isPending ? 'Starting…' : job.data?.status === 'failed' ? 'Try again' : needsConfirm ? 'Adopt & Start Sync' : 'Activate & start'}
          </Button>}
      </div>
    </div>
  );
}
