// VS4 onboarding wizard (/flows/new): 1. board & project, 2. mappings (the VS3 editor sections on a local draft),
// 3. adoption dry run (a stopped draft flow on the host, GET requests only), 4. confirm & go live (prior-sync
// confirmation when adopting existing pairs, direct activation for greenfield boards). Every host change is a job with live output.
import { AlertTriangle, ArrowLeft, ArrowRight, CalendarClock, Check, CircleCheck, FlaskConical, Gauge, ListChecks, Puzzle, RefreshCw, Rocket, Search, ShieldCheck, Trash2, Users } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type ReactNode, type Ref, type SetStateAction } from 'react';
import type {
  AdoptionRule, ArchivedHandling, ConfigFieldError, DryRunSummary, EditableFlowConfig, ManualPair, OnboardingIdentity, ProposeResponse
} from '../../server/api-types.ts';
import { doneNotice } from '../../server/mapping-rules.ts';
import { ApiFailure, useActivateFlow, useCancelDraft, useDraft, useDryRun, useFlow, useFlows, useJob, useOnboardingSources, usePrepareDryRun, usePropose } from './api.ts';
import { isFlowBreaker, JobPanel } from './controls.tsx';
import { fmtDateTime, fmtNumber, fmtTime, plural } from './format.ts';
import { deferredNote, durationHint, flowNameProblem, parseAdoptionOutcome, suggestFlowName, wizardNotices, type AdoptionOutcome } from './onboarding-model.ts';
import { navigate } from './router.ts';
import { FieldsSection, GeneralSection, LabelsSection, ListsSection, PeopleSection, type Discovered } from './settings-sections.tsx';
import { applyStatusDiscovery, applyUserDiscovery, budget, intakeLimit, pruneOwner, sectionOf, type Draft, type SectionId } from './settings-model.ts';
import { Select } from './Select.tsx';
import { Badge, Button, ButtonLink, Card, CardHeader, Checkbox, CheckboxField, cx, Disclosure, Empty, ExternalLink, FormField, hint, Input, InternalLink, mono, Notice, PageHeader, Skeleton, SyncBridge, TabBar, textLink } from './ui.tsx';

const message = (error: unknown) => error instanceof Error ? error.message : null;
type Step = 1 | 2 | 3 | 4;
const steps: { n: Step; label: string; lead: string }[] = [
  { n: 1, label: 'Board & Project', lead: 'Pick the Trello board and the Jira project that belong together. Nothing is written yet.' },
  { n: 2, label: 'Review Mappings', lead: 'JT Sync matched lists, statuses, people and fields by name. Check each tab, then run the dry run.' },
  { n: 3, label: 'Adoption Dry Run', lead: 'A read-only rehearsal: what going live would adopt and write. Nothing is written to Trello or Jira.' },
  { n: 4, label: 'Confirm & Go Live', lead: 'The reviewed plan is applied exactly as previewed, then the flow starts syncing.' }
];
const ruleLabels: Record<string, string> = { 'trello-leads': 'Trello leads', 'last-change-wins': 'Last change wins' };
/** The planner's record classes in plain words. */
const classLabels: Record<string, string> = { noLink: 'without a link', oneSided: 'linked from one side only', ambiguous: 'ambiguous', outside: 'linked outside this board or project',
  security: 'security-restricted', mutual: 'paired', repairable: 'repairable' };
const classLabel = (name: string) => classLabels[name] ?? name;
interface Options { rule: AdoptionRule; archived: ArchivedHandling; manualPairs: ManualPair[] }
const sameOptions = (a: Options | null, b: Options) => !!a && a.rule === b.rule && a.archived === b.archived
  && JSON.stringify([...a.manualPairs].sort((x, y) => x.cardId.localeCompare(y.cardId))) === JSON.stringify([...b.manualPairs].sort((x, y) => x.cardId.localeCompare(y.cardId)));

function Progress({ step: at, lead, complete }: { step: Step; lead: Ref<HTMLParagraphElement>; complete?: boolean }) {
  const step = complete ? steps.length + 1 : at;
  return (
    <div className="rounded-xl border border-line bg-surface shadow-card">
      <ol className="grid grid-cols-2 gap-x-4 gap-y-3 px-5 py-4 sm:grid-cols-4" aria-label="Steps">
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
      <p ref={lead} tabIndex={-1} className="rounded-b-xl border-t border-line-subtle px-5 py-2.5 text-label text-fg-secondary outline-none">
        <span className="font-medium text-fg">{complete ? 'All four steps done.' : `Step ${at} of ${steps.length}.`}</span>{' '}
        {complete ? 'The go-live finished; what it did is shown below.' : steps[at - 1]!.lead}
      </p>
    </div>
  );
}

/** Where step 2's mappings come from when a draft is continued: the draft's saved ones, or a fresh proposal (and why). */
type Origin = { flow: string; savedAt: string; from: 'saved' | 'unreadable' | 'changed' };

/** draft: continue that stopped, never-started draft (/flows/new?draft=FLOW) instead of adding a new flow. */
export function OnboardingWizard({ draft: draftFlow = null }: { draft?: string | null }) {
  const resume = useDraft(draftFlow), saved = resume.data;
  const [origin, setOrigin] = useState<Origin | null>(null);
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
  const [live, setLive] = useState(false);
  const dirty = step > 1 && !live;
  // Each step starts at its top, with keyboard focus on its lead: the button that led here is gone.
  const lead = useRef<HTMLParagraphElement>(null), mounted = useRef(false);
  useEffect(() => {
    if (mounted.current) lead.current?.focus({ preventScroll: true });
    mounted.current = true;
    window.scrollTo(0, 0);
  }, [step]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  return (
    <div className="space-y-6 pb-8">
      <PageHeader back={draftFlow ? { to: `/flows/${draftFlow}`, label: draftFlow } : { to: '/', label: 'All flows' }} title={draftFlow ? 'Continue setup' : 'Add flow'}
        subtitle={identity ? <>{identity.label} · <span className={mono}>{identity.flowName}</span></>
          : draftFlow ? <>Draft <span className={mono}>{draftFlow}</span>: review the mappings, run the dry run again and go live</> : 'Connect a Trello board and a Jira project in four guided steps'} />
      <Progress step={step} lead={lead} complete={live} />
      {draftFlow && resume.isPending && <div className="grid gap-4 lg:grid-cols-2"><Skeleton className="h-80" /><Skeleton className="h-80" /></div>}
      {draftFlow && resume.isError && <Notice tone="red" action={<ButtonLink size="sm" to="/flows/new">Add a new flow</ButtonLink>}>
        The draft {draftFlow} cannot be continued: {message(resume.error)}</Notice>}
      {step === 1 && (!draftFlow || saved) && <BoardStep initial={identity ?? saved?.identity} resuming={saved?.identity.flowName} onProposed={p => {
        // A continued draft starts from its saved mappings while board, project and issue type stay the same; otherwise from the proposal.
        const same = !!saved && p.identity.boardId === saved.identity.boardId && p.identity.projectId === saved.identity.projectId && p.identity.issueTypeId === saved.identity.issueTypeId;
        const start = same && saved.config ? saved.config : p.draft;
        setProposal(p); setDraft(structuredClone(start)); setManualPairs(same && saved.config ? saved.manualPairs : []);
        setOrigin(saved ? { flow: saved.identity.flowName, savedAt: saved.approvedAt, from: !same ? 'changed' : saved.config ? 'saved' : 'unreadable' } : null);
        setStep(2);
      }} />}
      {step === 2 && proposal && draft && <MappingStep proposal={proposal} setProposal={setProposal} draft={draft} setDraft={setDraft} options={options} origin={origin}
        onBack={() => setStep(1)} onStarted={jobId => { setPrepareJob(jobId); setRanWith(options); setStep(3); }} />}
      {step === 3 && proposal && draft && <DryRunStep identity={proposal.identity} draft={draft} jobId={prepareJob} options={options} setOptions={setOptions} ranWith={ranWith}
        onRerun={jobId => { setPrepareJob(jobId); setRanWith(options); }} onBack={() => setStep(2)} onNext={() => setStep(4)} />}
      {step === 4 && proposal && <GoLiveStep identity={proposal.identity} run={prepareJob} options={options} onBack={() => setStep(3)} onLive={() => setLive(true)} />}
    </div>
  );
}

// ---- 1. Board & project ---------------------------------------------------------------------------
function Picker<T extends { alreadySyncedBy: string | null; draft: boolean }>({ title, items, selected, ownDraft, onSelect, search, setSearch, render, keyOf, empty }: {
  title: string; items: T[]; selected: string; ownDraft?: string; onSelect: (item: T) => void; search: string; setSearch: (text: string) => void;
  render: (item: T) => ReactNode; keyOf: (item: T) => string; empty: string;
}) {
  const id = useId();
  const isSyncedOther = (item: T) => !!item.alreadySyncedBy && item.alreadySyncedBy !== ownDraft;
  const open = items.filter(i => !isSyncedOther(i)), locked = items.filter(isSyncedOther);
  const drafts = locked.filter(i => i.draft).length;
  return (
    <Card>
      <CardHeader title={title} aside={<span className={hint}>{fmtNumber(open.length)} available</span>} />
      <div className="px-4 py-3">
        <Input icon={Search} id={id} aria-label={`Search ${title}`} value={search} onChange={e => setSearch(e.target.value)} placeholder="Search…" className="w-full" />
      </div>
      <ul role="listbox" aria-label={title} className="max-h-80 overflow-y-auto border-t border-line-subtle p-1.5">
        {open.map(item => {
          const key = keyOf(item), on = key === selected;
          return (
            <li key={key} role="option" aria-selected={on}>
              <button type="button" onClick={() => onSelect(item)}
                className={cx('flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-colors', on ? 'bg-accent/10' : 'hover:bg-surface-muted')}>
                <span className={cx('grid size-4 shrink-0 place-items-center rounded-full border', on ? 'border-accent bg-accent' : 'border-line-strong bg-surface')}>{on && <Check aria-hidden strokeWidth={3} className="size-2.5 text-accent-contrast" />}</span>
                <span className="min-w-0 flex-1 truncate">{render(item)}</span>
              </button>
            </li>);
        })}
      </ul>
      {!open.length && <Empty>{empty}</Empty>}
      {locked.length > 0 && (
        <Disclosure defaultOpen={drafts > 0} summary={<span className="text-label">{drafts ? `Already synced or in setup (${locked.length})` : `Already synced (${locked.length})`}</span>} className="border-t border-line-subtle px-5 py-2.5">
          <ul className="space-y-1.5 pb-1 text-sm text-fg-muted">
            {locked.map(item => (
              <li key={keyOf(item)} className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <span className="min-w-0 flex-1 truncate">{render(item)}</span>
                {item.draft
                  ? <span className="flex items-center gap-2"><Badge tone="amber">draft {item.alreadySyncedBy}</Badge>
                      <InternalLink to={`/flows/new?draft=${item.alreadySyncedBy}`} className={cx(textLink, 'text-label')} aria-label={`Continue the setup of draft ${item.alreadySyncedBy}`}>Continue</InternalLink></span>
                  : <Badge tone="slate">flow {item.alreadySyncedBy}</Badge>}
              </li>))}
          </ul>
          {drafts > 0 && <p className={cx(hint, 'pb-1 pt-1.5')}>A draft was saved by an earlier dry run and has never run. Continue it, or discard it on its flow page, to use its board or project again.</p>}
        </Disclosure>)}
    </Card>
  );
}

/** resuming: the draft being continued; its name stays fixed and its own board and project are not "already synced". */
function BoardStep({ initial, resuming, onProposed }: { initial?: OnboardingIdentity; resuming?: string; onProposed: (p: ProposeResponse) => void }) {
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
  const ownDraft = resuming ?? (initial?.flowName && (flows.data?.flows ?? []).some(f => f.flow === initial.flowName && f.draft) ? initial.flowName : undefined);
  const taken = (flows.data?.flows ?? []).filter(f => f.flow !== ownDraft).map(f => f.flow);
  const problem = flowNameProblem(flowName, taken);
  const match = (text: string, query: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const id = useId();
  if (sources.isPending) return <div className="grid gap-4 lg:grid-cols-2"><Skeleton className="h-80" /><Skeleton className="h-80" /></div>;
  if (sources.isError && !data) return <Notice tone="red" action={<Button size="sm" icon={RefreshCw} onClick={() => void sources.refetch()}>Try again</Button>}>Could not read boards and projects: {message(sources.error)}</Notice>;
  if (!data) return null;
  if (!data.credentialSource) return <Notice tone="amber">No credential source configured yet: set up shared Jira and Trello accounts on the Credentials page first.</Notice>;
  const missing = !board && !project ? 'Choose a Trello board and a Jira project to continue.' : !board ? 'Choose a Trello board to continue.' : !project ? 'Choose a Jira project to continue.'
    : !type ? 'Choose an issue type to continue.' : problem ? `Flow name: ${problem}.` : !label.trim() ? 'Enter a display label to continue.' : null;
  const identity: OnboardingIdentity | null = board && project && type && !problem && label.trim()
    ? { flowName, label: label.trim(), credentialSource: data.credentialSource, boardId: board.id, boardShortLink: board.shortLink, projectId: project.id, projectKey: project.key, issueTypeId: type.id, issueTypeName: type.name }
    : null;
  return (
    <div className="space-y-5">
      <Card>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
          <label htmlFor={`${id}-source`} className="text-sm font-medium">Sync account</label>
          <Select id={`${id}-source`} value={data.credentialSource} onChange={setSource} options={data.credentialSources.map(s => ({ value: s.id, label: s.label }))} />
          <span className={hint} title={`Read ${fmtDateTime(data.readAt)} with GET requests only`}>The boards and projects this account can see, read at {fmtTime(data.readAt)} (read-only).</span>
          <Button className="ml-auto" size="sm" icon={RefreshCw} iconClassName={sources.isFetching ? 'animate-spin' : undefined} disabled={sources.isFetching} onClick={() => void sources.refetch()}>{sources.isFetching ? 'Reading…' : 'Refresh'}</Button>
        </div>
      </Card>
      <div className="grid gap-5 lg:grid-cols-2">
        <Picker title="Trello board" items={data.boards.filter(b => match(b.name, boardSearch))} selected={boardId} ownDraft={ownDraft} search={boardSearch} setSearch={setBoardSearch} keyOf={b => b.id}
          empty="No board to onboard matches." render={b => <>{b.name} <span className={cx(mono, 'text-fg-muted')}>{b.shortLink}</span></>}
          onSelect={b => { setBoardId(b.id); if (!labelEdited) setLabel(b.name); }} />
        <Picker title="Jira project" items={data.projects.filter(p => match(`${p.key} ${p.name}`, projectSearch))} selected={projectId} ownDraft={ownDraft} search={projectSearch} setSearch={setProjectSearch} keyOf={p => p.id}
          empty="No project to onboard matches." render={p => <><span className={cx(mono, 'font-semibold')}>{p.key}</span> {p.name}</>}
          onSelect={p => { setProjectId(p.id); setTypeId((p.issueTypes.find(t => t.name === 'Task') ?? p.issueTypes[0])?.id ?? ''); if (!flowEdited) setFlowName(suggestFlowName(p.key)); }} />
      </div>
      <Card>
        <CardHeader title={resuming ? `Draft ${resuming}` : 'New flow'} aside={board && project
          ? <SyncBridge jiraUrl={null} projectKey={project.key} trelloUrl={null} boardShortLink={board.name} />
          : <span className={hint}>Filled in from your choice above; adjust if needed</span>} />
        <div className="grid gap-5 px-5 py-5 sm:grid-cols-3">
          <FormField label="Issue type" help="New cards create Jira issues of this type">
            {field => <Select {...field} value={typeId} disabled={!project} onChange={setTypeId} className="w-full" placeholder="Choose a project first"
              options={project?.issueTypes.map(t => ({ value: t.id, label: t.name })) ?? []} />}
          </FormField>
          <FormField label="Flow name" error={flowName && problem ? problem : undefined} help={resuming ? 'The draft keeps its name; discard it on its flow page to choose another' : 'Lower-case; names the service, state file and URL'}>
            {field => <Input {...field} mono value={flowName} readOnly={!!resuming} onChange={e => { setFlowEdited(true); setFlowName(e.target.value.trim()); }} placeholder="e.g. mobile-app" invalid={!!flowName && !!problem} className="w-full" />}
          </FormField>
          <FormField label="Display label" help="The name shown on the overview">
            {field => <Input {...field} value={label} maxLength={80} onChange={e => { setLabelEdited(true); setLabel(e.target.value); }} placeholder="Board name" className="w-full" />}
          </FormField>
        </div>
      </Card>
      {propose.error && <Notice tone="red">{message(propose.error)}</Notice>}
      <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
        <span className={hint} aria-live="polite">{propose.isPending ? 'Reading lists, statuses, people and fields…' : missing ?? 'Next, JT Sync reads both sides and proposes the mappings.'}</span>
        <Button variant="primary" iconEnd={ArrowRight} disabled={!identity || propose.isPending} onClick={() => identity && propose.mutate(identity, { onSuccess: onProposed })}>
          {propose.isPending ? 'Reading…' : 'Propose Mappings'}
        </Button>
      </div>
    </div>
  );
}

// ---- 2. Mappings ------------------------------------------------------------------------------------
/** In review order: the mappings a board owner knows first, engine tuning last. */
const sections: { id: SectionId; label: string; icon: typeof Gauge }[] = [
  { id: 'lists', label: 'Lists & statuses', icon: ListChecks }, { id: 'people', label: 'People', icon: Users },
  { id: 'labels', label: 'Labels & due dates', icon: CalendarClock }, { id: 'fields', label: 'Custom & footer fields', icon: Puzzle }, { id: 'general', label: 'General & sync', icon: Gauge }
];
/** The reviewed draft with the adoption choices of step 3 (manual pairs travel in the candidate's adoption section). */
const withOptions = (draft: Draft, options: Options) => ({ ...draft, adoption: { rule: options.rule, archived: options.archived, ...(options.manualPairs.length ? { manualPairs: options.manualPairs } : {}) } }) as EditableFlowConfig;

function MappingStep({ proposal, setProposal, draft, setDraft, options, origin, onBack, onStarted }: {
  proposal: ProposeResponse; setProposal: (p: ProposeResponse) => void; draft: Draft; setDraft: Dispatch<SetStateAction<Draft | null>>; options: Options;
  origin: Origin | null; onBack: () => void; onStarted: (jobId: string) => void;
}) {
  const [section, setSection] = useState<SectionId>('lists');
  const [errors, setErrors] = useState<ConfigFieldError[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set(proposal.draft.users.filter(u => !u.confirmed).map(u => u.trelloMemberId)));
  const refresh = usePropose(), prepare = usePrepareDryRun();
  const update = (change: (d: Draft) => void) => { setErrors([]); setDraft(current => { const next = structuredClone(current!); change(next); pruneOwner(next); return next; }); };
  const rerun = (apply: (p: ProposeResponse) => void) => refresh.mutate(proposal.identity, { onSuccess: p => { setProposal({ ...proposal, statusDiscovery: p.statusDiscovery, userDiscovery: p.userDiscovery, fieldDiscovery: p.fieldDiscovery }); apply(p); } });
  const found = <T,>(data: T, run: () => void, extra?: string[]): Discovered<T> => ({ data, pending: refresh.isPending, error: message(refresh.error), run, notes: extra });
  // The notices follow the draft: each one goes when its cause is fixed and comes back with it.
  const gaps = wizardNotices(draft, proposal), b = budget(draft);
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
      {origin?.from === 'saved' && <Notice tone="blue">These are the mappings saved with draft <span className={mono}>{origin.flow}</span> at its last dry run ({fmtDateTime(origin.savedAt)}), including your adoption choices.
        Anything added to the board or project since then is not mapped yet: the refresh buttons on the Lists & statuses and People tabs add it.</Notice>}
      {origin?.from === 'unreadable' && <Notice tone="amber">The saved mappings of draft <span className={mono}>{origin.flow}</span> cannot be read, so this is a fresh proposal. Check every tab before the dry run.</Notice>}
      {origin?.from === 'changed' && <Notice tone="amber">You chose another board, project or issue type than draft <span className={mono}>{origin.flow}</span> had, so this is a fresh proposal. Check every tab before the dry run.</Notice>}
      {(gaps.lists.length > 0 || gaps.statuses.length > 0) && (
        <Notice tone="amber">
          {gaps.lists.length > 0 && <p><strong>Trello {gaps.lists.length === 1 ? 'list' : 'lists'} without a Jira status</strong> (cards there are not synced): {gaps.lists.join(', ')}</p>}
          {gaps.statuses.length > 0 && <p><strong>Jira {gaps.statuses.length === 1 ? 'status' : 'statuses'} without a Trello list</strong> (issues there are not synced): {gaps.statuses.join(', ')}</p>}
          <p className="text-fg-secondary">Fine if intended; otherwise map them on the Lists & statuses tab.</p>
        </Notice>)}
      {gaps.done && <Notice tone="amber">{doneNotice(gaps.done)}.</Notice>}
      {gaps.owner && <Notice tone="blue">{gaps.owner}.</Notice>}
      {gaps.other.map((w, n) => <Notice key={n} tone="blue">{w}</Notice>)}
      <TabBar label="Mapping sections" idPrefix="wizard-tab" controls={() => 'wizard-panel'} selected={section} onSelect={setSection}
        tabs={sections.map(t => {
          const count = errorsOf(t.id).length;
          const open = t.id === 'lists' ? gaps.lists.length + gaps.statuses.length + (gaps.done ? 1 : 0) : t.id === 'people' ? draft.users.filter(u => !u.confirmed && fresh.has(u.trelloMemberId)).length : 0;
          return { ...t, count: count || open || undefined, countTone: count ? 'red' as const : 'amber' as const };
        })} />
      <div role="tabpanel" id="wizard-panel" aria-labelledby={`wizard-tab-${section}`}>
        {section === 'general' && <GeneralSection {...base} errors={errorsOf('general')} info={info} />}
        {section === 'lists' && <ListsSection {...base} errors={errorsOf('lists')} found={found(proposal.statusDiscovery, () => rerun(p => {
          setNotes(applyStatusDiscovery(structuredClone(draft), p.statusDiscovery)); update(d => { applyStatusDiscovery(d, p.statusDiscovery); });
        }), notes)} />}
        {section === 'people' && <PeopleSection {...base} errors={errorsOf('people')} fresh={fresh} found={found(proposal.userDiscovery, () => rerun(p => {
          const added = applyUserDiscovery(structuredClone(draft), p.userDiscovery); setFresh(prev => new Set([...prev, ...added])); update(d => { applyUserDiscovery(d, p.userDiscovery); });
        }))} fields={found(proposal.fieldDiscovery, () => rerun(() => {}))} />}
        {section === 'labels' && <LabelsSection {...base} errors={errorsOf('labels')} />}
        {section === 'fields' && <FieldsSection {...base} errors={errorsOf('fields')} found={found(proposal.fieldDiscovery, () => rerun(() => {}))} />}
      </div>
      {prepare.error && !(prepare.error instanceof ApiFailure && Array.isArray(prepare.error.details)) && <Notice tone="red">{message(prepare.error)}</Notice>}
      {errors.length > 0 && <Notice tone="red">The engine refuses this configuration: {errors.map(e => e.message).join('; ')}</Notice>}
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface px-5 py-3.5 shadow-card">
        <Button icon={ArrowLeft} onClick={onBack}>Back</Button>
        <Badge tone={b.ok ? 'green' : 'red'} icon={Gauge} title="The most this flow could write in one cycle: intake per cycle × worst-case writes per new record. The dry run shows what the first cycle actually writes.">Max. writes per cycle {b.total} / {intakeLimit}</Badge>
        <span className={hint}>{b.ok ? 'The dry run saves this draft on the host (stopped) and reads both sides. It writes nothing to Trello or Jira.'
          : 'Over the write budget: lower Intake per cycle or sync fewer fields on the General & sync tab.'}</span>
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
  const untouched = (record: Record<string, number>) => Object.entries(record).map(([k, n]) => `${n} ${classLabel(k)}`).join(', ') || 'none';
  const heldDescriptions = s.descriptions.filter(x => x.action === 'hold').length, over = d.firstCycleWrites > d.budget;
  const review = s.manualCandidates.length;
  const found = d.pairs.adopt + d.pairs.suspended + d.pairs.held + d.pairs.skipped + d.pairs.deferred + d.pairs.alreadyAdopted;
  const toggle = (pair: ManualPair, on: boolean) => setOptions({ ...options, manualPairs: on ? [...options.manualPairs, pair] : options.manualPairs.filter(p => p.cardId !== pair.cardId) });
  return (
    <div className="space-y-4">
      <Notice tone={over ? 'amber' : review ? 'blue' : 'green'}>
        <p className="font-medium">{d.pairs.adopt + d.pairs.suspended > 0
          ? `${plural(d.pairs.adopt, 'pair')} ready to adopt${d.pairs.suspended ? `, ${plural(d.pairs.suspended, 'archived pair')} kept suspended` : ''}${review ? ` · ${plural(review, 'possible match', 'possible matches')} for you to decide below` : ''}.`
          : 'No linked records yet: the flow starts with an empty slate.'}</p>
        {over && <p>The first cycle needs more writes than its budget: {plural(d.pairs.deferred, 'pair')} will follow in later runs.</p>}
        {holds > 0 && <p className="text-fg-secondary">{plural(holds, 'item')} held back: {holds === 1 ? 'it stays as it is' : 'they stay as they are'} on both sides until you reactivate {holds === 1 ? 'it' : 'them'} on the flow page. Going live is safe either way.</p>}
      </Notice>
      {review > 0 && (
        <Disclosure variant="panel" defaultOpen warning summary={`Possible ${review === 1 ? 'match' : 'matches'} for you to decide (${review})`}>
          <div className="px-4 py-3 text-sm">
            <p className={hint}>These look like pairs, but carry no link that proves it. Compare both records, tick a pair to adopt it too, then re-run the dry run. Left unticked, both records stay exactly as they are and are not synced; nothing is duplicated.</p>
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
      <p className="text-sm leading-6 text-fg-secondary">
        Board <ExternalLink href={s.board.url}>{s.board.name}</ExternalLink> ({fmtNumber(s.counts.cards)} cards, {fmtNumber(s.counts.archivedCards)} archived) and project{' '}
        <ExternalLink href={s.project.url}>{s.project.key}</ExternalLink> ({fmtNumber(s.counts.issues)} issues), read {fmtDateTime(s.readAt)}. Nothing was written to Trello or Jira.
      </p>
      <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
        <StatCard label="Pairs to adopt" value={fmtNumber(d.pairs.adopt)} help={`of ${plural(found, 'linked pair')} found${d.pairs.alreadyAdopted ? `, ${d.pairs.alreadyAdopted} already adopted` : ''}`} />
        <StatCard label="Archived pairs" value={fmtNumber(d.pairs.suspended)} help={d.archived === 'skip' ? 'archived cards are skipped' : 'kept, but not synced'} />
        <StatCard label="Link footers to write" value={fmtNumber(d.footers.cards + d.footers.issues)} help={`${plural(d.footers.cards, 'card')}, ${plural(d.footers.issues, 'issue')}, ${plural(d.footers.attachmentLines, 'attachment line')}`} />
        <StatCard label="First-cycle writes" value={<>{fmtNumber(d.firstCycleWrites)} <span className="text-sm font-medium text-fg-muted">/ {d.budget}</span></>} tone={d.firstCycleWrites > d.budget ? 'red' : undefined}
          help={d.pairs.deferred ? `${plural(d.pairs.deferred, 'pair')} deferred to a later run` : 'within the budget'} />
        <StatCard label="Held" value={fmtNumber(holds)} tone={holds ? 'amber' : undefined} help={`${plural(d.pairs.held, 'pair')}, ${plural(heldDescriptions, 'description')}; ${d.pairs.skipped} skipped`} />
      </div>
      {d.fields.length > 0 && (
        <Card>
          <CardHeader title="Differences per field" aside={<span className={hint}>Where the sides differ: {ruleLabels[d.rule] ?? d.rule}</span>} />
          <div className="overflow-x-auto">
            <table>
              <thead><tr><th>Field</th><th>Already equal</th><th>Would update Jira</th><th>Would update Trello</th><th>Held back</th></tr></thead>
              <tbody>{d.fields.map(f => <tr key={f.field}><td className="font-medium capitalize">{f.field}</td><td>{f.equal}</td><td>{f.toJira}</td><td>{f.toTrello}</td><td>{f.notWritten}</td></tr>)}</tbody>
            </table>
          </div>
        </Card>)}
      <p className={hint}>Not adopted, left exactly as they are: cards {untouched(s.untouched.cards)}; issues {untouched(s.untouched.issues)}. Only records created after go-live get a counterpart.</p>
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
          <ul className="space-y-1.5 px-4 py-3 text-sm">{s.attention.map((r, n) => <li key={n}><Badge tone="slate">{classLabel(r.class)}</Badge> <ExternalLink href={r.url}>{r.provider === 'jira' ? r.ref : r.title}</ExternalLink>{r.archived ? ' (archived)' : ''}: <span className={hint}>{r.detail}</span></li>)}</ul>
        </Disclosure>)}
      {s.reportText && (
        <Disclosure summary="Raw dry-run report">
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
      {logHidden !== jobId && <JobPanel collapseWhenDone running="Saving the draft on the host and reading both sides. Nothing is written to Trello or Jira." flow={flow} job={job.data} error={job.isError ? message(job.error) : null} onDismiss={() => setLogHidden(jobId)} />}
      {cancelJob && <JobPanel flow={flow} job={cancelled.data} error={cancelled.isError ? message(cancelled.error) : null} onDismiss={() => setCancelJob(null)} />}
      {job.data?.status === 'failed' && <Notice tone="red">The dry run failed. Read the output above; go back to the mappings or run it again. The draft flow stays stopped until you discard it.</Notice>}
      {done && summary.isPending && <Skeleton className="h-40" />}
      {summary.error && <Notice tone="red">Could not read the dry-run result: {message(summary.error)}</Notice>}
      {summary.data && <Summary s={summary.data} options={options} setOptions={setOptions} />}
      <Card>
        <CardHeader title="Adoption options" description="How existing pairs are taken over. Change one, then re-run the dry run to preview it."
          aside={changed ? <Badge tone="amber">Changed: re-run the dry run</Badge> : undefined} />
        <div className="grid gap-6 px-5 py-5 sm:grid-cols-2">
          <Radio name="Where the two sides differ" value={options.rule} onChange={rule => setOptions({ ...options, rule })} options={[
            { value: 'trello-leads', label: 'Trello leads', help: 'Where the two sides differ, the card value is written to Jira' },
            { value: 'last-change-wins', label: 'Last change wins', help: 'Per pair, the side that changed last is written to the other' }]} />
          <Radio name="Archived cards" value={options.archived} onChange={archived => setOptions({ ...options, archived })} options={[
            { value: 'suspended', label: 'Keep, suspended', help: 'Pairs of archived cards are remembered but not synced' },
            { value: 'skip', label: 'Skip', help: 'Pairs of archived cards are left out' }]} />
        </div>
      </Card>
      {(prepare.error || cancel.error) && <Notice tone="red">{message(prepare.error ?? cancel.error)}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <Button icon={ArrowLeft} disabled={busy} onClick={onBack}>Back to Mappings</Button>
        <Button variant="danger-subtle" icon={Trash2} disabled={busy || !!cancelJob} title="Removes the stopped draft flow from the host; Trello and Jira stay untouched" onClick={() => cancel.mutate({ flow }, { onSuccess: accepted => setCancelJob(accepted.jobId) })}>Discard Draft</Button>
        <Button icon={RefreshCw} disabled={busy} onClick={rerun}>Re-run Dry Run</Button>
        <Button className="ml-auto" variant="primary" iconEnd={ArrowRight} disabled={busy || !summary.data?.dryRun || changed || !!cancelJob} onClick={onNext}
          title={changed ? 'Re-run the dry run to preview your changed options first' : undefined}>Continue to Go Live</Button>
      </div>
    </div>
  );
}

// ---- 4. Go live -------------------------------------------------------------------------------------
function GoLiveStep({ identity, run, options, onBack, onLive }: { identity: OnboardingIdentity; run: string | null; options: Options; onBack: () => void; onLive: () => void }) {
  const flow = identity.flowName;
  const summary = useDryRun(flow, run), activate = useActivateFlow();
  const [confirmed, setConfirmed] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useJob(jobId);
  const ok = job.data?.status === 'succeeded';
  // The running job scrolls into view; success takes its place and stays until the operator moves on.
  const panel = useRef<HTMLDivElement>(null), success = useRef<HTMLHeadingElement>(null), started = !!job.data;
  useEffect(() => { if (started) panel.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [started]);
  useEffect(() => { if (!ok) return; onLive(); window.scrollTo(0, 0); success.current?.focus({ preventScroll: true }); }, [ok]);
  const s = summary.data, d = s?.dryRun;
  const stale = activate.error instanceof ApiFailure && activate.error.code === 'plan_changed';
  const items = useMemo(() => !s || !d ? [] : [
    'Verify that the adoption plan on the host is still the one you reviewed.',
    d.pairs.adopt + d.pairs.suspended > 0
      ? `Adopt ${plural(d.pairs.adopt, 'pair')}${options.manualPairs.length ? ` (including ${options.manualPairs.length} confirmed by hand)` : ''}, ${options.archived === 'skip' ? `skip ${plural(d.pairs.suspended, 'archived pair')}` : `keep ${plural(d.pairs.suspended, 'archived pair')} suspended`}, and write ${plural(d.footers.cards + d.footers.issues, 'link footer')} (where the sides differ: ${ruleLabels[options.rule] ?? options.rule}).`
      : 'Nothing to adopt: the board and project have no linked records, so adoption is skipped.',
    `Start the flow and its daily backup, then wait for the first completed cycle: about ${plural(d.firstCycleWrites, 'write')} of a budget of ${d.budget}.`
  ], [s, d, options]);
  if (summary.isPending) return <Skeleton className="h-60" />;
  if (!s || !d) return <Notice tone="red" action={<Button size="sm" icon={ArrowLeft} onClick={onBack}>Back</Button>}>The dry-run result is not available: {message(summary.error) ?? 'run the dry run again'}</Notice>;
  if (ok) return (
    <div className="space-y-5">
      <GoLiveOutcome flow={flow} label={identity.label} planned={{ adopt: d.pairs.adopt, suspended: options.archived === 'skip' ? 0 : d.pairs.suspended }}
        outcome={parseAdoptionOutcome(job.data?.logs ?? [])} heading={success} />
      <JobPanel collapseWhenDone flow={flow} job={job.data} />
    </div>
  );
  const adoptablePairs = s.counts.mutualPairs + s.counts.repairablePairs + options.manualPairs.length;
  const needsConfirm = adoptablePairs > 0;
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="What happens when you go live" aside={<span className={hint}>plan <span className={mono} title={s.planSha256}>{s.planSha256.slice(0, 12)}</span> · planned {fmtDateTime(s.plannedAt)}</span>} />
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
          New board: no existing pairs to adopt. Sync will start for newly created cards and issues.
        </Notice>
      )}
      <div ref={panel} className="scroll-mb-6">{jobId && <JobPanel running={`Applying the reviewed plan and starting the flow. For ${plural(d.pairs.adopt + d.pairs.suspended, 'pair')} this takes ${durationHint(d.pairs.adopt + d.pairs.suspended)}; you can leave this page, the host carries on.`} flow={flow} job={job.data} error={job.isError ? message(job.error) : null} />}</div>
      {activate.error && <Notice tone="red">{message(activate.error)}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <Button icon={ArrowLeft} disabled={!!jobId && !job.data?.finishedAt} onClick={onBack}>{stale ? 'Back: re-run the dry run' : 'Back'}</Button>
        <Button className="ml-auto" variant="primary" icon={Rocket} disabled={(needsConfirm && !confirmed) || activate.isPending || (!!jobId && job.data?.status !== 'failed')}
          onClick={() => activate.mutate({ flow, planSha256: s.planSha256, ...(needsConfirm ? { priorSyncOffConfirmed: true } : {}), adoptionOptions: options }, { onSuccess: accepted => setJobId(accepted.jobId) })}>
          {activate.isPending ? 'Starting…' : job.data?.status === 'failed' ? 'Try again' : needsConfirm ? 'Adopt & Start Sync' : 'Activate & start'}
        </Button>
      </div>
    </div>
  );
}

/**
 * What the go-live really did: the adoption's own summary line from the job output and the flow's state now (pause,
 * pairs waiting for adoption). Says "is live" only for a flow that runs unpaused with nothing left to adopt.
 */
function GoLiveOutcome({ flow, label, planned, outcome, heading }: {
  flow: string; label: string; planned: { adopt: number; suspended: number }; outcome: AdoptionOutcome | null; heading: Ref<HTMLHeadingElement>;
}) {
  const detail = useFlow(flow).data;
  const pause = detail?.summary.pause ?? [];
  const holds = detail?.adoptionWaiting ?? 0;
  const missing = outcome ? Math.max(0, planned.adopt - outcome.adopted - outcome.alreadyAdopted) : 0;
  const waiting = Math.max(holds, outcome ? outcome.deferred + outcome.held : 0, missing);
  const paused = pause.length > 0;
  const readOnly = !!detail?.summary.dryRun;
  const stopped = !!detail && detail.summary.serviceState !== 'active' && detail.summary.serviceState !== 'unknown';
  const attention = paused || waiting > 0 || stopped;
  const total = planned.adopt + planned.suspended;
  // Pairs the write budget left for a second run (the engine counts them as waiting): said plainly, with the way on.
  const deferred = deferredNote(outcome);
  const result = outcome
    ? `${plural(outcome.adopted + outcome.alreadyAdopted, 'pair')} of ${fmtNumber(planned.adopt)} adopted${outcome.suspended ? `, ${plural(outcome.suspended, 'archived pair')} kept suspended` : ''}${outcome.deferred ? `, ${fmtNumber(outcome.deferred)} deferred` : ''}${outcome.held ? `, ${fmtNumber(outcome.held)} held` : ''}.`
    : total > 0 ? 'The adoption ran, but its summary is not in the host output: the pairs page of the flow shows what was adopted.' : 'There was nothing to adopt.';
  const title = !detail ? `${label}: go-live finished`
    : stopped ? `${label} is not running`
    : paused ? `${label} is paused`
    : waiting ? `${label} runs, adoption not complete`
    : readOnly ? `${label} is running (read-only)`
    : `${label} is live`;
  return (
    <Card className="flex flex-col items-center px-6 py-10 text-center">
      <span className={cx('grid size-12 place-items-center rounded-full', attention ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400' : 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400')}>
        {attention ? <AlertTriangle aria-hidden className="size-7" strokeWidth={1.75} /> : <CircleCheck aria-hidden className="size-7" strokeWidth={1.75} />}
      </span>
      <h2 ref={heading} tabIndex={-1} className="mt-4 text-display font-semibold tracking-[-0.02em] outline-none">
        {title}
      </h2>
      <p role="status" className="mt-2 max-w-xl text-sm leading-6 text-fg-secondary">
        {result} {stopped ? `The service is ${detail.summary.serviceState}.` : paused ? 'The first cycle completed, then writes stopped.' : 'The first cycle is complete.'}
        {detail && !attention && (readOnly ? ' Read-only mode is on: changes are read and planned, not written.' : ' From now on, changes on either side sync automatically.')}
      </p>
      {attention && (
        <div className="mt-5 w-full max-w-2xl text-left">
          <Notice tone="amber">
            {stopped && <p><strong>The flow is {detail.summary.serviceState}.</strong> Open the flow page to inspect its status and start it when ready.</p>}
            {paused && <p><strong>Writes are paused:</strong> {pause.map(p => p.reason ?? 'no reason recorded').join('; ')}. The flow keeps reading, but writes nothing until the pause is lifted.</p>}
            {deferred && <p><strong>{deferred}</strong> <InternalLink to={`/flows/${flow}`} className={textLink}>Open the flow page</InternalLink> and use Complete adoption.</p>}
            {waiting > 0 && !deferred && <p><strong>{plural(waiting, 'pair')} {waiting === 1 ? 'waits' : 'wait'} to be adopted.</strong> They stay suspended, untouched on both sides, until the adoption is completed.</p>}
            {(waiting > 0 || paused) && <p className="text-fg-secondary">{waiting > 0
              ? `Next: open the flow and use Complete adoption there. It stops the flow for a few minutes, adopts the waiting pairs${pause.some(p => isFlowBreaker(p.reason)) ? ', lifts the flow breaker\'s pause' : ''} and starts it again; nothing is deleted.`
              : 'Next: open the flow, check the cause of the pause in its Issues & Holds and Recent Writes, then resume writes there.'}</p>}
          </Notice>
        </div>)}
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        <ButtonLink to="/">All flows</ButtonLink>
        <Button variant="primary" iconEnd={ArrowRight} onClick={() => navigate(`/flows/${flow}`)}>Open flow</Button>
      </div>
    </Card>
  );
}
