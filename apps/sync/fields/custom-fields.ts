import { compatibleCustomField, jiraFieldType, type CustomFieldMapping, type SyncConfig } from '../config.ts';
import type { JiraField, JiraIssue } from '../clients/jira.ts';
import type { TrelloCard, TrelloCustomField, TrelloCustomItem } from '../clients/trello.ts';
import type { CycleContext } from '../engine.ts';
import { GateRefusal } from '../gate.ts';
import { ProviderError } from '../http.ts';
import { syncField, threeWay, type FieldSide } from '../field-sync.ts';
import { changedAt, initialBaseline, loadPair, perPair, rejectedHold, remember } from '../pair-records.ts';
import type { Pair } from '../store.ts';
import { zonedDate, zonedTime } from './due.ts';
import { optionName } from './propose.ts';

export type CustomValue = string | number | boolean | null;
export const customKey = (mapping: CustomFieldMapping) => `custom:${mapping.trelloFieldId}:${mapping.jiraFieldId}`;
export const customItem = (card: Pick<TrelloCard, 'customFieldItems'>, field: string): TrelloCustomItem | null => {
  const item = card.customFieldItems?.find(item => item.idCustomField === field);
  return item?.idValue ? {idCustomField: field, idValue: item.idValue} : item?.value && Object.keys(item.value).length ? {idCustomField: field, value: item.value} : null;
};
const optionPayload = (option: {id?: string; name?: string; value?: string}) => option.id ? {id: option.id} : option.value ? {value: option.value} : {name: option.name!};
const sameOption = (value: {id?: string; name?: string; value?: string}, option: {id?: string; name?: string; value?: string}, explicitId: boolean) => option.id
  ? value.id === option.id && (explicitId || optionName(value) === undefined || optionName(value) === optionName(option)) : optionName(value) === optionName(option);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export type ComparedValue = CustomValue | {unmapped: 'trello' | 'jira'; raw: unknown};

/** Empty Jira targets are a temporary unmapped value; a later edit on either side can sync. */
export function customDecision(mapping: CustomFieldMapping, baseline: {value: ComparedValue; jiraValue: ComparedValue}, trello: FieldSide<ComparedValue>, jira: FieldSide<ComparedValue>) {
  const decision = threeWay(baseline.value, trello, jira, same, baseline.jiraValue, mapping.direction);
  const cannotClear = mapping.jiraClearable === false && trello.value === null && jira.value !== null && (decision.kind !== 'write' || decision.target === 'jira');
  const unmapped = decision.kind === 'write' && typeof decision.value === 'object' && decision.value !== null;
  return {decision, cannotClear, unmapped};
}

/** Exact names by default. With an explicit map only its entries match; ambiguous reverse matches are dropped. */
export function optionPairs(mapping: CustomFieldMapping, board: TrelloCustomField, jira: JiraField): Map<string, {id?: string; name?: string; value?: string}> {
  const result = new Map<string, {id?: string; name?: string; value?: string}>();
  for (const option of board.options ?? []) {
    const target = mapping.optionMap ? mapping.optionMap[option.id] : option.value.text;
    if (target === undefined) continue;
    const matches = (jira.allowedValues ?? []).filter(value => mapping.optionMap ? value.id === target || optionName(value) === target : optionName(value) === target);
    if (matches.length === 1) result.set(option.id, matches[0]);
  }
  const values = [...result.values()];
  for (const [id, value] of result) if (values.filter(other => same(other, value)).length !== 1) result.delete(id);
  return result;
}

/** Undefined means an unsupported value, never an empty field. Canonical dropdown values are Trello option ids. */
export function customValues(mapping: CustomFieldMapping, board: TrelloCustomField, jira: JiraField, card: Pick<TrelloCard, 'customFieldItems'>, issue: Pick<JiraIssue, 'fields'>, due: SyncConfig['due'] = {}): {trello: CustomValue | undefined; jira: CustomValue | undefined} {
  const item = customItem(card, mapping.trelloFieldId), raw = issue.fields[mapping.jiraFieldId];
  let t: CustomValue | undefined = null, j: CustomValue | undefined = raw == null ? null : undefined;
  switch (mapping.trelloType) {
    case 'text': t = item ? item.value?.text : null; j = raw == null || raw === '' ? null : typeof raw === 'string' ? raw : undefined; if (t === '') t = null; break;
    case 'number': {
      const n = item?.value?.number;
      t = !item ? null : n !== undefined && n.trim() && Number.isFinite(Number(n)) ? Number(n) : undefined;
      j = raw == null ? null : typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
      break;
    }
    case 'date': {
      const dateOnly = jiraFieldType(mapping.jiraSchema) === 'date', date = item?.value?.date;
      t = !item ? null : date && Number.isFinite(Date.parse(date)) ? dateOnly ? zonedDate(date, due?.timeZone ?? 'UTC') : new Date(date).toISOString() : undefined;
      j = raw == null ? null : typeof raw === 'string' && Number.isFinite(Date.parse(raw)) ? dateOnly ? /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : undefined : new Date(raw).toISOString() : undefined;
      break;
    }
    case 'checkbox': {
      t = !item ? mapping.valueMap?.false === null ? false : null : item.value?.checked === 'true' ? true : item.value?.checked === 'false' ? false : undefined;
      if (raw == null && mapping.valueMap?.false === null) j = false;
      if (raw != null) {
        const values = Array.isArray(raw) ? raw : [raw];
        if (values.length === 0) j = mapping.valueMap?.false === null ? false : null;
        else if (values.length === 1) {
          const value = values[0];
          const matches = (['true', 'false'] as const).filter(key => {
            const target = mapping.valueMap![key];
            if (typeof value === 'boolean') return value === target;
            const options = (jira.allowedValues ?? []).filter(option => option.id === target || optionName(option) === target);
            return options.length === 1 && !!value && typeof value === 'object' && sameOption(value, options[0], target === options[0].id);
          });
          if (matches.length === 1) j = matches[0] === 'true';
        }
      }
      break;
    }
    case 'list': {
      const pairs = optionPairs(mapping, board, jira);
      t = !item ? null : item.idValue && pairs.has(item.idValue) ? item.idValue : undefined;
      if (raw != null && typeof raw === 'object') {
        const option = raw as {id?: string; name?: string; value?: string};
        const matches = [...pairs].filter(([id, value]) => sameOption(option, value, mapping.optionMap?.[id] === value.id));
        if (matches.length === 1) j = matches[0][0];
      }
      break;
    }
  }
  return {trello: t, jira: Object.hasOwn(issue.fields, mapping.jiraFieldId) ? j : undefined};
}

/** due: the configuration's due section; a Jira date becomes its wall time (default 17:00) in its zone (default UTC) on the card. */
export function customPayload(mapping: CustomFieldMapping, board: TrelloCustomField, jira: JiraField, target: 'jira' | 'trello', value: CustomValue, due: SyncConfig['due'] = {}): unknown {
  if (target === 'trello') {
    if (value === null) return mapping.trelloType === 'list' ? {idValue: ''} : {value: ''};
    if (mapping.trelloType === 'list') return {idValue: value};
    const key = {text: 'text', number: 'number', date: 'date', checkbox: 'checked'}[mapping.trelloType];
    const content = mapping.trelloType === 'date' && jiraFieldType(mapping.jiraSchema) === 'date' ? zonedTime(String(value), due?.time ?? '17:00', due?.timeZone ?? 'UTC') : String(value);
    return {value: {[key]: content}};
  }
  if (value === null) return jiraFieldType(mapping.jiraSchema) === 'checkbox' ? [] : null;
  if (mapping.trelloType === 'list') {
    const option = optionPairs(mapping, board, jira).get(String(value));
    if (!option) throw new Error('Custom option has no counterpart');
    return optionPayload(option);
  }
  if (mapping.trelloType === 'checkbox') {
    const mapped = mapping.valueMap![String(value) as 'true' | 'false'];
    if (typeof mapped === 'boolean') return mapped;
    if (mapped === null) return [];
    const options = (jira.allowedValues ?? []).filter(option => option.id === mapped || optionName(option) === mapped);
    const other = mapping.valueMap![value ? 'false' : 'true'];
    const reverse = (jira.allowedValues ?? []).filter(option => option.id === other || optionName(option) === other);
    if (options.length !== 1 || other !== null && (reverse.length !== 1 || same(options[0], reverse[0]))) throw new Error('Custom checkbox value has no counterpart');
    const option = optionPayload(options[0]);
    return jiraFieldType(mapping.jiraSchema) === 'checkbox' ? [option] : option;
  }
  return value;
}

export { proposeFields } from './propose.ts';

export function customEditHold(mapping: CustomFieldMapping, field: JiraField | undefined): string | undefined {
  if (!field || !field.operations?.includes('set')) return 'Jira field is not on the issue edit screen or cannot be set; check screen and reactivate';
  if (!compatibleCustomField(mapping.trelloType, field.schema) || jiraFieldType(field.schema) !== jiraFieldType(mapping.jiraSchema)) return 'Jira edit field type changed; check configuration and reactivate';
}

const definitions = new WeakMap<object, {until: number; value: Promise<[TrelloCustomField[], JiraField[]]>}>();
function fieldsOf(c: CycleContext, refresh = false): Promise<[TrelloCustomField[], JiraField[]]> {
  let cached = definitions.get(c.runtime);
  if (!cached || cached.until <= Date.now() || refresh) {
    const entry = {until: Date.now() + 600_000, value: Promise.all([c.runtime.trello!.customFields(), c.runtime.jira!.availableFields()])};
    entry.value = entry.value.catch(error => {if (definitions.get(c.runtime) === entry) definitions.delete(c.runtime); throw error;});
    definitions.set(c.runtime, cached = entry);
  }
  return cached.value;
}
function renamedOption(raw: unknown, field: JiraField): boolean {
  return (Array.isArray(raw) ? raw : [raw]).some(value => {
    if (!value || typeof value !== 'object' || !('id' in value)) return false;
    const option = value as {id: string; name?: string; value?: string};
    const cached = field.allowedValues?.find(value => value.id === option.id);
    return !!cached && optionName(option) !== undefined && optionName(option) !== optionName(cached);
  });
}
const retryKey = (pair: Pair, field: string) => `editMetadataRetry:${pair.id}:${field}`;
async function editFieldsOf(c: CycleContext, pair: Pair, field: string): Promise<Record<string, JiraField> | undefined> {
  try {return await c.runtime.jira!.editableFields(pair.issue_id);}
  catch (error) {
    if (!(error instanceof ProviderError && error.status !== null && error.status >= 400 && error.status < 500)) throw error;
    const reason = `Jira edit metadata rejected (HTTP ${error.status}); retry after one hour`;
    c.store.setCursor(c.config.flow, retryKey(pair, field), {at: Date.now() + 3_600_000, reason});
    c.store.hold('jira', pair.issue_id, field, reason);
  }
}

async function syncPair(c: CycleContext, pair: Pair): Promise<void> {
  if (!c.config.customFields?.length) return;
  const loaded = await loadPair(c, pair);
  if (!loaded) return;
  let {card, issue} = loaded;
  for (const mapping of c.config.customFields) {
    try {
      const field = customKey(mapping), stored = c.store.baseline(pair.id, field);
      if (!Object.hasOwn(issue.fields, mapping.jiraFieldId)) {c.store.hold('jira', issue.id, field, 'Jira did not return the field'); continue;}
      const retry = c.store.cursor<{at: number; reason: string} | null>(c.config.flow, retryKey(pair, field));
      if (retry && retry.at > Date.now()) {c.store.hold('jira', issue.id, field, retry.reason); continue;}
      c.store.clearHold('jira', issue.id, field);
      if (stored?.heldReason) continue;
      if (retry) c.store.setCursor(c.config.flow, retryKey(pair, field), null);
      let [boards, fields] = await fieldsOf(c);
      let board = boards.find(field => field.id === mapping.trelloFieldId), jira = fields.find(field => field.id === mapping.jiraFieldId);
      if (jira && renamedOption(issue.fields[mapping.jiraFieldId], jira)) {
        [boards, fields] = await fieldsOf(c, true);
        board = boards.find(field => field.id === mapping.trelloFieldId); jira = fields.find(field => field.id === mapping.jiraFieldId);
      }
      let editable: Record<string, JiraField> | undefined;
      if (!jira) {
        editable = await editFieldsOf(c, pair, field);
        if (!editable) continue;
        jira = editable[mapping.jiraFieldId];
      }
      if (!board || board.idModel !== c.config.trello.boardId || board.type !== mapping.trelloType || !jira || !compatibleCustomField(board.type, jira.schema)
        || jiraFieldType(jira.schema) !== jiraFieldType(mapping.jiraSchema)) {
        c.store.holdBaseline(pair.id, field, stored?.value ?? null, 'Custom field definition missing or type changed; check configuration and reactivate'); continue;
      }
      const values = customValues(mapping, board, jira, card, issue, c.config.due);
      c.store.clearHold('trello', card.id, field); c.store.clearHold('jira', issue.id, field);
      const t: ComparedValue = values.trello === undefined ? {unmapped: 'trello', raw: customItem(card, mapping.trelloFieldId)} : values.trello;
      const j: ComparedValue = values.jira === undefined ? {unmapped: 'jira', raw: issue.fields[mapping.jiraFieldId] ?? null} : values.jira;
      const origin = c.store.intents(c.config.flow).find(intent => intent.pair_id === pair.id)?.origin_provider;
      const raw = issue.fields[mapping.jiraFieldId] as {id?: string} | null | undefined;
      const defaultPriority = jira.defaultValue?.id && raw?.id === jira.defaultValue.id;
      const emptyStart = !stored && mapping.jiraClearable === false && t === null && (origin === 'trello' || defaultPriority);
      const base = stored ? {value: stored.value as ComparedValue, jiraValue: stored.jiraValue as ComparedValue} : emptyStart ? {value: t, jiraValue: j} : initialBaseline(c, pair, t, j, same);
      if (!base) {c.store.hold('jira', issue.id, field, 'No custom field baseline or known origin; reactivate'); continue;}
      const trelloSide = {value: t, updatedAt: changedAt(c, card)}, jiraSide = {value: j, updatedAt: changedAt(c, issue)};
      const {cannotClear, unmapped} = customDecision(mapping, base, trelloSide, jiraSide);
      // A non-clearable destination keeps its value while the source is empty. Record both sides,
      // so a later real edit on either side is a fresh change rather than a stale conflict.
      if (cannotClear) {
        c.store.hold('jira', issue.id, field, 'Jira field cannot be empty');
        c.store.setBaseline(pair.id, field, t, null, j);
        continue;
      }
      for (const [provider, value, id] of [['trello', t, card.id], ['jira', j, issue.id]] as const) if (typeof value === 'object' && value !== null) c.store.hold(provider, id, field, 'Custom field value has no mapped counterpart');
      if (unmapped) continue;
      if (!stored) c.store.setBaseline(pair.id, field, base.value, null, base.jiraValue);
      let wrote = false, unreadable = false;
      const result = await rejectedHold(c, pair, field, base.value, () => syncField({
        baseline: base.value, jiraBaseline: base.jiraValue, direction: mapping.direction,
        trello: trelloSide, jira: jiraSide,
        async write(target, value) {
          if (target === 'jira') {
            const edit = editable ?? await editFieldsOf(c, pair, field);
            if (!edit) return false;
            const editableField = edit[mapping.jiraFieldId];
            const hold = customEditHold(mapping, editableField);
            if (hold) {c.store.holdBaseline(pair.id, field, base.value, hold); return false;}
            // Checkbox choices can be restricted per issue. A missing choice is held without a write.
            let payload: unknown;
            try {payload = customPayload(mapping, board!, {...jira!, ...editableField}, target, value as CustomValue, c.config.due);} catch {
              c.store.hold('jira', issue.id, field, 'Custom field value has no mapped counterpart'); return false;
            }
            const old = issue.fields[mapping.jiraFieldId] ?? null;
            return wrote = (await c.runtime.jira!.setCustomField(issue.id, mapping.jiraFieldId, payload, {pair: pair.id, oldValue: old, expected: old})).sent;
          }
          const old = customItem(card, mapping.trelloFieldId);
          return wrote = (await c.runtime.trello!.setCustomField(card.id, mapping.trelloFieldId, customPayload(mapping, board!, jira!, target, value as CustomValue, c.config.due), {pair: pair.id, oldValue: old, expected: old})).sent;
        },
        async readBack(target) {
          if (target === 'jira') issue = remember(c, await c.runtime.jira!.issue(issue.id));
          else card = remember(c, await c.runtime.trello!.card(card.id));
          if (!Object.hasOwn(issue.fields, mapping.jiraFieldId)) {
            unreadable = true; c.store.hold('jira', issue.id, field, 'Jira did not return the field'); return undefined!;
          }
          if (renamedOption(issue.fields[mapping.jiraFieldId], jira!)) {
            [boards, fields] = await fieldsOf(c, true);
            board = boards.find(field => field.id === mapping.trelloFieldId); jira = fields.find(field => field.id === mapping.jiraFieldId);
            if (!jira) jira = (await editFieldsOf(c, pair, field))?.[mapping.jiraFieldId];
          }
          if (!board || !jira) {unreadable = true; return undefined!;}
          const observed = customValues(mapping, board, jira, card, issue, c.config.due)[target];
          if (observed === undefined) {unreadable = true; c.store.hold(target, target === 'jira' ? issue.id : card.id, field, 'Custom field value has no mapped counterpart');}
          return observed!;
        },
        store: value => c.store.setBaseline(pair.id, field, value)
      }));
      if (wrote && !unreadable && result && !result.settled) c.store.holdBaseline(pair.id, field, base.value, 'Custom field read-back differs; check both sides and reactivate');
    } catch (error) { if (!(error instanceof GateRefusal || error instanceof ProviderError)) throw error; }
  }
}
export const customFieldsHandler = perPair('custom-fields', syncPair);
