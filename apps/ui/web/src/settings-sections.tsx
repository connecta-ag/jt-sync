// The five sections of the settings editor. Each edits the shared draft through update(); live discovery results
// come from the page so they survive tab switches. Built from the shared primitives in ui.tsx and Select.tsx.
import { AlertTriangle, Plus, RefreshCw, Trash2, UserPlus, WandSparkles } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import type {
  ConfigFieldError, CustomDirection, CustomFieldMapping, FieldDiscovery, FlowConfigResponse, StatusDiscovery, UserDiscovery
} from '../../server/api-types.ts';
import { fmtDateTime, fmtDuration } from './format.ts';
import { matchOwnerOptions, ownerPeople } from '../../server/mapping-rules.ts';
import { budget, intakeLimit, POLL_PRESETS, setOwnerOption, toggleStatus, type Draft } from './settings-model.ts';
import { Select } from './Select.tsx';
import { Badge, Button, Card, CardHeader, Chip, ControlLine, cx, Disclosure, Empty, hint, IconButton, Input, mono, Notice, Segmented, SettingsRow, Switch } from './ui.tsx';

export type Update = (change: (draft: Draft) => void) => void;
export interface Discovered<T> { data: T | undefined; pending: boolean; error: string | null; run: () => void; notes?: string[] }
interface Base { draft: Draft; update: Update; readOnly: boolean; errors: ConfigFieldError[] }

function Errors({ errors }: { errors: ConfigFieldError[] }) {
  if (!errors.length) return null;
  return <div className="space-y-2 px-5 pt-4">{errors.map((e, i) => <Notice key={i} tone="red">{e.message}</Notice>)}</div>;
}
function DiscoverButton({ found, label: text }: { found: Discovered<unknown>; label: string }) {
  return <Button size="sm" icon={RefreshCw} onClick={found.run} disabled={found.pending} iconClassName={found.pending ? 'animate-spin' : undefined}>{found.pending ? 'Reading…' : text}</Button>;
}
function DiscoveryState({ found, children }: { found: Discovered<{ readAt: string }>; children?: ReactNode }) {
  return (
    <>
      {found.error && <div className="px-5 pt-4"><Notice tone="red">{found.error}</Notice></div>}
      {found.data && <p className={cx(hint, 'px-5 pt-4')}>Read live from Jira and Trello {fmtDateTime(found.data.readAt)}.{children}</p>}
      {found.notes?.map((n, i) => <div key={i} className="px-5 pt-2"><Notice tone="blue">{n}</Notice></div>)}
    </>
  );
}

// ---- 1. General & sync behaviour ----------------------------------------------------------------
export function GeneralSection({ draft, update, readOnly, errors, info }: Base & { info: Pick<FlowConfigResponse, 'flow' | 'jira' | 'trello'> }) {
  const id = useId(), b = budget(draft), custom = !POLL_PRESETS.includes(draft.pollIntervalMs as typeof POLL_PRESETS[number]);
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="Identity" aside={<span className={hint}>Fixed for this flow; a new board or project is a new flow</span>} />
        <dl className="grid grid-cols-2 gap-5 px-5 py-4 sm:grid-cols-4">
          {[['Flow', info.flow], ['Jira project', `${info.jira.projectKey} (${info.jira.projectId})`], ['Trello board', `${info.trello.boardShortLink} (${info.trello.boardId})`],
            ['Issue type', `${info.jira.issueType.name} (${info.jira.issueType.id})`]].map(([k, v]) => (
            <div key={k} className="min-w-0"><dt className="text-xs font-medium text-fg-muted">{k}</dt><dd className={cx(mono, 'mt-1 truncate text-fg-secondary')} title={v}>{v}</dd></div>))}
        </dl>
      </Card>
      <Card>
        <CardHeader title="Sync behaviour" />
        <Errors errors={errors} />
        <div className="divide-y divide-line-subtle">
          <SettingsRow title="Read-only mode" help="The running flow reads and plans, but sends no writes (the engine's dryRun)" htmlFor={`${id}-dry`}>
            <div className="flex items-center gap-2.5"><Switch id={`${id}-dry`} checked={draft.dryRun} disabled={readOnly} onChange={v => update(d => { d.dryRun = v; })} /><span className="text-sm leading-5 text-fg-secondary">{draft.dryRun ? 'On' : 'Off'}</span></div>
            {draft.dryRun && <div className="mt-2.5"><Notice tone="amber">Read-only mode: the flow reads and plans writes only; it sends no writes to Jira or Trello until you turn this off.</Notice></div>}
          </SettingsRow>
          <SettingsRow title="Poll interval" help="Slower polling saves request budget on quiet boards" htmlFor={`${id}-poll`}>
            <ControlLine>
              <Segmented aria-label="Poll interval" value={draft.pollIntervalMs} disabled={readOnly} onChange={ms => update(d => { d.pollIntervalMs = ms; })}
                options={POLL_PRESETS.map(ms => ({ value: ms as number, label: fmtDuration(ms) }))} />
              <span className="inline-flex items-center gap-2">
                <span className={hint}>{custom ? 'Custom' : 'or'}</span>
                <Input id={`${id}-poll`} type="number" min={1000} step={1000} value={draft.pollIntervalMs} disabled={readOnly}
                  onChange={e => update(d => { d.pollIntervalMs = Number(e.target.value); })} className="w-32 tabular-nums" />
                <span className={hint}>ms</span>
              </span>
            </ControlLine>
          </SettingsRow>
          <SettingsRow title="Intake per cycle" help="New records whose counterpart is created per cycle" htmlFor={`${id}-intake`}>
            <ControlLine>
              <Input id={`${id}-intake`} type="number" min={1} max={40} value={draft.intakePerCycle} disabled={readOnly}
                onChange={e => update(d => { d.intakePerCycle = Number(e.target.value); })} className="w-24 tabular-nums" />
              <Badge tone={b.ok ? 'green' : 'red'} title="intakePerCycle × worst-case writes per new record; the engine refuses more than 40 of its 50 writes per cycle">
                {draft.intakePerCycle} × {b.worst} = {b.total} / {intakeLimit} writes
              </Badge>
            </ControlLine>
            <p className={cx(hint, 'mt-1.5')}>Worst case per new record: {b.worst} writes (people sync, custom fields and board label creation each add to it).</p>
          </SettingsRow>
          <SettingsRow title="Title separator" help="Between card prefix and title" htmlFor={`${id}-sep`}>
            <Input id={`${id}-sep`} mono value={draft.titleSeparator} disabled={readOnly} onChange={e => update(d => { d.titleSeparator = e.target.value; })} className="w-32" />
          </SettingsRow>
        </div>
      </Card>
      <Card>
        <CardHeader title="Adoption" description="Used once, when existing pairs are taken over (and on first alignment of new two-way custom fields)" />
        <div className="divide-y divide-line-subtle">
          <SettingsRow title="Where the two sides differ" help="At adoption: which existing value is kept" htmlFor={`${id}-rule`}>
            <Select id={`${id}-rule`} value={draft.adoption.rule ?? ''} disabled={readOnly} className="min-w-60"
              onChange={v => update(d => { d.adoption.rule = (v || null) as Draft['adoption']['rule']; })}
              options={[{ value: '', label: 'Default (Trello leads)' }, { value: 'trello-leads', label: 'Trello leads' }, { value: 'last-change-wins', label: 'Last change wins' }]} />
          </SettingsRow>
          <SettingsRow title="Archived cards" help="At adoption: a pair for an archived card" htmlFor={`${id}-arch`}>
            <Select id={`${id}-arch`} value={draft.adoption.archived ?? ''} disabled={readOnly} className="min-w-60"
              onChange={v => update(d => { d.adoption.archived = (v || null) as Draft['adoption']['archived']; })}
              options={[{ value: '', label: 'Default (suspended)' }, { value: 'suspended', label: 'Suspended pair' }, { value: 'skip', label: 'Skip' }]} />
          </SettingsRow>
        </div>
      </Card>
    </div>
  );
}

// ---- 2. Lists & statuses ------------------------------------------------------------------------
export function ListsSection({ draft, update, readOnly, errors, found }: Base & { found: Discovered<StatusDiscovery> }) {
  const id = useId();
  const open = draft.trello.lists.filter(l => !l.closed);
  const liveStatuses = found.data?.statuses.map(s => ({ id: s.id, name: s.name, category: s.category }));
  const mappedIds = new Set(draft.status.lists.flatMap(l => l.statusIds));
  const statuses = liveStatuses
    ? [...liveStatuses, ...Object.entries(draft.status.statusNames)
        .filter(([sid]) => !liveStatuses.some(s => s.id === sid) && (mappedIds.has(sid) || sid === draft.status.doneStatusId))
        .map(([sid, label]) => ({ id: sid, name: `${label} (removed)`, category: '' }))]
    : Object.entries(draft.status.statusNames).map(([sid, name]) => ({ id: sid, name, category: '' }));
  const name = (sid: string) => draft.status.statusNames[sid] ?? found.data?.statuses.find(s => s.id === sid)?.name ?? sid;
  const mapped = mappedIds;
  const toggle = (listId: string, sid: string) => update(d => {
    toggleStatus(d, listId, sid);
    if (!d.status.statusNames[sid]) d.status.statusNames[sid] = name(sid);
  });
  return (
    <Card>
      <CardHeader title="Lists ↔ statuses" aside={!readOnly && <DiscoverButton found={found} label="Refresh from Jira & Trello" />} />
      <DiscoveryState found={found} />
      <Errors errors={errors} />
      <div className="divide-y divide-line-subtle">
        <SettingsRow title="Default intake list" help="New Jira issues create their card here" htmlFor={`${id}-default`}>
          <Select id={`${id}-default`} value={draft.trello.defaultListId} disabled={readOnly} className="min-w-60" onChange={v => update(d => { d.trello.defaultListId = v; })}
            options={[...(!open.some(l => l.id === draft.trello.defaultListId) ? [{ value: draft.trello.defaultListId, label: '(closed or unknown list)' }] : []), ...open.map(l => ({ value: l.id, label: l.name }))]} />
        </SettingsRow>
        <SettingsRow title="Done status" help="Set on the issue when its card is archived; must be mapped to a list" htmlFor={`${id}-done`}>
          <Select id={`${id}-done`} value={draft.status.doneStatusId} disabled={readOnly} className="min-w-60" onChange={v => update(d => { d.status.doneStatusId = v; })}
            options={[...(!statuses.some(s => s.id === draft.status.doneStatusId) ? [{ value: draft.status.doneStatusId, label: name(draft.status.doneStatusId) || 'Choose the Done status' }] : []),
              ...statuses.map(s => ({ value: s.id, label: `${s.name}${mapped.has(s.id) ? '' : ' (not mapped)'}` }))]} />
        </SettingsRow>
      </div>
      <div className="overflow-x-auto border-t border-line-subtle">
        <table>
          <thead><tr><th>Trello list</th><th>Jira statuses shown in this list</th><th title="The Jira status an issue moves to when its card enters the list">Card moved here sets</th></tr></thead>
          <tbody>
            {open.map(list => {
              const row = draft.status.lists.find(l => l.listId === list.id);
              return (
                <tr key={list.id}>
                  <td className="font-medium whitespace-nowrap">{list.name}{list.id === draft.trello.defaultListId && <Badge tone="blue" className="ml-2">intake</Badge>}</td>
                  <td>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {row?.statusIds.map(sid => (
                        <Chip key={sid} onRemove={readOnly ? undefined : () => toggle(list.id, sid)} removeLabel={`Remove ${name(sid)} from ${list.name}`}>{name(sid)}</Chip>))}
                      {!row && <Badge tone="amber">Not synced</Badge>}
                      {!readOnly && (() => {
                        // Statuses no list shows yet come first: they are the likely pick.
                        const free = statuses.filter(s => !row?.statusIds.includes(s.id)).sort((a, b) => Number(mapped.has(a.id)) - Number(mapped.has(b.id)));
                        return free.length > 0 && (
                          <Select size="sm" aria-label={`Add a Jira status to ${list.name}`} value="" placeholder={row ? 'Add status' : 'Choose a status'} className="w-40" onChange={sid => toggle(list.id, sid)}
                            options={free.map(s => ({ value: s.id, label: mapped.has(s.id) ? s.name : `${s.name} (not mapped yet)` }))} />);
                      })()}
                    </div>
                  </td>
                  <td>
                    {row ? (
                      <Select size="sm" aria-label={`Transition target of ${list.name}`} value={row.defaultStatusId} disabled={readOnly || row.statusIds.length < 2}
                        onChange={v => update(d => { d.status.lists.find(l => l.listId === list.id)!.defaultStatusId = v; })}
                        options={row.statusIds.map(sid => ({ value: sid, label: name(sid) }))} />) : <span className={hint}>–</span>}
                  </td>
                </tr>);
            })}
          </tbody>
        </table>
        {!open.length && <Empty>No open lists known. Refresh from Jira & Trello.</Empty>}
      </div>
      <p className={cx(hint, 'border-t border-line-subtle px-5 py-3')}>
        Cards in a list without a status are not synced. With several statuses, moving a card into the list sets the one on the right. Lists last read {draft.trello.listsResolvedAt ? fmtDateTime(draft.trello.listsResolvedAt) : 'never'}.
      </p>
    </Card>
  );
}

// ---- 3. People ----------------------------------------------------------------------------------
export function PeopleSection({ draft, update, readOnly, errors, found, fresh, fields }: Base & { found: Discovered<UserDiscovery>; fresh: Set<string>; fields: Discovered<FieldDiscovery> }) {
  const [remembered, setRemembered] = useState<string[] | null>(null);
  const enabled = draft.users.some(u => u.confirmed);
  const members = found.data?.members ?? [], jiraUsers = found.data?.jiraUsers ?? [];
  const onBoard = (memberId: string) => !found.data || found.data.members.some(m => m.id === memberId);
  const setEnabled = (on: boolean) => {
    if (!on) { setRemembered(draft.users.filter(u => u.confirmed).map(u => u.trelloMemberId)); update(d => { d.users.forEach(u => { u.confirmed = false; }); }); }
    else if (remembered?.length) update(d => { d.users.forEach(u => { u.confirmed = remembered.includes(u.trelloMemberId); }); });
  };
  const used = new Set(draft.users.map(u => u.trelloMemberId));
  return (
    <div className="space-y-5">
    <Card>
      <CardHeader title="People" count={draft.users.length} description={draft.users.length ? `${draft.users.filter(u => u.confirmed).length} confirmed · ${draft.users.filter(u => !u.confirmed).length} not confirmed (not synced)` : undefined}
        aside={!readOnly && <DiscoverButton found={found} label="Discover / refresh users" />} />
      <DiscoveryState found={found}>
        {found.data && <> {fresh.size ? `${fresh.size} new name ${fresh.size === 1 ? 'match' : 'matches'} added (unconfirmed).` : 'No new name matches.'}</>}
      </DiscoveryState>
      {found.data?.tokenOwner && <div className="px-5 pt-2"><Notice tone="amber">The sync account ({found.data.tokenOwner}) is matched: confirming it assigns records to the sync account.</Notice></div>}
      {found.data && (found.data.noMatch.trello.length > 0) && <p className={cx(hint, 'px-5 pt-2')}>Board members without a unique Jira match: {found.data.noMatch.trello.join(', ')}</p>}
      <Errors errors={errors.filter(e => !e.path.startsWith('owner'))} />
      <div className="px-5 py-4">
        <Switch checked={enabled} disabled={readOnly || (!enabled && !remembered?.length)} onChange={setEnabled}>
          <span className="font-medium">People sync {enabled ? 'enabled' : 'disabled'}</span>
        </Switch>
        <p className={cx(hint, 'mt-1.5 pl-[46px]')}>{enabled ? 'Only confirmed rows sync members and assignees. Turning it off unconfirms every row.'
          : remembered?.length ? 'Turning it on restores the confirmations you just turned off.' : 'Confirm rows below to sync members and assignees.'}</p>
      </div>
      <div className="overflow-x-auto border-t border-line-subtle">
        <table>
          <thead><tr><th>Name</th><th>Trello member</th><th>Jira user</th><th>Confirmed</th><th><span className="sr-only">Remove</span></th></tr></thead>
          <tbody>
            {draft.users.map((u, i) => (
              <tr key={`${u.trelloMemberId}-${i}`}>
                <td>
                  <span className="flex items-center gap-2">
                    <Input size="sm" aria-label="Display name" value={u.displayName} disabled={readOnly} onChange={e => update(d => { d.users[i]!.displayName = e.target.value; })} className="w-44" />
                    {fresh.has(u.trelloMemberId) && <Badge tone="blue">new</Badge>}{!onBoard(u.trelloMemberId) && <Badge tone="amber">not on board</Badge>}
                  </span>
                </td>
                <td>
                  {members.length ? (
                    <Select size="sm" aria-label="Trello member" value={u.trelloMemberId} disabled={readOnly} onChange={v => update(d => { d.users[i]!.trelloMemberId = v; })}
                      options={[...(!members.some(m => m.id === u.trelloMemberId) ? [{ value: u.trelloMemberId, label: u.trelloMemberId || '(choose)' }] : []),
                        ...members.map(m => ({ value: m.id, label: m.name, disabled: m.id !== u.trelloMemberId && used.has(m.id) }))]} />) : <span className={cx(mono, 'text-fg-secondary')}>{u.trelloMemberId}</span>}
                </td>
                <td>
                  {jiraUsers.length ? (
                    <Select size="sm" aria-label="Jira user" value={u.jiraAccountId} disabled={readOnly} onChange={v => update(d => { d.users[i]!.jiraAccountId = v; })}
                      options={[...(!jiraUsers.some(j => j.id === u.jiraAccountId) ? [{ value: u.jiraAccountId, label: u.jiraAccountId || '(choose)' }] : []),
                        ...jiraUsers.map(j => ({ value: j.id, label: j.name }))]} />) : <span className={cx(mono, 'text-fg-secondary')} title={u.jiraAccountId}>{u.jiraAccountId.length > 24 ? `${u.jiraAccountId.slice(0, 24)}…` : u.jiraAccountId}</span>}
                </td>
                <td><Switch aria-label={`${u.displayName || 'Person'} confirmed`} checked={u.confirmed} disabled={readOnly} onChange={v => update(d => { d.users[i]!.confirmed = v; })} /></td>
                <td className="w-12 text-right">{!readOnly && <IconButton icon={Trash2} tone="danger" size="sm" label={`Remove ${u.displayName}`} onClick={() => update(d => { d.users.splice(i, 1); })} />}</td>
              </tr>))}
          </tbody>
        </table>
        {!draft.users.length && <Empty>No people mapped. Discover users to propose name matches.</Empty>}
      </div>
      {!readOnly && (
        <div className="flex flex-wrap items-center gap-3 border-t border-line-subtle px-5 py-3.5">
          <Button icon={UserPlus} disabled={!members.length || !jiraUsers.length}
            onClick={() => update(d => { const m = members.find(x => !used.has(x.id)); d.users.push({ trelloMemberId: m?.id ?? '', jiraAccountId: '', displayName: m?.name ?? '', confirmed: false }); })}>Add person</Button>
          {(!members.length || !jiraUsers.length) && <span className={hint}>Discover users first to pick members and Jira users.</span>}
        </div>)}
    </Card>
    <OwnerSection draft={draft} update={update} readOnly={readOnly} errors={errors.filter(e => e.path.startsWith('owner'))} found={fields} />
    </div>
  );
}

/**
 * The Task owner field: a board dropdown whose chosen person becomes the Jira assignee. One person per option;
 * options without a person are not written. Names come from field discovery; without it the mapping shows by id.
 */
function OwnerSection({ draft, update, readOnly, errors, found }: Base & { found: Discovered<FieldDiscovery> }) {
  const id = useId();
  const [suggested, setSuggested] = useState<string | null>(null);
  const owner = draft.owner, f = found.data;
  const people = ownerPeople(draft.users);
  const dropdowns = f?.trello.filter(t => t.type === 'list') ?? [];
  const field = owner ? f?.trello.find(t => t.id === owner.trelloFieldId) : undefined;
  const synced = new Set(draft.customFields.map(m => m.trelloFieldId));
  const name = (memberId: string) => draft.users.find(u => u.trelloMemberId === memberId)?.displayName ?? memberId;
  const personOf = (optionId: string) => owner?.options.find(o => o.optionId === optionId)?.trelloMemberId ?? '';
  const usedBy = new Map(owner?.options.map(o => [o.trelloMemberId, o.optionId]) ?? []);
  // Mapped options the board no longer offers: shown so they can be cleared.
  const gone = field ? owner!.options.filter(o => !field.options.some(x => x.id === o.optionId)) : [];
  const open = field ? field.options.filter(o => !personOf(o.id)) : [];
  const noPeople = !people.length;
  const choose = (value: string) => { setSuggested(null); update(d => { if (!value) delete d.owner; else if (d.owner?.trelloFieldId !== value) d.owner = { trelloFieldId: value, options: [] }; }); };
  const suggest = () => {
    if (!field || !owner) return;
    const free = people.filter(p => !usedBy.has(p.trelloMemberId));
    const matches = matchOwnerOptions(open, free);
    setSuggested(matches.length ? `${matches.length} of ${open.length} open ${open.length === 1 ? 'option' : 'options'} matched by name. Check them before you apply.`
      : 'No open option matches a confirmed person by name.');
    if (matches.length) update(d => { for (const m of matches) setOwnerOption(d, m.optionId, m.trelloMemberId); });
  };
  const fieldOptions = [{ value: '', label: 'None' },
    ...(owner && !field ? [{ value: owner.trelloFieldId, label: f ? 'Field not on the board any more' : 'Chosen field (read the board fields to see its name)' }] : []),
    ...dropdowns.map(t => ({ value: t.id, label: synced.has(t.id) ? `${t.name} (synced as a custom field)` : t.name, disabled: synced.has(t.id) }))];
  return (
    <Card>
      <CardHeader title="Task owner field" description="The person chosen in this card field becomes the Jira assignee. Reassigning in Jira updates the field. Card members stay as they are."
        aside={!readOnly && !f && <DiscoverButton found={found} label="Read board fields" />} />
      {found.error && <div className="px-5 pt-4"><Notice tone="red">{found.error}</Notice></div>}
      <Errors errors={errors} />
      {noPeople && <div className="px-5 pt-4"><Notice tone="amber">This field needs confirmed people: turn on people sync and confirm the people above first.</Notice></div>}
      <div className="divide-y divide-line-subtle">
        <SettingsRow title="Board field" help="A dropdown field of the Trello board" htmlFor={`${id}-field`}>
          <Select id={`${id}-field`} value={owner?.trelloFieldId ?? ''} disabled={readOnly || (!owner && (noPeople || !f))} className="min-w-60" onChange={choose} options={fieldOptions} />
          {!f && !owner && <p className={cx(hint, 'mt-1.5')}>Read the board fields to choose one.</p>}
          {f && !dropdowns.length && <p className={cx(hint, 'mt-1.5')}>This board has no dropdown field.</p>}
        </SettingsRow>
      </div>
      {owner && field && (
        <div className="overflow-x-auto border-t border-line-subtle">
          <table>
            <thead><tr><th>Option in Trello</th><th>Person (Jira assignee)</th></tr></thead>
            <tbody>
              {field.options.map(o => {
                const current = personOf(o.id);
                return (
                  <tr key={o.id}>
                    <td className="font-medium">{o.name}</td>
                    <td>
                      <Select size="sm" aria-label={`Person for ${o.name}`} value={current} disabled={readOnly || noPeople} className="w-56"
                        onChange={v => { setSuggested(null); update(d => { setOwnerOption(d, o.id, v); }); }}
                        options={[{ value: '', label: 'Not mapped' }, ...people.map(p => ({ value: p.trelloMemberId, label: p.displayName,
                          disabled: usedBy.has(p.trelloMemberId) && usedBy.get(p.trelloMemberId) !== o.id }))]} />
                    </td>
                  </tr>);
              })}
              {gone.map(o => (
                <tr key={o.optionId}>
                  <td><span className="text-fg-muted">Option no longer on the board</span></td>
                  <td><span className="inline-flex items-center gap-2">{name(o.trelloMemberId)}
                    {!readOnly && <IconButton icon={Trash2} tone="danger" size="sm" label={`Remove the mapping of ${name(o.trelloMemberId)}`} onClick={() => update(d => { setOwnerOption(d, o.optionId, ''); })} />}</span></td>
                </tr>))}
            </tbody>
          </table>
          {!field.options.length && <Empty>This field has no options yet.</Empty>}
        </div>)}
      {owner && !field && owner.options.length > 0 && (
        <p className={cx(hint, 'border-t border-line-subtle px-5 py-3')}>{owner.options.length} {owner.options.length === 1 ? 'option' : 'options'} mapped: {owner.options.map(o => name(o.trelloMemberId)).join(', ')}.{f ? '' : ' Read the board fields to change them.'}</p>)}
      {owner && (
        <div className="flex flex-wrap items-center gap-3 border-t border-line-subtle px-5 py-3.5">
          {!readOnly && field && open.length > 0 && !noPeople && <Button icon={WandSparkles} onClick={suggest}>Suggest from names</Button>}
          <span className={hint} aria-live="polite">{suggested
            ?? (!owner.options.length ? 'No option has a person yet: the field is not saved until at least one has.'
              : `${owner.options.length} ${owner.options.length === 1 ? 'option has' : 'options have'} a person. Options left “Not mapped” do not change the assignee.`)}</span>
        </div>)}
    </Card>
  );
}

// ---- 4. Labels & due dates ----------------------------------------------------------------------
const zones = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return ['UTC', 'Europe/Berlin']; } })();
export function LabelsSection({ draft, update, readOnly, errors }: Base) {
  const id = useId();
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="Labels" aside={<span className={hint}>Same names match automatically · {draft.labels.map.length} {draft.labels.map.length === 1 ? 'override' : 'overrides'}</span>} />
        <Errors errors={errors.filter(e => e.path.startsWith('labels'))} />
        <div className="px-5 py-4">
          <Switch checked={draft.labels.createMissingBoardLabels} disabled={readOnly} onChange={v => update(d => { d.labels.createMissingBoardLabels = v; })}>
            <span className="font-medium">Create missing board labels</span>
          </Switch>
          <p className={cx(hint, 'mt-1.5 pl-[46px]')}>Off: a Jira label without a board label stays unmapped. On: the board label is created (one more write per new record).</p>
        </div>
        <div className="border-t border-line-subtle">
          <p className={cx(hint, 'px-5 py-3')}>An override pairs a Trello label with a differently named Jira label (no spaces in Jira labels).</p>
          {draft.labels.map.length > 0 && <table>
            <thead><tr><th>Trello label</th><th>Jira label</th><th><span className="sr-only">Remove</span></th></tr></thead>
            <tbody>
              {draft.labels.map.map((m, i) => (
                <tr key={i}>
                  <td><Input size="sm" aria-label="Trello label" value={m.trello} disabled={readOnly} onChange={e => update(d => { d.labels.map[i]!.trello = e.target.value; })} className="w-full" /></td>
                  <td><Input size="sm" mono aria-label="Jira label" value={m.jira} disabled={readOnly} onChange={e => update(d => { d.labels.map[i]!.jira = e.target.value.trim(); })} className="w-full" /></td>
                  <td className="w-12 text-right">{!readOnly && <IconButton icon={Trash2} tone="danger" size="sm" label="Remove label pair" onClick={() => update(d => { d.labels.map.splice(i, 1); })} />}</td>
                </tr>))}
            </tbody>
          </table>}
          {!readOnly && <div className="border-t border-line-subtle px-5 py-3.5"><Button icon={Plus} onClick={() => update(d => { d.labels.map.push({ trello: '', jira: '' }); })}>Add label pair</Button></div>}
        </div>
      </Card>
      <Card>
        <CardHeader title="Due dates" />
        <Errors errors={errors.filter(e => e.path.startsWith('due'))} />
        <div className="divide-y divide-line-subtle">
          <SettingsRow title="Time zone" help="A Jira due date becomes this wall time on the card" htmlFor={`${id}-tz`}>
            <Input id={`${id}-tz`} list={`${id}-zones`} value={draft.due.timeZone} disabled={readOnly} onChange={e => update(d => { d.due.timeZone = e.target.value; })} className="w-64" />
            <datalist id={`${id}-zones`}>{zones.map(z => <option key={z} value={z} />)}</datalist>
          </SettingsRow>
          <SettingsRow title="Time" help="24 h, default 17:00" htmlFor={`${id}-time`}>
            <Input id={`${id}-time`} type="time" value={draft.due.time} disabled={readOnly} onChange={e => update(d => { d.due.time = e.target.value; })} className="w-32 tabular-nums" />
          </SettingsRow>
        </div>
      </Card>
    </div>
  );
}

// ---- 5. Custom & footer fields ------------------------------------------------------------------
const directions: { value: CustomDirection; label: string }[] = [{ value: 'both', label: 'Both ways' }, { value: 'trelloToJira', label: 'Trello → Jira' }, { value: 'jiraToTrello', label: 'Jira → Trello' }];
/** The schema fields the engine compares (Jira also sends customId and others). */
const schemaOf = ({ type, custom, system, items }: CustomFieldMapping['jiraSchema']): CustomFieldMapping['jiraSchema'] =>
  ({ type, ...(custom !== undefined ? { custom } : {}), ...(system !== undefined ? { system } : {}), ...(items !== undefined ? { items } : {}) });

const EMPTY = '__empty__';
function ValueMapEditor({ mapping, kind, options, readOnly, onChange }: { mapping: CustomFieldMapping; kind: string | null; options: { id: string; name: string }[]; readOnly: boolean; onChange: (value: CustomFieldMapping['valueMap']) => void }) {
  const v = mapping.valueMap ?? { true: '', false: '' };
  if (kind === 'boolean') {
    return <p className={hint}>Checked ↔ <span className={mono}>true</span>, unchecked ↔ <span className={mono}>false</span>
      {(v.true !== true || v.false !== false) && !readOnly && <> · <button type="button" className="font-medium text-link underline underline-offset-2" onClick={() => onChange({ true: true, false: false })}>set</button></>}</p>;
  }
  const pick = (which: 'true' | 'false', value: string) => onChange({ ...v, [which]: which === 'false' && value === EMPTY ? null : value } as CustomFieldMapping['valueMap']);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
      {(['true', 'false'] as const).map(which => {
        const cur = v[which] === null ? EMPTY : String(v[which] ?? '');
        const known = !cur || cur === EMPTY || options.some(o => o.id === cur);
        const text = which === 'true' ? 'Checked' : 'Unchecked';
        return (
          <span key={which} className="inline-flex items-center gap-1.5 text-fg-secondary">{text} →
            <Select size="sm" aria-label={`${text} value`} value={cur} disabled={readOnly} onChange={value => pick(which, value)}
              options={[{ value: '', label: '(choose)' }, ...(which === 'false' && kind === 'checkbox' ? [{ value: EMPTY, label: 'empty' }] : []),
                ...(!known ? [{ value: cur, label: cur }] : []), ...options.map(o => ({ value: o.id, label: o.name }))]} />
          </span>);
      })}
    </div>
  );
}

export function FieldsSection({ draft, update, readOnly, errors, found }: Base & { found: Discovered<FieldDiscovery> }) {
  const f = found.data;
  const trelloName = (fid: string) => f?.trello.find(t => t.id === fid)?.name ?? fid;
  const jiraField = (fid: string) => f?.jira.find(j => j.id === fid);
  const inCustom = new Set(draft.customFields.map(m => m.trelloFieldId)), inFooter = new Set(draft.footerFields.map(x => x.trelloFieldId));
  const free = f?.trello.filter(t => !inCustom.has(t.id) && !inFooter.has(t.id) && t.id !== draft.owner?.trelloFieldId) ?? [];
  /** A fresh mapping: the first compatible Jira field unless one is given; a Jira boolean gets its only possible value map. */
  const mappingFor = (trelloId: string, jiraId: string | undefined, keep?: CustomFieldMapping): CustomFieldMapping => {
    const t = f!.trello.find(x => x.id === trelloId), j = jiraField(jiraId ?? f!.compatible[trelloId]?.[0] ?? '');
    const trelloType = t?.type ?? keep?.trelloType ?? 'text';
    return { trelloFieldId: t?.id ?? keep?.trelloFieldId ?? trelloId, trelloType, jiraFieldId: j?.id ?? '', jiraSchema: j ? schemaOf(j.schema) : { type: '' }, direction: keep?.direction ?? 'both',
      ...(keep?.jiraClearable === false ? { jiraClearable: false } : {}), ...(trelloType === 'checkbox' && j?.kind === 'boolean' ? { valueMap: { true: true, false: false } } : {}) };
  };
  const setField = (i: number, trelloId: string) => update(d => { d.customFields[i] = mappingFor(trelloId, undefined, d.customFields[i]); });
  const setJira = (i: number, jiraId: string) => update(d => { d.customFields[i] = mappingFor(d.customFields[i]!.trelloFieldId, jiraId, d.customFields[i]); });
  const inJira = new Set(draft.customFields.map(m => m.jiraFieldId));
  const addProposals = () => update(d => {
    for (const p of f!.proposals) {
      if (d.customFields.some(m => m.trelloFieldId === p.trello.id || m.jiraFieldId === p.jira.id) || d.footerFields.some(x => x.trelloFieldId === p.trello.id) || d.owner?.trelloFieldId === p.trello.id) continue;
      d.customFields.push(mappingFor(p.trello.id, p.jira.id));
    }
  });
  const proposable = f?.proposals.filter(p => !inCustom.has(p.trello.id) && !inFooter.has(p.trello.id) && !inJira.has(p.jira.id) && p.trello.id !== draft.owner?.trelloFieldId).length ?? 0;
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="Synced custom fields" count={draft.customFields.length} aside={!readOnly && <DiscoverButton found={found} label="Discover fields" />} />
        <DiscoveryState found={found}>{f && <> {f.proposals.length} name matches of compatible fields; {f.unmapped.length} Trello fields without one.</>}</DiscoveryState>
        <Errors errors={errors.filter(e => e.path.startsWith('customFields'))} />
        <div className="overflow-x-auto border-t border-line-subtle">
          <table>
            <thead><tr><th>Trello field</th><th>Jira field</th><th>Direction</th><th>Jira clearable</th><th>Values</th><th><span className="sr-only">Remove</span></th></tr></thead>
            <tbody>
              {draft.customFields.map((m, i) => {
                const j = jiraField(m.jiraFieldId), t = f?.trello.find(x => x.id === m.trelloFieldId);
                const compatible = f?.compatible[m.trelloFieldId] ?? [];
                return (
                  <tr key={`${m.trelloFieldId}-${i}`}>
                    <td>
                      {f ? (
                        <Select size="sm" aria-label="Trello field" value={m.trelloFieldId} disabled={readOnly} onChange={v => setField(i, v)}
                          options={[...(!t ? [{ value: m.trelloFieldId, label: m.trelloFieldId || '(choose)' }] : []),
                            ...f.trello.filter(x => x.id === m.trelloFieldId || (!inCustom.has(x.id) && !inFooter.has(x.id))).map(x => ({ value: x.id, label: `${x.name} (${x.type})` }))]} />) : <span className={mono}>{m.trelloFieldId}</span>}
                      <span className={cx(hint, 'mt-0.5 block')}>{m.trelloType}</span>
                    </td>
                    <td>
                      {f ? (
                        <Select size="sm" aria-label="Jira field" value={m.jiraFieldId} disabled={readOnly} onChange={v => setJira(i, v)}
                          options={[...(!compatible.includes(m.jiraFieldId) ? [{ value: m.jiraFieldId, label: m.jiraFieldId ? `${m.jiraFieldId} (incompatible)` : '(no compatible field)' }] : []),
                            ...compatible.map(id => ({ value: id, label: `${jiraField(id)?.name ?? id} (${id})` }))]} />) : <span className={mono}>{m.jiraFieldId}</span>}
                      <span className={cx(hint, 'mt-0.5 block')}>{j?.kind ?? m.jiraSchema.type}</span>
                    </td>
                    <td>
                      <Select size="sm" aria-label="Direction" value={m.direction} disabled={readOnly} onChange={v => update(d => { d.customFields[i]!.direction = v; })} options={directions} />
                    </td>
                    <td><Switch aria-label="Jira clearable" checked={m.jiraClearable !== false} disabled={readOnly} onChange={v => update(d => { if (v) delete d.customFields[i]!.jiraClearable; else d.customFields[i]!.jiraClearable = false; })} /></td>
                    <td className="min-w-56">
                      {m.trelloType === 'list' && (t && j ? (
                        <Disclosure summary={<span className="text-xs">{m.optionMap ? `${Object.keys(m.optionMap).length} of ${t.options.length} options mapped` : 'Same option names (default)'}</span>}>
                          <div className="space-y-1.5">
                            {t.options.map(o => {
                              const cur = m.optionMap?.[o.id] ?? '';
                              const known = !cur || j.options.some(x => x.id === cur);
                              return (
                                <span key={o.id} className="flex items-center gap-2 text-xs"><span className="w-28 truncate text-fg-secondary">{o.name}</span>→
                                  <Select size="sm" aria-label={`Jira option for ${o.name}`} value={cur} disabled={readOnly} onChange={value => update(d => {
                                    const map = { ...(d.customFields[i]!.optionMap ?? {}) };
                                    if (value) map[o.id] = value; else delete map[o.id];
                                    if (Object.keys(map).length) d.customFields[i]!.optionMap = map; else delete d.customFields[i]!.optionMap;
                                  })} options={[{ value: '', label: m.optionMap ? '(no counterpart)' : '(same name)' }, ...(!known ? [{ value: cur, label: cur }] : []),
                                    ...j.options.map(x => ({ value: x.id, label: x.name }))]} />
                                </span>);
                            })}
                            <p className={hint}>With any explicit entry, unlisted options have no counterpart.</p>
                          </div>
                        </Disclosure>) : <span className={hint}>{m.optionMap ? `${Object.keys(m.optionMap).length} options mapped` : 'same option names'}{!f && ' · discover fields to edit'}</span>)}
                      {m.trelloType === 'checkbox' && (j ? <ValueMapEditor mapping={m} kind={j.kind} options={j.options} readOnly={readOnly} onChange={value => update(d => { d.customFields[i]!.valueMap = value; })} />
                        : <span className={hint}>{m.valueMap ? `checked → ${String(m.valueMap.true)}, unchecked → ${String(m.valueMap.false)}` : 'value map missing'}</span>)}
                    </td>
                    <td className="w-12 text-right">{!readOnly && <IconButton icon={Trash2} tone="danger" size="sm" label="Remove mapping" onClick={() => update(d => { d.customFields.splice(i, 1); })} />}</td>
                  </tr>);
              })}
            </tbody>
          </table>
          {!draft.customFields.length && <Empty>No custom fields synced.</Empty>}
        </div>
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-3 border-t border-line-subtle px-5 py-3.5">
            <Button icon={Plus} disabled={!free.length} onClick={() => update(d => { d.customFields.push(mappingFor(free[0]!.id, undefined)); })}
              title={f ? undefined : 'Discover fields first'}>Add mapping</Button>
            {proposable > 0 && <Button icon={WandSparkles} onClick={addProposals}>Add {proposable} proposed {proposable === 1 ? 'mapping' : 'mappings'}</Button>}
            {!f && <span className={hint}>Discover fields to add or change mappings.</span>}
          </div>)}
        <p className={cx(hint, 'flex items-center gap-1.5 border-t border-line-subtle px-5 py-3')}><AlertTriangle aria-hidden className="size-3.5 text-amber-500" />Each synced field adds one write per new record to the budget.</p>
      </Card>
      <Card>
        <CardHeader title="Footer fields" count={draft.footerFields.length} aside={<span className={hint}>Shown read-only in the Jira description footer</span>} />
        <Errors errors={errors.filter(e => e.path.startsWith('footerFields'))} />
        <div className="overflow-x-auto border-t border-line-subtle"><table>
          <thead><tr><th>Trello field</th><th>Label (optional)</th><th><span className="sr-only">Remove</span></th></tr></thead>
          <tbody>
            {draft.footerFields.map((x, i) => (
              <tr key={`${x.trelloFieldId}-${i}`}>
                <td>{f ? (
                  <Select size="sm" aria-label="Footer Trello field" value={x.trelloFieldId} disabled={readOnly} onChange={v => update(d => { d.footerFields[i]!.trelloFieldId = v; })}
                    options={[...(!f.trello.some(t => t.id === x.trelloFieldId) ? [{ value: x.trelloFieldId, label: x.trelloFieldId || '(choose)' }] : []),
                      ...f.trello.filter(t => t.id === x.trelloFieldId || (!inCustom.has(t.id) && !inFooter.has(t.id))).map(t => ({ value: t.id, label: t.name }))]} />) : <span className={mono}>{trelloName(x.trelloFieldId)}</span>}</td>
                <td><Input size="sm" aria-label="Footer label" value={x.label ?? ''} placeholder={f ? trelloName(x.trelloFieldId) : 'field name'} disabled={readOnly} className="w-full"
                  onChange={e => update(d => { if (e.target.value) d.footerFields[i]!.label = e.target.value; else delete d.footerFields[i]!.label; })} /></td>
                <td className="w-12 text-right">{!readOnly && <IconButton icon={Trash2} tone="danger" size="sm" label="Remove footer field" onClick={() => update(d => { d.footerFields.splice(i, 1); })} />}</td>
              </tr>))}
          </tbody>
        </table></div>
        {!draft.footerFields.length && <Empty>No footer fields.</Empty>}
        {!readOnly && <div className="flex flex-wrap items-center gap-3 border-t border-line-subtle px-5 py-3.5">
          <Button icon={Plus} disabled={!free.length} onClick={() => update(d => { d.footerFields.push({ trelloFieldId: free[0]!.id }); })} title={f ? undefined : 'Discover fields first'}>Add footer field</Button>
          <span className={hint}>A field is either synced or a footer line, never both.</span>
        </div>}
      </Card>
    </div>
  );
}
