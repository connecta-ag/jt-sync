import { compatibleCustomField, jiraFieldType, type CustomFieldMapping, type SyncConfig } from '../config.ts';
import type { JiraField, JiraIssue } from '../clients/jira.ts';
import type { TrelloCard, TrelloCustomField, TrelloCustomItem } from '../clients/trello.ts';
import type { CycleContext } from '../engine.ts';
import { GateRefusal, type WriteContext, type WriteResult } from '../gate.ts';
import { ProviderError } from '../http.ts';
import { syncField, threeWay, type FieldSide } from '../field-sync.ts';
import { changedAt, initialBaseline, loadPair, perPair, rejectedHold, remember } from '../pair-records.ts';
import { jiraQuietly } from '../quiet.ts';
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

/** No value: null, or the false of a checkbox whose false is Jira's empty value. */
export const customEmpty = (mapping: Pick<CustomFieldMapping, 'valueMap'>, value: ComparedValue): boolean => value === null || value === false && mapping.valueMap?.false === null;
export const cannotBeEmpty = 'Jira field cannot be empty';

/**
 * A clear is a change from a value to empty: the three-way rule writes an empty value only when that side's baseline
 * had one. `cannotClear`: such a clear of a non-clearable Jira field. A side that has always been empty decides nothing.
 */
export function customDecision(mapping: CustomFieldMapping, baseline: {value: ComparedValue; jiraValue: ComparedValue}, trello: FieldSide<ComparedValue>, jira: FieldSide<ComparedValue>) {
  const decision = threeWay(baseline.value, trello, jira, same, baseline.jiraValue, mapping.direction);
  const cannotClear = mapping.jiraClearable === false && decision.kind === 'write' && decision.target === 'jira' && decision.value === null;
  const unmapped = decision.kind === 'write' && typeof decision.value === 'object' && decision.value !== null;
  return {decision, cannotClear, unmapped};
}

/** First alignment writes per cycle and flow, across all mapped fields: a new mapping cannot fill the gate's 40 writes. */
export const customStartPerCycle = 10;
export const noCustomBaseline = 'No custom field baseline or known origin; reactivate';
export const noCounterpart = 'Custom field value has no mapped counterpart';
/** `baseline`: nothing to write, both sides are stored as they are. `write`: the target side gets the value. */
export type CustomStart = {kind: 'baseline'; value: ComparedValue; jiraValue: ComparedValue} | {kind: 'write'; target: 'jira' | 'trello'; value: CustomValue} | {kind: 'hold'; reason: string};

/**
 * First sight of a mapped field on a pair without baseline and without create intent (a mapping added to a live flow).
 * 1. A one-way mapping is led by its source; a two-way mapping by the adoption rule: Trello, or with last-change-wins
 *    the record changed later (Trello on equal times).
 * 2. An empty leading value never clears the other side: two-way fills the empty side from the other, one-way writes
 *    nothing and stores both sides. A checkbox whose false is Jira's empty value counts as empty when false.
 * 3. A value without a mapped counterpart on either side is held and nothing is written.
 */
export function customStart(mapping: Pick<CustomFieldMapping, 'direction' | 'valueMap'>, rule: 'trello-leads' | 'last-change-wins' | undefined, trello: FieldSide<ComparedValue>, jira: FieldSide<ComparedValue>): CustomStart {
  const t = trello.value, j = jira.value;
  if (same(t, j)) return {kind: 'baseline', value: t, jiraValue: t};
  if (typeof t === 'object' && t !== null || typeof j === 'object' && j !== null) return {kind: 'hold', reason: noCounterpart};
  let lead: 'trello' | 'jira' = 'trello';
  if (mapping.direction !== 'both') lead = mapping.direction === 'trelloToJira' ? 'trello' : 'jira';
  else if (rule === 'last-change-wins') {
    const tt = Date.parse(trello.updatedAt), jt = Date.parse(jira.updatedAt);
    if (!Number.isFinite(tt) || !Number.isFinite(jt)) return {kind: 'hold', reason: noCustomBaseline};
    lead = tt >= jt ? 'trello' : 'jira';
  }
  const other = lead === 'trello' ? 'jira' : 'trello', leading = lead === 'trello' ? t : j, following = lead === 'trello' ? j : t;
  if (!customEmpty(mapping, leading)) return {kind: 'write', target: other, value: leading};
  if (mapping.direction === 'both') return {kind: 'write', target: lead, value: following};
  return {kind: 'baseline', value: t, jiraValue: j};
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
// Set while a clear the non-clearable Jira field refused is still open: the card stays empty, Jira keeps its value.
const refusedKey = (pair: Pair, field: string) => `clearRefused:${pair.id}:${field}`;
async function editFieldsOf(c: CycleContext, pair: Pair, field: string): Promise<Record<string, JiraField> | undefined> {
  try {return await c.runtime.jira!.editableFields(pair.issue_id);}
  catch (error) {
    if (!(error instanceof ProviderError && error.status !== null && error.status >= 400 && error.status < 500)) throw error;
    const reason = `Jira edit metadata rejected (HTTP ${error.status}); retry after one hour`;
    c.store.setCursor(c.config.flow, retryKey(pair, field), {at: Date.now() + 3_600_000, reason});
    c.store.hold('jira', pair.issue_id, field, reason);
  }
}

/** A first alignment write to Jira without notification mails; a refused quiet edit (not applied) is sent again as a normal one. */
const setJiraQuietly = (c: CycleContext, issueId: string, fieldId: string, payload: unknown, context: WriteContext): Promise<WriteResult<void>> =>
  jiraQuietly(c, quiet => c.runtime.jira!.setCustomField(issueId, fieldId, payload, quiet ? {...context, quiet} : context));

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
      // A new pair whose origin has no value, or an empty card beside a non-clearable Jira default: nothing is
      // written, both sides are stored as they are and a later value on either side is an ordinary change.
      const originEmpty = origin === 'trello' ? customEmpty(mapping, t) : origin === 'jira' && customEmpty(mapping, j);
      const emptyStart = !stored && (originEmpty || mapping.jiraClearable === false && t === null && !!defaultPriority);
      const trelloSide = {value: t, updatedAt: changedAt(c, card)}, jiraSide = {value: j, updatedAt: changedAt(c, issue)};
      const holdUnmapped = () => { for (const [provider, value, id] of [['trello', t, card.id], ['jira', j, issue.id]] as const) if (typeof value === 'object' && value !== null) c.store.hold(provider, id, field, noCounterpart); };
      // A mapping added to a live flow: the pair is aligned by customStart instead of held.
      const first = !stored && !emptyStart && !origin ? customStart(mapping, c.config.adoption?.rule, trelloSide, jiraSide) : undefined;
      if (first?.kind === 'hold') {
        holdUnmapped();
        if (first.reason !== noCounterpart) c.store.hold('jira', issue.id, field, first.reason);
        continue;
      }
      const starting = first?.kind === 'write';
      // Over the limit the rest waits for the next cycles: no hold, no baseline. A dry run plans every alignment and counts none.
      if (starting && !c.config.dryRun && (c.customStarts ?? 0) >= customStartPerCycle) continue;
      // An alignment write is planned as a change of the leading side against the target's value; its baseline is
      // stored only after the read-back, so an unsent, refused or dry-run write leaves the pair for the next cycle.
      const target = first?.kind === 'write' ? first.target === 'jira' ? j : t : null;
      const base = stored ? {value: stored.value as ComparedValue, jiraValue: stored.jiraValue as ComparedValue} : emptyStart ? {value: t, jiraValue: j}
        : first?.kind === 'baseline' ? {value: first.value, jiraValue: first.jiraValue} : starting ? {value: target, jiraValue: target} : initialBaseline(c, pair, t, j, same);
      if (!base) {c.store.hold('jira', issue.id, field, noCustomBaseline); continue;}
      const {decision, cannotClear, unmapped} = customDecision(mapping, base, trelloSide, jiraSide);
      // A value removed on the card cannot empty a non-clearable Jira field: held while the card stays empty and Jira
      // keeps its value. Both sides are recorded, so a later real edit on either side is a fresh change rather than
      // a stale conflict. A card that never had a value is no clear: nothing is written and nothing is held.
      const refused = c.store.cursor<boolean | null>(c.config.flow, refusedKey(pair, field));
      const stillRefused = !!refused && mapping.jiraClearable === false && decision.kind === 'keep' && t === null && j !== null;
      if (refused && !cannotClear && !stillRefused) c.store.setCursor(c.config.flow, refusedKey(pair, field), null);
      if (cannotClear || stillRefused) {
        c.store.hold('jira', issue.id, field, cannotBeEmpty);
        if (cannotClear) { c.store.setBaseline(pair.id, field, t, null, j); c.store.setCursor(c.config.flow, refusedKey(pair, field), true); }
        continue;
      }
      holdUnmapped();
      if (unmapped) continue;
      if (!stored && !starting) c.store.setBaseline(pair.id, field, base.value, null, base.jiraValue);
      let wrote = false, unreadable = false;
      // An alignment that cannot be written yet is tried again after one hour, without baseline (a reactivate would
      // store the difference) and without using up the limit of the next cycles.
      const postpone = (reason: string) => {
        if (!c.config.dryRun) c.store.setCursor(c.config.flow, retryKey(pair, field), {at: Date.now() + 3_600_000, reason});
        c.store.hold('jira', issue.id, field, reason);
      };
      const result = await rejectedHold(c, pair, field, base.value, () => syncField({
        baseline: base.value, jiraBaseline: base.jiraValue, direction: mapping.direction,
        trello: trelloSide, jira: jiraSide,
        async write(target, value) {
          if (starting && !c.config.dryRun) c.customStarts = (c.customStarts ?? 0) + 1;
          if (target === 'jira') {
            const edit = editable ?? await editFieldsOf(c, pair, field);
            if (!edit) return false;
            const editableField = edit[mapping.jiraFieldId];
            const hold = customEditHold(mapping, editableField);
            if (hold && starting) {postpone(`${hold.split(';')[0]}; the first alignment is tried again after one hour`); return false;}
            if (hold) {c.store.holdBaseline(pair.id, field, base.value, hold); return false;}
            // Checkbox choices can be restricted per issue. A missing choice is held without a write.
            let payload: unknown;
            try {payload = customPayload(mapping, board!, {...jira!, ...editableField}, target, value as CustomValue, c.config.due);} catch {
              if (starting) postpone(noCounterpart); else c.store.hold('jira', issue.id, field, noCounterpart);
              return false;
            }
            const old = issue.fields[mapping.jiraFieldId] ?? null, context = {pair: pair.id, oldValue: old, expected: old};
            return wrote = (await (starting ? setJiraQuietly(c, issue.id, mapping.jiraFieldId, payload, context) : c.runtime.jira!.setCustomField(issue.id, mapping.jiraFieldId, payload, context))).sent;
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
          if (observed === undefined) {unreadable = true; c.store.hold(target, target === 'jira' ? issue.id : card.id, field, noCounterpart);}
          return observed!;
        },
        store: value => c.store.setBaseline(pair.id, field, value)
      }));
      if (wrote && !unreadable && result && !result.settled) c.store.holdBaseline(pair.id, field, base.value, 'Custom field read-back differs; check both sides and reactivate');
    } catch (error) { if (!(error instanceof GateRefusal || error instanceof ProviderError)) throw error; }
  }
}
export const customFieldsHandler = perPair('custom-fields', syncPair);
