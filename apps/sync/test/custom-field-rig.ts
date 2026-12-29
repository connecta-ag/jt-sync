/* eslint-disable @typescript-eslint/no-explicit-any */
// Several pairs of one board dropdown mapped to a Jira select, over the real handler, gate and clients with HTTP stubs.
import { fixture, json } from './fixture.ts';
import { JiraClient } from '../clients/jira.ts';
import { TrelloClient } from '../clients/trello.ts';
import { customFieldsHandler, customKey } from '../fields/custom-fields.ts';

export const fid = 'f'.repeat(24), jid = 'customfield_12345';
export const [o1, o2, o3] = ['1', '2', '3'].map(digit => digit.repeat(24)); // o3 has no partner in Jira; Jira's 109 has none on the board.
export const names = {[o1]: '1010 Cost center alpha', [o2]: '1020 Cost center beta', [o3]: '1030 Board only'};
export const jiraOptions = [{id: '101', value: names[o1]}, {id: '102', value: names[o2]}, {id: '109', value: '1040 Jira only'}];
export const J1 = jiraOptions[0], J2 = jiraOptions[1], J9 = jiraOptions[2];
export const selectSchema = {type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select'};
export const early = '2026-12-01T10:00:00.000Z', late = '2026-12-02T10:00:00.000Z';
export const side = (value: any, updatedAt = early) => ({value, updatedAt});
export const unmapped = (provider: 'trello' | 'jira') => ({unmapped: provider, raw: {}});

/** `more` extends the mapping, `fieldMore` the Jira field definition (a default value). */
export function rig(t: any, direction: 'both' | 'trelloToJira' | 'jiraToTrello' = 'trelloToJira', more: Record<string, unknown> = {}, fieldMore: Record<string, unknown> = {}) {
  let f: any;
  const mapping: any = {trelloFieldId: fid, trelloType: 'list', jiraFieldId: jid, jiraSchema: selectSchema, direction, ...more};
  const cards = new Map<string, any>(), issues = new Map<string, any>();
  const s: any = {editable: true, refuseQuiet: 0, reject: new Map<string, number>(), editReads: 0, onScope: undefined};
  const puts: {issue: string; quiet: boolean; value: any}[] = [];
  const field = {id: jid, name: 'Cost center (external)', schema: selectSchema, operations: ['set'], allowedValues: jiraOptions, ...fieldMore};
  f = fixture(t, async (input, init) => {
    const u = new URL(String(input)), p = u.pathname, method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (p.includes('/createmeta/')) return json({fields: [{...field, fieldId: jid}], total: 1});
    if (p.endsWith('/editmeta')) { s.editReads++; return json({fields: s.editable ? {[jid]: field} : {}}); }
    if (p === `/1/boards/${f.config.trello.boardId}/customFields`) return json([{id: fid, idModel: f.config.trello.boardId, name: 'Cost center (external)', type: 'list', options: Object.entries(names).map(([id, text]) => ({id, value: {text}}))}]);
    const issue = p.match(/^\/rest\/api\/3\/issue\/(\d+)$/)?.[1], card = p.match(/^\/1\/cards\/([a-f0-9]{24})$/)?.[1], item = p.match(/^\/1\/cards\/([a-f0-9]{24})\/customField\/[a-f0-9]{24}\/item$/)?.[1];
    if (issue && method === 'GET') {
      // The gate's fresh read of the target before a write.
      if (u.searchParams.get('fields')?.startsWith('project,security,')) s.onScope?.(issue);
      return json(issues.get(issue));
    }
    if (issue && method === 'PUT') {
      const quiet = u.searchParams.get('notifyUsers') === 'false';
      puts.push({issue, quiet, value: body.fields[jid]});
      if (quiet && s.refuseQuiet) return json({}, s.refuseQuiet);
      const code = s.reject.get(issue);
      if (code) return json({}, code, code === 429 ? {'retry-after': '0'} : undefined);
      issues.get(issue).fields[jid] = body.fields[jid] === null ? null : jiraOptions.find(option => option.id === body.fields[jid].id);
      return new Response(null, {status: 204});
    }
    if (card && method === 'GET') return json(cards.get(card));
    if (item && method === 'PUT') { cards.get(item).customFieldItems = body.idValue ? [{idCustomField: fid, idValue: body.idValue}] : []; return json({}); }
    throw new Error(`Unexpected offline route ${method} ${p}`);
  });
  f.config.customFields = [mapping];
  const runtime: any = {gate: f.gate, jira: new JiraClient(f.config, f.jira, f.gate), trello: new TrelloClient(f.config, f.trello, f.gate)};
  const key = customKey(mapping);
  let n = 0;
  /** A pair as adoption leaves it: no baseline for the new mapping, no create intent. */
  const add = (option: string | null, jira: any, times: {card?: string; issue?: string} = {}) => {
    const id = (++n).toString(16).padStart(24, '0'), issueId = String(2000 + n);
    cards.set(id, {id, idBoard: f.config.trello.boardId, idList: f.config.trello.defaultListId, name: `Card ${n}`, desc: '', closed: false, dateLastActivity: times.card ?? early,
      url: `https://trello.com/c/card${n}`, shortLink: `card${n}`, customFieldItems: option ? [{idCustomField: fid, idValue: option}] : [], labels: [], idMembers: []});
    issues.set(issueId, {id: issueId, key: `DEMO-${n}`, fields: {project: {id: f.config.jira.projectId}, security: null, summary: `Card ${n}`, description: null, updated: times.issue ?? early, created: early, status: {id: '10000'}, [jid]: jira}});
    const pair = f.store.addPair(f.config.flow, id, issueId);
    return {pair, cardId: id, issueId, card: () => cards.get(id), issue: () => issues.get(issueId), option: () => cards.get(id).customFieldItems[0]?.idValue ?? null, jira: () => issues.get(issueId).fields[jid],
      base: () => f.store.baseline(pair.id, key), holds: () => [f.store.holdReason('trello', id, key), f.store.holdReason('jira', issueId, key)]};
  };
  const clone = (map: Map<string, any>) => new Map([...map].map(([id, record]) => [id, structuredClone(record)]));
  const context = (): any => ({config: f.config, store: f.store, runtime, pairs: f.store.pairs(f.config.flow), cards: [...clone(cards).values()], issues: [...clone(issues).values()], cardMap: clone(cards), issueMap: clone(issues), customStarts: 0});
  /** One cycle of the handler; returns its Jira edits and its card writes. */
  const cycle = async () => {
    const before = puts.length, sent = f.writes().length;
    await f.gate.beginCycle();
    await customFieldsHandler.run(context());
    return {jira: puts.slice(before), trello: f.writes().slice(sent).filter((write: any) => write.path.startsWith('/1/'))};
  };
  const edit = (p: ReturnType<typeof add>, option: string | null) => { p.card().customFieldItems = option ? [{idCustomField: fid, idValue: option}] : []; p.card().dateLastActivity = new Date().toISOString(); };
  /** The pair as the engine leaves it after creating the counterpart of a record of `origin`. */
  const created = (origin: 'trello' | 'jira', option: string | null, jira: any) => {
    const p = add(option, jira);
    const intent = f.store.prepareIntent(f.config.flow, origin, origin === 'trello' ? p.cardId : p.issueId, origin === 'trello' ? 'jira' : 'trello', {});
    f.store.setIntentStatus(intent.id, 'complete', p.pair.id);
    return p;
  };
  const stored = (p: ReturnType<typeof add>, trello: string | null, jira = trello) => { f.store.setBaseline(p.pair.id, key, trello, null, jira); return p; };
  const setJira = (p: ReturnType<typeof add>, value: any) => { p.issue().fields[jid] = value; p.issue().fields.updated = new Date().toISOString(); };
  return {f, s, mapping, key, add, created, stored, cycle, edit, setJira, puts};
}
export const many = <T>(count: number, make: (n: number) => T): T[] => Array.from({length: count}, (_, n) => make(n));
