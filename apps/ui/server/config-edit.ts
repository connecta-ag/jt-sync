// VS3 configuration editor: the editable part of an added flow's config.json, merged onto the installed file's
// identity, allowlist and paths, validated by the engine's own validateConfig() and summarised as a diff without host
// paths. Nothing here writes a file: apply is a root helper job (host-ui-action.sh update-config).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compatibleCustomField, ConfigError, intakeDefault, intakeLimit, intakeWorstCase, jiraFieldType, validateConfig, type ApprovedFlow, type SyncConfig } from '../../sync/config.ts';
import { redactText } from '../../sync/redact.ts';
import type { ConfigFieldError, ConfigValidation, EditableFlowConfig, FlowConfigResponse, ServiceState } from './api-types.ts';
import { Conflict } from './control.ts';
import { BadRequest, findFlow, resolveInstance, unitState, type Discovered, type FlowSource } from './flows.ts';

export const DEFAULT_DUE = { timeZone: 'UTC', time: '17:00' } as const;

type Raw = SyncConfig & Record<string, unknown>;
export interface Installed { found: Discovered; raw: Raw; version: string }

/** The installed file as written (paths not expanded), with its version; undefined for an unknown flow. */
export function readInstalled(source: FlowSource, flow: string): Installed | undefined {
  const found = findFlow(source, flow);
  if (!found) return undefined;
  if (!found.config) throw new Conflict('flow_config_error', found.error ?? 'The flow configuration cannot be read');
  let text: string, raw: Raw;
  try {
    text = readFileSync(join(source.etcDir, 'flows', flow, 'config.json'), 'utf8');
    raw = JSON.parse(text) as Raw;
  } catch { throw new Conflict('flow_config_error', 'The flow configuration cannot be read'); }
  return { found, raw, version: createHash('sha256').update(text).digest('hex').slice(0, 16) };
}

export function editableOf(c: SyncConfig, defaultTimeZone: string = DEFAULT_DUE.timeZone): EditableFlowConfig {
  return {
    pollIntervalMs: c.pollIntervalMs, dryRun: c.dryRun, titleSeparator: c.titleSeparator, intakePerCycle: c.intakePerCycle ?? intakeDefault,
    trello: { lists: c.trello.lists.map(({ id, name, closed }) => ({ id, name, closed })), listsResolvedAt: c.trello.listsResolvedAt, defaultListId: c.trello.defaultListId },
    status: structuredClone(c.status),
    users: (c.users ?? []).map(({ trelloMemberId, jiraAccountId, displayName, confirmed }) => ({ trelloMemberId, jiraAccountId, displayName, confirmed })),
    labels: { map: (c.labels?.map ?? []).map(({ trello, jira }) => ({ trello, jira })), createMissingBoardLabels: c.labels?.createMissingBoardLabels ?? false },
    due: { timeZone: c.due?.timeZone ?? defaultTimeZone, time: c.due?.time ?? DEFAULT_DUE.time },
    customFields: structuredClone(c.customFields ?? []),
    footerFields: structuredClone(c.footerFields ?? []),
    ...(c.owner ? { owner: ownerOf(c.owner) } : {}),
    adoption: { rule: c.adoption?.rule ?? null, archived: c.adoption?.archived ?? null }
  };
}

export async function configResponse(source: FlowSource, installed: Installed): Promise<FlowConfigResponse> {
  const { found, raw, version } = installed, c = found.config!;
  const serviceState = (await unitState(source, found.unit)).state;
  const label = found.label ?? c.jira.projectKey;
  return {
    flow: c.flow, label, editable: true, version,
    jira: { site: c.jira.site, projectKey: c.jira.projectKey, projectId: c.jira.projectId, issueType: { ...c.jira.issueType } },
    trello: { boardShortLink: c.trello.boardShortLink, boardId: c.trello.boardId, lists: c.trello.lists.map(({ id, name, closed }) => ({ id, name, closed })), listsResolvedAt: c.trello.listsResolvedAt },
    intakeLimit, intakeWorstCase: intakeWorstCase(c), serviceState, config: editableOf(raw, resolveInstance(source).defaultTimeZone)
  };
}

// ---- Merge ---------------------------------------------------------------------------------------
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/**
 * The Task owner field as the file holds it: known keys only; none (undefined) for null, absent, or a field without
 * a mapped option (the editor's state before the first person is chosen). Anything malformed is left to validation.
 */
export function ownerOf(v: unknown): SyncConfig['owner'] {
  if (v === undefined || v === null) return undefined;
  if (object(v) && Array.isArray(v.options) && !v.options.length) return undefined;
  const picked = pickObj(v, ['trelloFieldId', 'options']);
  return (object(picked) ? { ...picked, options: pick(picked.options, ['optionId', 'trelloMemberId']) } : picked) as SyncConfig['owner'];
}
/** Key-order independent JSON, for "unchanged" checks. */
export const canonical = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : object(v) ? `{${Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v) ?? 'null';
export const pickObj = (v: unknown, keys: string[]) => object(v) ? Object.fromEntries(keys.filter(k => v[k] !== undefined).map(k => [k, v[k]])) : v;
/** Known keys of each list entry only; anything else a client sends (display helpers) never reaches the file. */
export const pick = (v: unknown, keys: string[]) => Array.isArray(v) ? v.map(item => pickObj(item, keys)) : v;

const editableKeys = ['pollIntervalMs', 'dryRun', 'titleSeparator', 'intakePerCycle', 'trello', 'status', 'users', 'labels', 'due', 'customFields', 'footerFields', 'adoption'] as const;
/** Editable but optional: absent means none. */
const optionalKeys = ['owner'] as const;
const trelloKeys = ['lists', 'listsResolvedAt', 'defaultListId'] as const;
const adoptionKeys = ['rule', 'archived'] as const;

/**
 * The installed file with the submitted editable part. Any other key (flow, jira, allowlist, stateFile, soak, title
 * filters, trello.boardId, trello.credentialsFile, adoption.manualPairs, ...) is refused. A value equal to the
 * installed one (defaults filled in) keeps the installed form, so an untouched section never shows up as a change.
 */
export function mergeConfig(installed: Raw, input: unknown, defaultTimeZone: string = DEFAULT_DUE.timeZone): Raw {
  if (!object(input)) throw new BadRequest('config must be a JSON object');
  const refused = [
    ...Object.keys(input).filter(k => !(editableKeys as readonly string[]).includes(k) && !(optionalKeys as readonly string[]).includes(k)),
    ...(object(input.trello) ? Object.keys(input.trello).filter(k => !(trelloKeys as readonly string[]).includes(k)).map(k => `trello.${k}`) : []),
    ...(object(input.adoption) ? Object.keys(input.adoption).filter(k => !(adoptionKeys as readonly string[]).includes(k)).map(k => `adoption.${k}`) : [])
  ];
  if (refused.length) throw new BadRequest(`Not editable in the UI: ${refused.join(', ')}. Identity, allowlist, file paths, soak, title filters and manual pairs always come from the installed configuration.`);
  const missing = editableKeys.filter(k => input[k] === undefined);
  if (missing.length) throw new BadRequest(`config is incomplete: ${missing.join(', ')} missing`);
  if (!object(input.trello) || !object(input.adoption)) throw new BadRequest('config.trello and config.adoption must be objects');
  const before = editableOf(installed, defaultTimeZone), merged = structuredClone(installed) as Raw;
  const set = (target: Record<string, unknown>, key: string, value: unknown, current: unknown) => { if (canonical(value) !== canonical(current)) target[key] = value; };
  for (const key of ['pollIntervalMs', 'dryRun', 'titleSeparator', 'intakePerCycle', 'status', 'labels', 'due'] as const) {
    let value = input[key];
    if (key === 'status' && object(value)) value = { ...pickObj(value, ['resolvedAt', 'doneStatusId', 'statusNames', 'lists']) as Record<string, unknown>, lists: pick(value.lists, ['listId', 'name', 'statusIds', 'defaultStatusId']) };
    if (key === 'labels' && object(value)) value = { ...pickObj(value, ['map', 'createMissingBoardLabels']) as Record<string, unknown>, map: pick(value.map, ['trello', 'jira']) };
    if (key === 'due' && object(value)) value = pickObj(value, ['timeZone', 'time']);
    set(merged, key, value, before[key]);
  }
  set(merged, 'users', pick(input.users, ['trelloMemberId', 'jiraAccountId', 'displayName', 'confirmed']), before.users);
  const customFields = Array.isArray(input.customFields)
    ? input.customFields.map(item => {
        const picked = pickObj(item, ['trelloFieldId', 'jiraFieldId', 'trelloType', 'jiraSchema', 'direction', 'jiraClearable', 'optionMap', 'valueMap']);
        if (object(picked) && object(picked.jiraSchema)) picked.jiraSchema = pickObj(picked.jiraSchema, ['type', 'custom', 'system', 'items']);
        return picked;
      })
    : input.customFields;
  set(merged, 'customFields', customFields, before.customFields);
  set(merged, 'footerFields', pick(input.footerFields, ['trelloFieldId', 'label']), before.footerFields);
  const owner = ownerOf(input.owner);
  if (canonical(owner) !== canonical(before.owner)) { if (owner === undefined) delete merged.owner; else merged.owner = owner; }
  const trello = merged.trello as unknown as Record<string, unknown>;
  set(trello, 'lists', pick(input.trello.lists, ['id', 'name', 'closed']), before.trello.lists);
  set(trello, 'listsResolvedAt', input.trello.listsResolvedAt, before.trello.listsResolvedAt);
  set(trello, 'defaultListId', input.trello.defaultListId, before.trello.defaultListId);
  if (canonical(input.adoption) !== canonical(before.adoption)) {
    const next: Record<string, unknown> = { ...(installed.adoption ?? {}) };
    for (const key of adoptionKeys) { if (input.adoption[key] === null) delete next[key]; else next[key] = input.adoption[key]; }
    if (Object.keys(next).length) merged.adoption = next as SyncConfig['adoption']; else delete merged.adoption;
  }
  return merged;
}

// ---- Validation ----------------------------------------------------------------------------------
const hex24 = /^[a-f0-9]{24}$/;
/** Field-level hints for the editor. validateConfig alone decides validity; these only say where to look. */
export function diagnose(c: Raw): ConfigFieldError[] {
  const errors: ConfigFieldError[] = [], add = (path: string, message: string) => errors.push({ path, message });
  try {
    if (!Number.isSafeInteger(c.pollIntervalMs) || c.pollIntervalMs < 1000) add('pollIntervalMs', 'Poll interval must be a whole number of milliseconds, at least 1000');
    if (typeof c.dryRun !== 'boolean') add('dryRun', 'Dry run must be on or off');
    if (typeof c.titleSeparator !== 'string' || !c.titleSeparator.trim() || /[\r\n]/.test(c.titleSeparator)) add('titleSeparator', 'Title separator must be visible text on one line');
    if (!(c.intakePerCycle === undefined || Number.isSafeInteger(c.intakePerCycle) && c.intakePerCycle >= 1)) add('intakePerCycle', 'Intake per cycle must be a whole number, at least 1');
    const lists = Array.isArray(c.trello?.lists) ? c.trello.lists : [];
    if (!Array.isArray(c.trello?.lists) || !lists.every(l => object(l) && hex24.test(String(l.id)) && typeof l.name === 'string' && typeof l.closed === 'boolean')) add('trello.lists', 'Trello lists are malformed; refresh them from Trello');
    const open = new Set(lists.filter(l => object(l) && !l.closed).map(l => l.id));
    if (!open.has(c.trello?.defaultListId)) add('trello.defaultListId', 'Default intake list must be an open Trello list');
    const s = c.status;
    if (!object(s) || !Array.isArray(s.lists)) add('status', 'Status mapping is malformed');
    else {
      const seen = new Set<string>();
      s.lists.forEach((l, i) => {
        const name = object(l) && typeof l.name === 'string' ? `“${l.name}”` : `row ${i + 1}`;
        if (!object(l)) return add(`status.lists.${i}`, 'Malformed list mapping');
        if (!open.has(l.listId)) add(`status.lists.${i}`, `List ${name} is not an open Trello list`);
        if (seen.has(l.listId)) add(`status.lists.${i}`, `List ${name} is mapped twice`);
        seen.add(l.listId);
        if (!Array.isArray(l.statusIds) || !l.statusIds.length || !l.statusIds.every(id => typeof id === 'string' && /^\d+$/.test(id))) add(`status.lists.${i}.statusIds`, `List ${name} needs at least one Jira status`);
        else if (!l.statusIds.includes(l.defaultStatusId)) add(`status.lists.${i}.defaultStatusId`, `List ${name}: the default status must be one of its mapped statuses`);
      });
      if (!s.lists.some(l => object(l) && Array.isArray(l.statusIds) && l.statusIds.includes(s.doneStatusId))) add('status.doneStatusId', 'Done status must be mapped to a list');
      if (typeof s.resolvedAt !== 'string' || !object(s.statusNames)) add('status', 'Status names are missing; refresh statuses from Jira');
    }
    const users = Array.isArray(c.users) ? c.users : [];
    users.forEach((u, i) => {
      if (!object(u) || !hex24.test(String(u.trelloMemberId)) || !/^[A-Za-z0-9:_-]+$/.test(String(u.jiraAccountId)) || typeof u.displayName !== 'string' || typeof u.confirmed !== 'boolean') add(`users.${i}`, `Person row ${i + 1} needs a Trello member and a Jira user`);
    });
    const confirmed = users.filter(u => object(u) && u.confirmed);
    const dup = (values: unknown[]) => values.filter((v, i) => values.indexOf(v) !== i);
    for (const m of new Set(dup(confirmed.map(u => u.trelloMemberId)))) add('users', `Trello member ${users.find(u => u.trelloMemberId === m)?.displayName ?? m} is confirmed twice`);
    for (const a of new Set(dup(confirmed.map(u => u.jiraAccountId)))) add('users', `A Jira user is confirmed for two Trello members (${confirmed.filter(u => u.jiraAccountId === a).map(u => u.displayName).join(', ')})`);
    const map = c.labels?.map ?? [];
    map.forEach((m, i) => { if (!object(m) || typeof m.trello !== 'string' || !m.trello || typeof m.jira !== 'string' || !m.jira || /\s/.test(m.jira)) add(`labels.map.${i}`, `Label row ${i + 1}: both names are required; Jira labels have no spaces`); });
    for (const t of new Set(dup(map.map(m => m?.trello)))) add('labels.map', `Trello label “${t}” is mapped twice`);
    for (const j of new Set(dup(map.map(m => m?.jira)))) add('labels.map', `Jira label “${j}” is mapped twice`);
    try { new Intl.DateTimeFormat('en', { timeZone: c.due?.timeZone ?? DEFAULT_DUE.timeZone }); } catch { add('due.timeZone', 'Unknown time zone (use an IANA name such as UTC or Europe/Berlin)'); }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c.due?.time ?? DEFAULT_DUE.time)) add('due.time', 'Due time must be HH:MM (24 h)');
    const fields = Array.isArray(c.customFields) ? c.customFields : [];
    fields.forEach((m, i) => {
      const at = `customFields.${i}`;
      if (!object(m) || !hex24.test(String(m.trelloFieldId)) || !/^(?:[a-z][a-zA-Z0-9]*|customfield_\d+)$/.test(String(m.jiraFieldId))) return add(at, `Custom field row ${i + 1} needs a Trello field and a Jira field`);
      if (!['both', 'trelloToJira', 'jiraToTrello'].includes(m.direction)) add(at, `Custom field row ${i + 1}: choose a direction`);
      if (!m.jiraSchema || !compatibleCustomField(m.trelloType, m.jiraSchema)) add(at, `Custom field row ${i + 1}: the Jira field type does not fit the Trello ${m.trelloType} field (rich text is unsupported)`);
      if (m.optionMap !== undefined) {
        const values = object(m.optionMap) ? Object.values(m.optionMap) : [];
        if (m.trelloType !== 'list' || !object(m.optionMap) || !Object.entries(m.optionMap).every(([id, v]) => hex24.test(id) && typeof v === 'string' && !!v) || new Set(values).size !== values.length)
          add(`${at}.optionMap`, `Custom field row ${i + 1}: every mapped option needs its own Jira option`);
      }
      if (m.trelloType === 'checkbox') {
        const v = m.valueMap, jira = m.jiraSchema ? jiraFieldType(m.jiraSchema) : undefined;
        const nonempty = (x: unknown) => typeof x === 'string' && !!x;
        const ok = !!v && v.true !== v.false && (jira === 'boolean'
          ? typeof v.true === 'boolean' && typeof v.false === 'boolean'
          : nonempty(v.true) && (nonempty(v.false) || (jira === 'checkbox' && v.false === null)));
        if (!ok) add(`${at}.valueMap`, `Custom field row ${i + 1}: a checkbox needs valid, different Jira values for checked and unchecked`);
      }
    });
    if (c.adoption?.rule !== undefined && !['trello-leads', 'last-change-wins'].includes(c.adoption.rule)) add('adoption.rule', 'Adoption rule must be trello-leads or last-change-wins');
    if (c.adoption?.archived !== undefined && !['suspended', 'skip'].includes(c.adoption.archived)) add('adoption.archived', 'Archived handling must be suspended or skip');
    for (const t of new Set(dup(fields.map(m => m?.trelloFieldId)))) add('customFields', `Trello field ${t} is mapped twice`);
    for (const j of new Set(dup(fields.map(m => m?.jiraFieldId)))) add('customFields', `Jira field ${j} is mapped twice`);
    const footer = Array.isArray(c.footerFields) ? c.footerFields : [];
    footer.forEach((f, i) => {
      if (!object(f) || !hex24.test(String(f.trelloFieldId))) return add(`footerFields.${i}`, `Footer row ${i + 1} needs a Trello field`);
      if (f.label !== undefined && (typeof f.label !== 'string' || !f.label.trim() || /[\r\n]/.test(f.label))) add(`footerFields.${i}`, `Footer row ${i + 1}: the label must be one line of text`);
      if (fields.some(m => m?.trelloFieldId === f.trelloFieldId)) add(`footerFields.${i}`, `Footer row ${i + 1}: this Trello field is already a synced custom field`);
    });
    for (const t of new Set(dup(footer.map(f => f?.trelloFieldId)))) add('footerFields', `Trello field ${t} is a footer field twice`);
    const owner = c.owner as unknown;
    if (owner !== undefined) {
      const name = (id: unknown) => users.find(u => object(u) && u.trelloMemberId === id)?.displayName ?? String(id);
      if (!object(owner) || !hex24.test(String(owner.trelloFieldId)) || !Array.isArray(owner.options) || !owner.options.length) add('owner', 'Task owner field: choose a board field and a person for at least one of its options');
      else {
        if (fields.some(m => m?.trelloFieldId === owner.trelloFieldId)) add('owner', 'Task owner field: this board field is also a synced custom field; remove it there or choose another field');
        const confirmedIds = new Set(confirmed.map(u => u.trelloMemberId));
        (owner.options as unknown[]).forEach((o, i) => {
          if (!object(o) || !hex24.test(String(o.optionId)) || !hex24.test(String(o.trelloMemberId))) add(`owner.options.${i}`, `Task owner field: option ${i + 1} needs a person`);
          else if (!confirmedIds.has(o.trelloMemberId as string)) add(`owner.options.${i}`, `Task owner field: ${name(o.trelloMemberId)} is not a confirmed person; confirm them in the people table or choose someone else`);
        });
        const options = (owner.options as unknown[]).filter(object);
        if (new Set(options.map(o => o.optionId)).size !== options.length) add('owner', 'Task owner field: an option is mapped twice');
        for (const m of new Set(dup(options.map(o => o.trelloMemberId)))) add('owner', `Task owner field: ${name(m)} is chosen for two options`);
      }
    }
    if (!errors.length) {
      const worst = intakeWorstCase(c), intake = c.intakePerCycle ?? intakeDefault;
      if (intake * worst > intakeLimit) add('intakePerCycle', `Write budget: ${intake} new records × ${worst} worst-case writes = ${intake * worst}, more than ${intakeLimit} per cycle`);
    }
  } catch { add('', 'The configuration is malformed'); }
  return errors;
}

/** validateConfig() decides; its message is added when the hints found nothing more specific. */
export function validate(c: Raw, approved: readonly ApprovedFlow[]): { valid: boolean; errors: ConfigFieldError[] } {
  try { validateConfig(structuredClone(c), approved); return { valid: true, errors: [] }; }
  catch (error) {
    const hints = diagnose(c);
    const message = error instanceof ConfigError || error instanceof Error && /^intakePerCycle /.test(error.message) ? redactText(error.message) : 'The configuration is malformed';
    return { valid: false, errors: hints.length ? hints : [{ path: '', message }] };
  }
}

// ---- Diff ----------------------------------------------------------------------------------------
/** Host paths removed: state, soak state and credential files never leave the server. */
export function withoutPaths(c: Raw): Record<string, unknown> {
  const copy = structuredClone(c) as Record<string, any>;
  delete copy.stateFile;
  if (copy.jira) delete copy.jira.credentialsFile;
  if (copy.trello) delete copy.trello.credentialsFile;
  if (copy.soak) delete copy.soak.stateFile;
  return copy;
}
const seconds = (ms: unknown) => typeof ms === 'number' ? (ms % 60_000 === 0 ? `${ms / 60_000} min` : ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`) : String(ms);
const onOff = (v: unknown) => v ? 'on' : 'off';

export function summarize(before: Raw, after: Raw): string[] {
  const out: string[] = [], a = editableOf(before), b = editableOf(after);
  const same = (x: unknown, y: unknown) => canonical(x) === canonical(y);
  const listName = (id: string) => b.trello.lists.find(l => l.id === id)?.name ?? a.trello.lists.find(l => l.id === id)?.name ?? id;
  const statusName = (id: string) => b.status.statusNames[id] ?? a.status.statusNames[id] ?? id;
  if (a.pollIntervalMs !== b.pollIntervalMs) out.push(`Poll interval: ${seconds(a.pollIntervalMs)} → ${seconds(b.pollIntervalMs)}`);
  if (a.dryRun !== b.dryRun) out.push(`Dry run: ${onOff(a.dryRun)} → ${onOff(b.dryRun)}${b.dryRun ? ' (reads and plans only, sends no writes)' : ' (writes resume)'}`);
  if (a.titleSeparator !== b.titleSeparator) out.push(`Title separator: “${a.titleSeparator}” → “${b.titleSeparator}”`);
  if (a.intakePerCycle !== b.intakePerCycle) out.push(`Intake per cycle: ${a.intakePerCycle} → ${b.intakePerCycle}`);
  if (a.adoption.rule !== b.adoption.rule) out.push(`Conflict rule: ${a.adoption.rule ?? 'default (trello-leads)'} → ${b.adoption.rule ?? 'default (trello-leads)'}`);
  if (a.adoption.archived !== b.adoption.archived) out.push(`Archived cards at adoption: ${a.adoption.archived ?? 'default (suspended)'} → ${b.adoption.archived ?? 'default (suspended)'}`);
  if (!same(a.trello.lists, b.trello.lists)) {
    const added = b.trello.lists.filter(l => !a.trello.lists.some(o => o.id === l.id)), removed = a.trello.lists.filter(l => !b.trello.lists.some(o => o.id === l.id));
    const renamed = b.trello.lists.filter(l => a.trello.lists.some(o => o.id === l.id && (o.name !== l.name || o.closed !== l.closed)));
    out.push(`Trello lists refreshed: ${[added.length && `${added.length} new (${added.map(l => l.closed ? `${l.name}, closed` : l.name).join('; ')})`, removed.length && `${removed.length} gone`, renamed.length && `${renamed.length} renamed or closed/reopened`].filter(Boolean).join(', ') || 'order changed'}`);
  }
  if (a.trello.defaultListId !== b.trello.defaultListId) out.push(`Default intake list: ${listName(a.trello.defaultListId)} → ${listName(b.trello.defaultListId)}`);
  if (a.status.doneStatusId !== b.status.doneStatusId) out.push(`Done status: ${statusName(a.status.doneStatusId)} → ${statusName(b.status.doneStatusId)}`);
  const mapping = (l: EditableFlowConfig['status']['lists'][number] | undefined) => l ? `${l.statusIds.map(statusName).join(', ')} (default ${statusName(l.defaultStatusId)})` : 'not mapped';
  for (const id of new Set([...a.status.lists.map(l => l.listId), ...b.status.lists.map(l => l.listId)])) {
    const x = a.status.lists.find(l => l.listId === id), y = b.status.lists.find(l => l.listId === id);
    if (!same(x && { ...x, name: '' }, y && { ...y, name: '' })) out.push(`List “${listName(id)}”: ${mapping(x)} → ${mapping(y)}`);
  }
  const confirmed = (c: EditableFlowConfig) => c.users.filter(u => u.confirmed).length;
  if (confirmed(a) !== confirmed(b)) out.push(`People sync: ${confirmed(a)} confirmed → ${confirmed(b)} confirmed${confirmed(b) === 0 ? ' (people sync off)' : ''}`);
  if (!same(a.users, b.users)) {
    const key = (u: { trelloMemberId: string; jiraAccountId: string }) => `${u.trelloMemberId}:${u.jiraAccountId}`;
    const added = b.users.filter(u => !a.users.some(o => key(o) === key(u))), removed = a.users.filter(u => !b.users.some(o => key(o) === key(u)));
    if (added.length || removed.length) out.push(`People rows: ${[added.length && `${added.length} added (${added.map(u => u.displayName).join(', ')})`, removed.length && `${removed.length} removed (${removed.map(u => u.displayName).join(', ')})`].filter(Boolean).join(', ')}`);
  }
  if (!same(a.labels.map, b.labels.map)) out.push(`Label overrides: ${a.labels.map.length} → ${b.labels.map.length} pairs${b.labels.map.length ? ` (${b.labels.map.map(m => `${m.trello} ↔ ${m.jira}`).join(', ')})` : ''}`);
  if (a.labels.createMissingBoardLabels !== b.labels.createMissingBoardLabels) out.push(`Create missing board labels: ${onOff(a.labels.createMissingBoardLabels)} → ${onOff(b.labels.createMissingBoardLabels)}`);
  if (a.due.timeZone !== b.due.timeZone) out.push(`Due date time zone: ${a.due.timeZone} → ${b.due.timeZone}`);
  if (a.due.time !== b.due.time) out.push(`Due date time: ${a.due.time} → ${b.due.time}`);
  const fieldKey = (m: { trelloFieldId: string; jiraFieldId?: string }) => `${m.trelloFieldId} ↔ ${m.jiraFieldId}`;
  for (const m of b.customFields) {
    const old = a.customFields.find(o => o.trelloFieldId === m.trelloFieldId);
    if (!old) out.push(`Custom field added: ${fieldKey(m)} (${m.trelloType}, ${m.direction})`);
    else if (!same(old, m)) out.push(`Custom field changed: ${fieldKey(m)}${old.jiraFieldId !== m.jiraFieldId ? ` (was ${old.jiraFieldId})` : ''}${old.direction !== m.direction ? `, direction ${old.direction} → ${m.direction}` : ''}`);
  }
  for (const m of a.customFields) if (!b.customFields.some(o => o.trelloFieldId === m.trelloFieldId)) out.push(`Custom field removed: ${fieldKey(m)}`);
  if (!same(a.footerFields, b.footerFields)) out.push(`Footer fields: ${a.footerFields.length} → ${b.footerFields.length}`);
  if (!same(a.owner, b.owner)) {
    const person = (id: string) => b.users.find(u => u.trelloMemberId === id)?.displayName ?? a.users.find(u => u.trelloMemberId === id)?.displayName ?? id;
    const text = (o: EditableFlowConfig['owner']) => o ? `field ${o.trelloFieldId}, ${o.options.length} ${o.options.length === 1 ? 'option' : 'options'} mapped (${o.options.map(x => person(x.trelloMemberId)).join(', ')})` : 'none';
    out.push(`Task owner field: ${text(a.owner)} → ${text(b.owner)}`);
  }
  const worst = (c: Raw) => (c.intakePerCycle ?? intakeDefault) * intakeWorstCase(c);
  if (worst(before) !== worst(after)) out.push(`Worst-case intake writes per cycle: ${worst(before)} → ${worst(after)} of ${intakeLimit}`);
  return out;
}

export function checkVersion(installed: Installed, version: unknown): void {
  if (typeof version !== 'string') throw new BadRequest('version is required (from GET /api/v1/flows/:flow/config)');
  if (version !== installed.version) throw new Conflict('config_changed', 'The installed configuration changed since this page loaded it (another apply or a host operator). Reload the settings and apply your edits again.');
}

export function validation(installed: Installed, merged: Raw, serviceState: ServiceState, approved: readonly ApprovedFlow[]): ConfigValidation {
  const result = validate(merged, approved);
  const intake = merged.intakePerCycle ?? intakeDefault;
  let worst = 0;
  try { worst = intakeWorstCase(merged); } catch { /* malformed lists: reported by validate */ }
  const before = withoutPaths(installed.raw), after = withoutPaths(merged);
  let summary: string[] = [];
  try { summary = summarize(installed.raw, merged); } catch { summary = ['Changes cannot be summarised; see the raw diff']; }
  const changed = canonical(installed.raw) !== canonical(merged);
  return {
    valid: result.valid, errors: result.errors, intakeWorstCase: worst, worstCycleWrites: intake * worst, intakeLimit,
    diff: { summary, beforeJson: JSON.stringify(before, null, 2), afterJson: JSON.stringify(after, null, 2) },
    changed, serviceState, willRestart: serviceState === 'active'
  };
}
