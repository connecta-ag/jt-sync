import { CheckCircle2, Search, SlidersHorizontal } from 'lucide-react';
import { useDeferredValue, useState, type ReactNode } from 'react';
import type { FlowDetail, PairState } from '../../server/api-types.ts';
import { usePairs, useWrites } from './api.ts';
import { ReactivateButton } from './controls.tsx';
import { fmtDateTime, fmtDuration, relative } from './format.ts';
import { Select } from './Select.tsx';
import { Badge, ButtonLink, Card, CardHeader, cx, Empty, ExternalLink, Input, mono, Notice, pairTone, Segmented, Skeleton, StatusText, type Tone } from './ui.tsx';

const Table = ({ head, children }: { head: string[]; children: ReactNode }) => (
  <div className="overflow-x-auto"><table><thead><tr>{head.map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>{children}</tbody></table></div>
);
const PairLinks = ({ issueKey, jiraUrl, trelloUrl, pairId }: { issueKey: string | null; jiraUrl: string | null; trelloUrl: string | null; pairId?: number | null }) => (
  <span className="flex flex-wrap items-center gap-x-2">
    {issueKey ? <ExternalLink href={jiraUrl}>{issueKey}</ExternalLink> : pairId != null ? <span className={mono}>pair {pairId}</span> : <span className="text-fg-muted">–</span>}
    {trelloUrl && <ExternalLink quiet href={trelloUrl} className="text-xs">card</ExternalLink>}
  </span>
);

// ---- Issues & Holds -----------------------------------------------------------------------------
/** suspendedAction: shown in the header of Suspended pairs (Complete adoption for reopened archived cards). */
export function IssuesTab({ detail: d, now, actionsBusy, onReactivate, suspendedAction }: { detail: FlowDetail; now: number; actionsBusy: boolean; onReactivate: (pairId: number) => void; suspendedAction?: ReactNode }) {
  const action = (row: { pairId: number | null; reactivable: boolean; reactivateNote: string | null }) =>
    <td className="text-right whitespace-nowrap">{row.pairId !== null && <ReactivateButton reactivable={row.reactivable} note={row.reactivateNote} disabled={actionsBusy} onClick={() => onReactivate(row.pairId!)} />}</td>;
  const sections: { key: string; title: string; count: number; body: ReactNode; description?: string; aside?: ReactNode }[] = [
    { key: 'held', title: 'Held fields', count: d.heldFields.length, body: (
      <Table head={['Pair', 'Field', 'Reason', '']}>{d.heldFields.map(h => (
        <tr key={`${h.pairId}:${h.field}`}><td><PairLinks {...h} /></td><td className={mono}>{h.field}</td><td>{h.reason}</td>{action(h)}</tr>))}</Table>) },
    { key: 'records', title: 'Record holds', count: d.recordHolds.length, body: (
      <Table head={['Record', 'Field', 'Reason', '']}>{d.recordHolds.map(h => (
        <tr key={`${h.provider}:${h.recordId}:${h.field}`}>
          <td>{h.issueKey ? <PairLinks {...h} /> : h.trelloUrl ? <ExternalLink href={h.trelloUrl}>Trello {h.recordId.slice(0, 8)}…</ExternalLink> : <span className={mono}>{h.provider} {h.recordId}</span>}</td>
          <td className={mono}>{h.field}</td><td>{h.reason}</td>{action(h)}</tr>))}</Table>) },
    { key: 'suspended', title: 'Suspended pairs', count: d.suspendedPairs.length, description: 'Kept but not synced, usually because the card is archived. Nothing to do unless a pair should sync again.', aside: suspendedAction, body: (
      <Table head={['Pair', 'Reason', 'Since', '']}>{d.suspendedPairs.map(p => (
        <tr key={p.pairId}><td><PairLinks {...p} /></td><td>{p.reason}</td><td className="whitespace-nowrap" title={fmtDateTime(p.time)}>{relative(p.time, now)}</td>{action(p)}</tr>))}</Table>) },
    { key: 'intake-held', title: 'Intake held', count: d.intake.held.length, body: (
      <Table head={['Record', 'Title', 'Reason']}>{d.intake.held.map(r => (
        <tr key={`${r.provider}:${r.id}`}><td>{r.trelloUrl ? <ExternalLink href={r.trelloUrl}>Trello card</ExternalLink> : <span className={mono}>Jira {r.id}</span>}</td><td>{r.title}</td><td>{r.reason}</td></tr>))}</Table>) },
    { key: 'people', title: 'Unmapped people', count: d.unmappedPeople.length, body: (
      <Table head={['Provider', 'Name', 'Key']}>{d.unmappedPeople.map(u => <tr key={`${u.provider}:${u.key}`}><td>{u.provider}</td><td>{u.name}</td><td className={mono}>{u.key}</td></tr>)}</Table>) },
    { key: 'labels', title: 'Unmapped labels', count: d.unmappedLabels.length, body: (
      <Table head={['Provider', 'Label', 'Key']}>{d.unmappedLabels.map(u => <tr key={`${u.provider}:${u.key}`}><td>{u.provider}</td><td>{u.name}</td><td className={mono}>{u.key}</td></tr>)}</Table>) },
    { key: 'waiting', title: 'Intake waiting', count: d.intake.waiting.length, body: (
      <Table head={['Record', 'Title']}>{d.intake.waiting.map(r => (
        <tr key={`${r.provider}:${r.id}`}><td>{r.trelloUrl ? <ExternalLink href={r.trelloUrl}>Trello card</ExternalLink> : <span className={mono}>Jira {r.id}</span>}</td><td>{r.title}</td></tr>))}</Table>) },
    { key: 'intents', title: 'Open create intents', count: d.openIntents.length, body: (
      <Table head={['Origin', 'Destination', 'Status', 'Created']}>{d.openIntents.map(i => (
        <tr key={i.id}><td className={mono}>{i.originProvider} {i.originId}</td><td>{i.destination}</td><td><Badge tone={i.status === 'pending' ? 'slate' : 'amber'}>{i.status}</Badge></td>
          <td className="whitespace-nowrap" title={fmtDateTime(i.createdAt)}>{relative(i.createdAt, now)}</td></tr>))}</Table>) }
  ];
  const shown = sections.filter(section => section.count > 0);
  return (
    <div className="space-y-5">
      {d.writeLimit.cappedCyclesInARow > 0 && <Notice tone="amber">The write limit of {d.writeLimit.perCycle} per cycle was reached in {d.writeLimit.cappedCyclesInARow} consecutive cycles (the flow pauses itself at 5).</Notice>}
      {shown.length === 0 ? <Card><Empty><CheckCircle2 aria-hidden className="mx-auto mb-2 size-6 text-emerald-500" strokeWidth={1.75} />No holds, suspended pairs, unmapped items or open intents.</Empty></Card>
        : shown.map(section => <Card key={section.key}><CardHeader title={section.title} count={section.count} description={section.description} aside={section.aside} />{section.body}</Card>)}
    </div>
  );
}

// ---- Recent Writes ------------------------------------------------------------------------------
const outcomeTone: Record<string, Tone> = { applied: 'green', rejected: 'red', unknown: 'amber', 'dry-run': 'blue', deferred: 'slate' };

export function WritesTab({ flow, now }: { flow: string; now: number }) {
  const [field, setField] = useState(''), [outcome, setOutcome] = useState(''), [searchText, setSearch] = useState(''), [limit, setLimit] = useState(100);
  const search = useDeferredValue(searchText.trim());
  const { data, isPending, isError, error, isPlaceholderData } = useWrites(flow, { field, outcome, search, limit });
  return (
    <Card>
      <CardHeader title="Recent writes" count={data?.writes.length} aside={
        <div className="flex flex-wrap items-center gap-2">
          <Input icon={Search} size="sm" type="search" aria-label="Search issue key, field or cycle" value={searchText} onChange={e => setSearch(e.target.value)} placeholder="Issue key, field, cycle" className="w-56" />
          <Select size="sm" aria-label="Field" value={field} onChange={setField} options={[{ value: '', label: 'All fields' }, ...(data?.fields ?? []).map(f => ({ value: f, label: f }))]} />
          <Select size="sm" aria-label="Outcome" value={outcome} onChange={setOutcome} options={[{ value: '', label: 'All outcomes' }, ...(data?.outcomes ?? []).map(o => ({ value: o, label: o }))]} />
          <Select size="sm" aria-label="Limit" value={limit} onChange={setLimit} options={[100, 250, 500].map(n => ({ value: n, label: `Last ${n}` }))} />
        </div>} />
      {isError && <div className="px-5 py-4"><Notice tone="red">{error.message}</Notice></div>}
      {isPending ? <div className="space-y-2 px-5 py-4">{[0, 1, 2].map(i => <Skeleton key={i} className="h-7 rounded-md" />)}</div>
        : !data?.writes.length ? <Empty>{field || outcome || search ? 'No writes match.' : 'No writes yet. Changes on either side appear here as soon as the flow syncs them.'}</Empty> : (
          <div className={cx(isPlaceholderData && 'opacity-60')}>
            <Table head={['Time', 'Issue / pair', 'Provider', 'Field', 'Outcome', 'HTTP']}>
              {data.writes.map(w => (
                <tr key={w.id}>
                  <td className="whitespace-nowrap text-fg-secondary tabular-nums" title={`${fmtDateTime(w.time)} · cycle ${w.cycle}`}>{relative(w.time, now)}</td>
                  <td><PairLinks issueKey={w.issueKey} jiraUrl={w.jiraUrl} trelloUrl={w.trelloUrl} pairId={w.pairId} /></td>
                  <td className="text-fg-secondary capitalize">{w.provider ?? '–'}</td>
                  <td className={mono}>{w.field}</td>
                  <td><StatusText tone={outcomeTone[w.outcome] ?? 'slate'}>{w.outcome}</StatusText></td>
                  <td className={cx(mono, w.httpStatus !== null && w.httpStatus >= 400 && 'text-red-600 dark:text-red-400')}>{w.httpStatus ?? '–'}</td>
                </tr>))}
            </Table>
          </div>)}
    </Card>
  );
}

// ---- Pairs --------------------------------------------------------------------------------------
const pairStates = ['all', 'active', 'held', 'suspended'] as const;

export function PairsTab({ flow }: { flow: string }) {
  const [state, setState] = useState<typeof pairStates[number]>('all'), [searchText, setSearch] = useState('');
  const search = useDeferredValue(searchText.trim());
  const { data, isPending, isError, error, isPlaceholderData } = usePairs(flow, { state, search });
  const total = data ? data.counts.active + data.counts.held + data.counts.suspended : 0;
  return (
    <Card>
      <CardHeader title="Pairs" count={data?.total} aside={
        <div className="flex flex-wrap items-center gap-2">
          <Segmented size="sm" aria-label="Pair state" value={state} onChange={setState}
            options={pairStates.map(st => ({ value: st, label: <><span className="capitalize">{st}</span>{data && <span className="text-fg-muted tabular-nums">{st === 'all' ? total : data.counts[st as PairState]}</span>}</> }))} />
          <Input icon={Search} size="sm" type="search" aria-label="Search issue key, title or id" value={searchText} onChange={e => setSearch(e.target.value)} placeholder="Key, title, id" className="w-56" />
        </div>} />
      {isError && <div className="px-5 py-4"><Notice tone="red">{error.message}</Notice></div>}
      {isPending ? <div className="space-y-2 px-5 py-4">{[0, 1, 2].map(i => <Skeleton key={i} className="h-7 rounded-md" />)}</div>
        : !data?.pairs.length ? <Empty>No pairs match.</Empty> : (
          <div className={cx(isPlaceholderData && 'opacity-60')}>
            <Table head={['Pair', 'Jira', 'Trello', 'Title', 'State', 'Established', 'Created']}>
              {data.pairs.map(p => (
                <tr key={p.id}>
                  <td className={mono}>{p.id}</td>
                  <td>{p.issueKey ? <ExternalLink href={p.jiraUrl}>{p.issueKey}</ExternalLink> : <span className={mono}>{p.issueId}</span>}</td>
                  <td><ExternalLink href={p.trelloUrl}>card</ExternalLink></td>
                  <td className="max-w-md truncate" title={p.title ?? undefined}>{p.title ?? <span className="text-fg-muted">–</span>}</td>
                  <td>
                    <StatusText tone={pairTone[p.state]} className="capitalize" title={p.suspendedReason ?? (p.heldFields.length ? `Held: ${p.heldFields.join(', ')}` : undefined)}>{p.state}</StatusText>
                    {p.state !== 'active' && <div className="mt-0.5 max-w-xs text-xs text-fg-muted">{p.suspendedReason ?? p.heldFields.join(', ')}</div>}
                  </td>
                  <td className="text-xs text-fg-secondary">{p.established}</td>
                  <td className="whitespace-nowrap text-xs text-fg-secondary tabular-nums" title={fmtDateTime(p.createdAt)}>{new Date(p.createdAt).toISOString().slice(0, 10)}</td>
                </tr>))}
            </Table>
            {data.total > data.pairs.length && <p className="border-t border-line-subtle px-5 py-2.5 text-xs text-fg-muted">Showing {data.pairs.length} of {data.total}; refine the search.</p>}
          </div>)}
    </Card>
  );
}

// ---- Configuration ------------------------------------------------------------------------------
const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="grid grid-cols-[minmax(9rem,14rem)_1fr] gap-4 border-b border-line-subtle px-5 py-2.5 text-sm last:border-b-0">
    <dt className="text-fg-muted">{label}</dt><dd className="min-w-0 break-words">{children}</dd>
  </div>
);
const yes = (value: boolean) => value ? 'Yes' : 'No';

export function ConfigTab({ detail }: { detail: FlowDetail }) {
  const c = detail.config;
  if (!c) return <Card><Empty>The configuration could not be read{detail.summary.error ? `: ${detail.summary.error}` : '.'}</Empty></Card>;
  const listName = (id: string) => c.trello.lists.find(l => l.id === id)?.name ?? id;
  return (
    <div className="space-y-5">
      <Notice tone="slate"
        action={<ButtonLink size="sm" to={`/flows/${c.flow}/settings`} icon={SlidersHorizontal}>Edit configuration</ButtonLink>}>Summary of the installed configuration; change it on the Settings page.</Notice>
      <div className="grid gap-5 lg:grid-cols-2">
        <Card><CardHeader title="General" /><dl>
          <Row label="Dry run">{yes(c.dryRun)}</Row>
          <Row label="Poll interval">{fmtDuration(c.pollIntervalMs)}</Row>
          <Row label="Intake per cycle">{c.intakePerCycle}</Row>
          <Row label="Title separator"><code className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-xs">{c.titleSeparator}</code></Row>
          <Row label="Conflict rule">{c.conflictRule ?? 'default'}</Row>
          {c.adoption && <Row label="Adoption">archived: {c.adoption.archived ?? 'default'} · {c.adoption.manualPairs} manual pairs</Row>}
          {(c.pairTitleFilter || c.pairTitleExclude) && <Row label="Title filters">{[c.pairTitleFilter && 'include filter', c.pairTitleExclude && 'exclude filter'].filter(Boolean).join(', ')}</Row>}
        </dl></Card>
        <Card><CardHeader title="Jira ↔ Trello" /><dl>
          <Row label="Jira project"><ExternalLink href={`${c.jira.site}/browse/${c.jira.projectKey}`}>{c.jira.projectKey}</ExternalLink> <span className={cx(mono, 'text-fg-muted')}>({c.jira.projectId})</span></Row>
          <Row label="Issue type">{c.jira.issueType.name} <span className={cx(mono, 'text-fg-muted')}>({c.jira.issueType.id})</span></Row>
          <Row label="Trello board"><ExternalLink href={`https://trello.com/b/${c.trello.boardShortLink}`}>{c.trello.boardShortLink}</ExternalLink> <span className={cx(mono, 'text-fg-muted')}>({c.trello.boardId})</span></Row>
          <Row label="Default list">{listName(c.trello.defaultListId)}</Row>
          <Row label="Lists resolved">{c.trello.listsResolvedAt ? fmtDateTime(c.trello.listsResolvedAt) : 'never'}</Row>
          <Row label="Due date">{c.due.time} {c.due.timeZone}</Row>
        </dl></Card>
      </div>
      <Card>
        <CardHeader title="Lists ↔ statuses" count={c.status.lists.length} aside={<span className="text-xs text-fg-muted">Done status: {c.status.statusNames[c.status.doneStatusId] ?? c.status.doneStatusId}</span>} />
        <Table head={['Trello list', 'Jira statuses (default first)']}>
          {c.status.lists.map(l => (
            <tr key={l.listId}><td className="font-medium">{l.name}</td><td><span className="flex flex-wrap gap-1">
              {[l.defaultStatusId, ...l.statusIds.filter(id => id !== l.defaultStatusId)].map(id => (
                <Badge key={id} tone={id === l.defaultStatusId ? 'blue' : 'slate'} title={id === l.defaultStatusId ? 'Transition target' : undefined}>{c.status.statusNames[id] ?? id}</Badge>))}
            </span></td></tr>))}
        </Table>
        {c.trello.lists.some(l => !l.closed && !c.status.lists.some(m => m.listId === l.id)) && (
          <p className="border-t border-line-subtle px-5 py-2.5 text-xs text-fg-muted">
            Unmapped open lists: {c.trello.lists.filter(l => !l.closed && !c.status.lists.some(m => m.listId === l.id)).map(l => l.name).join(', ')}
          </p>)}
      </Card>
      <div className="grid gap-5 lg:grid-cols-2">
        <Card><CardHeader title="People" aside={<StatusText tone={c.people.enabled ? 'green' : 'slate'}>{c.people.enabled ? 'Sync on' : 'Sync off'}</StatusText>} />
          <dl><Row label="Confirmed">{c.people.confirmed}</Row><Row label="Unconfirmed">{c.people.unconfirmed}</Row></dl>
          {c.people.entries.length > 0 && <p className="flex flex-wrap gap-1.5 border-t border-line-subtle px-5 py-3">
            {c.people.entries.map((p, i) => <Badge key={i} tone={p.confirmed ? 'green' : 'slate'}>{p.displayName}</Badge>)}</p>}
        </Card>
        <Card><CardHeader title="Task owner field" aside={<StatusText tone={c.owner ? 'green' : 'slate'}>{c.owner ? 'Leads the Jira assignee' : 'Not used'}</StatusText>} />
          {c.owner ? <dl>
            <Row label="Board field"><span className={mono}>{c.owner.trelloFieldId}</span></Row>
            <Row label="Mapped options">{c.owner.options} {c.owner.options === 1 ? 'option' : 'options'}{c.owner.people.length ? `: ${c.owner.people.join(', ')}` : ''}</Row>
          </dl> : <Empty>No card field leads the Jira assignee.</Empty>}
        </Card>
        <Card><CardHeader title="Labels" count={c.labels.map.length} />
          <dl><Row label="Create board labels">{yes(c.labels.createMissingBoardLabels)}</Row></dl>
          {c.labels.map.length > 0 && <Table head={['Trello', 'Jira']}>{c.labels.map.map(m => <tr key={m.trello}><td>{m.trello}</td><td className={mono}>{m.jira}</td></tr>)}</Table>}
        </Card>
      </div>
      <div className="grid gap-5 lg:grid-cols-2">
        <Card><CardHeader title="Custom fields" count={c.customFields.length} />
          {c.customFields.length ? <Table head={['Trello field', 'Jira field', 'Type', 'Direction']}>{c.customFields.map(f => (
            <tr key={f.trelloFieldId}><td className={mono}>{f.trelloFieldId}</td><td className={mono}>{f.jiraFieldId}</td>
              <td>{f.trelloType}{f.optionCount ? ` (${f.optionCount} options)` : ''}{f.checkboxMap ? ' (value map)' : ''}</td><td>{f.direction}{f.jiraClearable ? '' : ', not clearable'}</td></tr>))}</Table>
            : <Empty>None mapped.</Empty>}
        </Card>
        <Card><CardHeader title="Footer fields" count={c.footerFields.length} />
          {c.footerFields.length ? <Table head={['Trello field', 'Label']}>{c.footerFields.map(f => <tr key={f.trelloFieldId}><td className={mono}>{f.trelloFieldId}</td><td>{f.label ?? <span className="text-fg-muted">field name</span>}</td></tr>)}</Table>
            : <Empty>None.</Empty>}
        </Card>
      </div>
    </div>
  );
}
