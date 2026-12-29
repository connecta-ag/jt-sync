import { createHash, randomUUID } from 'node:crypto';
import type { CustomFieldMapping, SyncConfig } from './config.ts';
import { Http, ProviderError } from './http.ts';
import { Store, type WriteEntry } from './store.ts';
import { appendAdf, appendMarkdown, footerOptions, type Adf, type Link, type AttachmentLink } from './footer.ts';
import { footerOnlyChange } from './adopt-footer.ts';

const mutationPermit: unique symbol = Symbol('write gate');
export type MutationPermit = typeof mutationPermit;
export function assertMutationPermit(value: MutationPermit): void { if (value !== mutationPermit) throw new Error('Write gate capability required'); }

export type WriteOperation =
  | {provider: 'jira'; action: 'comment'; issueId: string; body: Adf; visibility?: {type: 'role' | 'group'; value: string}}
  | {provider: 'trello'; action: 'comment'; cardId: string; text: string}
  | {provider: 'jira'; action: 'attach-file'; issueId: string; name: string; text: string}
  | {provider: 'trello'; action: 'attach-file'; cardId: string; name: string; text: string}
  | {provider: 'trello'; action: 'attach-link'; cardId: string; name: string; url: string}
  | {provider: 'jira'; action: 'create'; projectId: string; summary: string; labels?: string[]; description?: Adf}
  | {provider: 'jira'; action: 'summary'; issueId: string; value: string}
  | {provider: 'jira'; action: 'description'; issueId: string; value: Adf}
  | {provider: 'jira'; action: 'labels'; issueId: string; value: string[]}
  | {provider: 'jira'; action: 'transition'; issueId: string; transitionId: string}
  // sourceCardId: a copy with everything kept, as the Trello copy dialog makes it; isTemplate: a template card. Live tests only.
  | {provider: 'trello'; action: 'create'; boardId: string; listId: string; name: string; description?: string; closed?: boolean; sourceCardId?: string; isTemplate?: boolean}
  | {provider: 'trello'; action: 'name' | 'desc'; cardId: string; value: string}
  | {provider: 'trello'; action: 'closed'; cardId: string; value: boolean}
  | {provider: 'trello'; action: 'list'; cardId: string; listId: string}
  | {provider: 'trello'; action: 'remove-label' | 'remove-member'; cardId: string; childId: string}
  // FT3: people, labels and due date. Labels and members are added or removed one at a time, never replaced as a set.
  | {provider: 'jira'; action: 'assignee'; issueId: string; accountId: string | null}
  | {provider: 'jira'; action: 'label-update'; issueId: string; add: string[]; remove: string[]}
  | {provider: 'jira'; action: 'duedate'; issueId: string; value: string | null}
  | {provider: 'trello'; action: 'add-label' | 'add-member'; cardId: string; childId: string}
  | {provider: 'trello'; action: 'due'; cardId: string; value: string | null}
  | {provider: 'trello'; action: 'create-label'; boardId: string; name: string}
  | {provider: 'jira'; action: 'custom-field'; issueId: string; fieldId: string; value: unknown}
  | {provider: 'trello'; action: 'custom-field'; cardId: string; fieldId: string; value: unknown};
// expected: the target value the caller planned against. archive: the one Done transition of an archived pair.
// adoption: adopt-apply's footer replacement, logged as footer. The gate itself requires the pair to wait in its adoption
// suspension and the new value to be the old body, unchanged, under the engine footer. quiet: notifyUsers=false, only with adoption,
// a Jira footer-only update (footerLink), a Jira custom field edit (first alignment of a newly mapped field), or a quiet assignment on a finished issue.
export interface WriteContext { pair?: number; oldValue?: unknown; expected?: unknown; intent?: string; footerLink?: Link; archive?: boolean; commentIntent?: string; footerAttachments?: AttachmentLink[]; adoption?: boolean; quiet?: boolean }
/** The suspension reason of an imported pair until adopt-apply has replaced both footers. */
export const adoptionSuspension = 'Adoption in progress: footers not yet replaced';
/** An adopted pair whose card was archived: nothing written, the Unito footers stay until adopt-apply rewrites them. */
export const archivedSuspension = 'Card archived at adoption: pair suspended, nothing written; reopen the card and run adopt-apply to sync it';
export type WriteResult<T> = { sent: true; value: T } | { sent: false; reason: 'dry-run' | 'retry-later' | 'deferred'; status?: 429 };
/** Soft limit: writes a flow dispatches per cycle; further writes of the cycle are deferred, nothing is sent. */
export const writesPerCycle = 40;
/** The flow pauses when the soft limit was reached in this many consecutive cycles. */
export const cappedCyclesToPause = 5;
export class GateRefusal extends Error {}
/** A refusal because writes are paused; nothing was sent. */
export class PausedRefusal extends GateRefusal {}
const stable = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item) ?? 'undefined';
/** Fingerprint of a source comment body (Jira ADF or Trello text); a pending copy carries the one it was built from. */
export const commentSource = (body: unknown): string => createHash('sha256').update(stable(body)).digest('hex');
const id = (value: string) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new GateRefusal('Invalid record id');
  return encodeURIComponent(value);
};

const account = (value: string) => { if (typeof value !== 'string' || !/^[A-Za-z0-9:_-]+$/.test(value)) throw new GateRefusal('Invalid account id'); return value; };
const jiraLabel = (value: string) => { if (typeof value !== 'string' || !value || /\s/.test(value) || value.length > 255) throw new GateRefusal('Invalid Jira label'); return value; };
const timestamp = (value: string) => { const time = Date.parse(value); if (!Number.isFinite(time)) throw new GateRefusal('Invalid timestamp'); return new Date(time).toISOString(); };
const isoDate = (value: string) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new GateRefusal('Invalid date'); return value; };

export class WriteGate {
  private cycle: string = randomUUID();
  private writesInCycle = 0;
  private deferredInCycle = false;
  private hadCycle = false;
  private pending: Promise<unknown> = Promise.resolve();
  private cardClosed?: boolean; // Archive flag from the latest fresh card read of this write.

  // pauseReason: an additional pause to honour, such as the engine's for the soak driver, which keeps its own store.
  constructor(private readonly config: SyncConfig, private readonly store: Store, private readonly transports: {jira?: Http; trello?: Http}, private readonly options: { now?: () => number; log?: (message: string) => void; pauseReason?: () => string | undefined } = {}) {}

  async beginCycle(cycle: string = randomUUID()): Promise<void> {
    const job = this.pending.then(() => {
      // A cycle without a deferred write ends the streak of capped cycles and the rotation of the pair order.
      if (this.hadCycle && !this.deferredInCycle) { this.store.setCursor(this.config.flow, 'cappedCycles', 0); this.store.setCursor(this.config.flow, 'pairStart', null); }
      this.cycle = cycle; this.writesInCycle = 0; this.deferredInCycle = false; this.hadCycle = true;
    });
    this.pending = job.catch(() => {});
    await job;
  }

  // This is the only write path. Callers name an operation, never a method or URL.
  execute<T>(operation: WriteOperation, context: WriteContext = {}): Promise<WriteResult<T>> {
    const captured = structuredClone({operation, context});
    const job = this.pending.then(() => this.perform<T>(captured.operation, captured.context));
    this.pending = job.catch(() => {});
    return job;
  }

  private assertAllowed(provider: 'jira' | 'trello', container: unknown): void {
    const allowed = provider === 'jira' ? this.config.allowlist.projectIds : this.config.allowlist.boardIds;
    if (typeof container !== 'string' || !allowed.includes(container)) throw new GateRefusal('Allowlist refused write');
  }

  private async scope(op: WriteOperation, http: Http, requireActive = false): Promise<unknown> {
    if (op.provider === 'jira') {
      if (op.action === 'create') { this.assertAllowed('jira', op.projectId); return; }
      const field = op.action === 'custom-field' ? op.fieldId : op.action === 'comment' || op.action === 'attach-file' ? 'updated' : op.action === 'transition' ? 'status' : op.action === 'label-update' ? 'labels' : op.action;
      const record = await http.scopeRead<{id: string; fields: {project?: {id: string}; security?: unknown; updated?: string; summary?: string; description?: unknown; labels?: string[]; status?: {id: string}; assignee?: {accountId: string} | null; duedate?: string | null}}>(mutationPermit, `/rest/api/3/issue/${id(op.issueId)}?fields=project,security,${field}`);
      this.assertAllowed('jira', record.fields.project?.id);
      if (record.fields.security !== null) {
        this.store.hold('jira', record.id, '*', 'Jira security level present or unreadable');
        throw new GateRefusal('Issue has a security level or unreadable security metadata');
      }
      this.store.clearHold('jira', record.id, '*');
      if (typeof record.id !== 'string' || !/^\d+$/.test(record.id)) throw new GateRefusal('Jira returned no canonical issue id');
      op.issueId = record.id;
      if (op.action === 'comment' || op.action === 'attach-file') return record.fields.updated;
      if (op.action === 'assignee') return record.fields.assignee?.accountId ?? null;
      if (op.action === 'duedate') return record.fields.duedate ?? null;
      if (op.action === 'label-update') return [...record.fields.labels ?? []].sort();
      if (op.action === 'custom-field' && !Object.hasOwn(record.fields, op.fieldId)) {
        const mapping = this.customMapping(op);
        this.store.hold('jira', record.id, `custom:${mapping.trelloFieldId}:${op.fieldId}`, 'Jira did not return the field');
        throw new GateRefusal('Jira did not return the field');
      }
      if (op.action === 'custom-field') return record.fields[op.fieldId as keyof typeof record.fields] ?? null;
      return op.action === 'transition' ? record.fields.status?.id : record.fields[op.action];
    } else if (op.action === 'create') {
      this.assertAllowed('trello', op.boardId);
      const list = await http.scopeRead<{idBoard: string}>(mutationPermit, `/1/lists/${id(op.listId)}?fields=idBoard`);
      this.assertAllowed('trello', list.idBoard);
      if (list.idBoard !== op.boardId) throw new GateRefusal('Create list is outside the named board');
      if (op.sourceCardId !== undefined) this.assertAllowed('trello', (await http.scopeRead<{idBoard: string}>(mutationPermit, `/1/cards/${id(op.sourceCardId)}?fields=idBoard`)).idBoard);
    } else if (op.action === 'create-label') {
      this.assertAllowed('trello', op.boardId);
      // A fresh read of the board's labels prevents a second label after an unknown create outcome.
      const labels = await http.scopeRead<{name: string}[]>(mutationPermit, `/1/boards/${id(op.boardId)}/labels?fields=name&limit=1000`);
      if (labels.some(label => label.name === op.name)) throw new GateRefusal('Board label already exists');
    } else {
      const field = op.action === 'custom-field' ? 'idBoard' : op.action === 'comment' || op.action === 'attach-file' || op.action === 'attach-link' ? 'dateLastActivity' : {'remove-label': 'idLabels', 'add-label': 'idLabels', 'remove-member': 'idMembers', 'add-member': 'idMembers', list: 'idList'}[op.action as string] ?? op.action;
      const card = await http.scopeRead<{id: string; idBoard: string; closed: boolean; [field: string]: unknown}>(mutationPermit, `/1/cards/${id(op.cardId)}?fields=idBoard,closed,${field}${op.action === 'custom-field' ? '&customFieldItems=true' : ''}`);
      this.assertAllowed('trello', card.idBoard);
      if (typeof card.id !== 'string' || !/^[a-f0-9]{24}$/.test(card.id)) throw new GateRefusal('Trello returned no canonical card id');
      op.cardId = card.id;
      this.cardClosed = card.closed;
      if (requireActive && card.closed) throw new GateRefusal('Archived source card');
      if (op.action === 'list') {
        // A move must stay on the card's own allowlisted board.
        const list = await http.scopeRead<{idBoard: string; closed: boolean}>(mutationPermit, `/1/lists/${id(op.listId)}?fields=idBoard,closed`);
        if (list.idBoard !== card.idBoard || list.closed) throw new GateRefusal('Target list is not an open list of the card board');
      }
      // An added label must belong to the card's board; an added member must already be a member of that board.
      if (op.action === 'add-label' && (await http.scopeRead<{idBoard: string}>(mutationPermit, `/1/labels/${id(op.childId)}?fields=idBoard`)).idBoard !== card.idBoard) throw new GateRefusal('Label is not a label of the card board');
      if (op.action === 'add-member' && !(await http.scopeRead<{id: string}[]>(mutationPermit, `/1/boards/${id(card.idBoard)}/members?fields=id`)).some(member => member.id === op.childId)) throw new GateRefusal('Member is not a member of the card board');
      if (op.action === 'custom-field') {
        const item = (card.customFieldItems as {idCustomField: string; idValue?: string; value?: unknown}[] | undefined)?.find(item => item.idCustomField === op.fieldId);
        return item?.idValue ? {idCustomField: op.fieldId, idValue: item.idValue} : item?.value && Object.keys(item.value).length ? {idCustomField: op.fieldId, value: item.value} : null;
      }
      const value = card[field];
      return field === 'idLabels' || field === 'idMembers' ? [...value as string[] ?? []].sort() : value;
    }
  }

  /** True once this cycle reached the soft limit: handlers stop, the next cycle continues. */
  get deferring(): boolean { return !this.config.dryRun && this.writesInCycle >= writesPerCycle; }

  /** The first time this cycle reaches the soft limit: one more capped cycle in a row; the fifth pauses the flow. */
  private capped(): void {
    if (this.deferredInCycle) return;
    this.deferredInCycle = true;
    const capped = (this.store.cursor<number>(this.config.flow, 'cappedCycles') ?? 0) + 1;
    this.store.setCursor(this.config.flow, 'cappedCycles', capped);
    if (capped >= cappedCyclesToPause) this.store.pause(this.config.flow, `Flow breaker: the limit of ${writesPerCycle} writes per cycle was reached in ${cappedCyclesToPause} consecutive cycles`);
  }
  /**
   * A pair a handler did not serve because of the soft limit: logged as deferred for that field (once per handler and
   * cycle, so the status and the write log summary count it), and the first one starts the next cycle.
   */
  unserved(pair: number, field?: string): void {
    if (field) this.store.logWrite({time: (this.options.now ?? Date.now)(), flow: this.config.flow, cycle: this.cycle, pair, field, oldValue: null, newValue: null, status: null, outcome: 'deferred'});
    if (this.store.cursor<string>(this.config.flow, 'pairStartCycle') === this.cycle) return;
    this.store.setCursor(this.config.flow, 'pairStart', pair);
    this.store.setCursor(this.config.flow, 'pairStartCycle', this.cycle);
  }
  /** A write over the soft limit: logged as deferred, nothing sent, no hold. */
  private defer(entry: Omit<WriteEntry, 'status' | 'outcome'>): WriteResult<never> {
    this.capped();
    if (entry.pair !== undefined) this.unserved(entry.pair);
    const paused = this.store.pauseReason(this.config.flow);
    if (paused) throw new PausedRefusal(`Writes paused: ${paused}`);
    this.store.logWrite({...entry, status: null, outcome: 'deferred'});
    return {sent: false, reason: 'deferred'};
  }

  private checks(pair: number | undefined, field: string): void {
    const reason = this.store.pauseReason(this.config.flow) ?? this.options.pauseReason?.();
    if (reason) throw new PausedRefusal(`Writes paused: ${reason}`);
    if (this.config.dryRun) return;
    const now = (this.options.now ?? Date.now)();
    const loop = pair !== undefined && this.store.fieldWrites(pair, field, now - 600_000) >= 10;
    // The hard check at 50 is the last line; the soft limit of 40 keeps it unreachable in normal operation.
    if (loop || this.writesInCycle >= 50) {
      const message = loop ? `Loop breaker: pair ${pair}, field ${field}, ten writes in ten minutes` : 'Loop breaker: 50 writes in one cycle';
      this.store.pause(this.config.flow, message);
      throw new GateRefusal(message);
    }
  }

  private pairFor(op: WriteOperation, supplied?: number): number | undefined {
    const matches = (pair: {card_id: string; issue_id: string}) => op.action !== 'create' && op.action !== 'create-label' && (op.provider === 'jira' ? pair.issue_id === op.issueId : pair.card_id === op.cardId);
    if (supplied !== undefined) {
      const pair = this.store.pair(supplied);
      // A board label has no record target; it is checked through the pair that needs it.
      if (!pair || pair.flow !== this.config.flow || (op.action !== 'create-label' && !matches(pair))) throw new GateRefusal('Pair does not match write target');
      return supplied;
    }
    return this.store.pairs(this.config.flow).find(matches)?.id;
  }

  private customMapping(op: Extract<WriteOperation, {action: 'custom-field'}>): CustomFieldMapping {
    const mapping = this.config.customFields?.find(m => (op.provider === 'jira' ? m.jiraFieldId : m.trelloFieldId) === op.fieldId);
    if (!mapping || op.provider === 'jira' && mapping.direction === 'jiraToTrello' || op.provider === 'trello' && mapping.direction === 'trelloToJira') throw new GateRefusal('Custom field is not configured for this write direction');
    if (op.provider === 'jira' && mapping.jiraClearable === false && (op.value === null || Array.isArray(op.value) && !op.value.length)) throw new GateRefusal('Jira field cannot be empty');
    return mapping;
  }

  private request(op: WriteOperation): {method: 'POST' | 'PUT' | 'DELETE'; route: string; body?: unknown; field: string; value: unknown} {
    // The owner field is written on the card only, and only to one of its mapped options (never cleared).
    const owner = op.action === 'custom-field' && op.provider === 'trello' && !!this.config.owner && op.fieldId === this.config.owner.trelloFieldId;
    if (owner) {
      const value = (op as {value: unknown}).value as {idValue?: unknown} | null;
      if (!value || typeof value !== 'object' || Object.keys(value).length !== 1 || !this.config.owner!.options.some(option => option.optionId === value.idValue)) throw new GateRefusal('The owner field is set only to one of its mapped options');
    }
    const mapping = op.action === 'custom-field' && !owner ? this.customMapping(op) : undefined;
    const customField = owner ? 'owner' : mapping ? `custom:${mapping.trelloFieldId}:${mapping.jiraFieldId}` : '';
    if (op.provider === 'jira') {
      switch (op.action) {
        case 'comment': return {method: 'POST', route: `/rest/api/3/issue/${id(op.issueId)}/comment`, body: {body: op.body, ...(op.visibility ? {visibility: op.visibility} : {})}, field: 'comments', value: op.body};
        case 'attach-file': return {method: 'POST', route: `/rest/api/3/issue/${id(op.issueId)}/attachments`, body: this.file(op.name, op.text), field: 'attachments', value: {name: op.name}};
        case 'create': return {method: 'POST', route: '/rest/api/3/issue', body: {fields: {project: {id: op.projectId}, issuetype: {id: this.config.jira.issueType.id}, summary: op.summary, labels: op.labels ?? [], ...(op.description ? {description: op.description} : {})}}, field: 'create', value: {summary: op.summary, labels: op.labels ?? [], description: op.description ?? null}};
        case 'custom-field': return {method: 'PUT', route: `/rest/api/3/issue/${id(op.issueId)}`, body: {fields: {[op.fieldId]: op.value}}, field: customField, value: op.value};
        case 'summary': return {method: 'PUT', route: `/rest/api/3/issue/${id(op.issueId)}`, body: {fields: {summary: op.value}}, field: 'title', value: op.value};
        case 'description': case 'labels': return {method: 'PUT', route: `/rest/api/3/issue/${id(op.issueId)}`, body: {fields: {[op.action]: op.value}}, field: op.action, value: op.value};
        case 'transition': return {method: 'POST', route: `/rest/api/3/issue/${id(op.issueId)}/transitions`, body: {transition: {id: op.transitionId}}, field: 'status', value: op.transitionId};
        case 'assignee': return {method: 'PUT', route: `/rest/api/3/issue/${id(op.issueId)}/assignee`, body: {accountId: op.accountId === null ? null : account(op.accountId)}, field: 'assignee', value: op.accountId};
        case 'label-update': return {method: 'PUT', route: `/rest/api/3/issue/${id(op.issueId)}`, body: {update: {labels: [...op.add.map(label => ({add: jiraLabel(label)})), ...op.remove.map(label => ({remove: jiraLabel(label)}))]}}, field: 'labels', value: {add: op.add, remove: op.remove}};
        case 'duedate': return {method: 'PUT', route: `/rest/api/3/issue/${id(op.issueId)}`, body: {fields: {duedate: op.value === null ? null : isoDate(op.value)}}, field: 'due', value: op.value};
      }
    } else if (op.provider === 'trello') {
      switch (op.action) {
        case 'comment': return {method: 'POST', route: `/1/cards/${id(op.cardId)}/actions/comments`, body: {text: op.text}, field: 'comments', value: op.text};
        case 'attach-file': return {method: 'POST', route: `/1/cards/${id(op.cardId)}/attachments`, body: this.file(op.name, op.text), field: 'attachments', value: {name: op.name}};
        case 'attach-link': return {method: 'POST', route: `/1/cards/${id(op.cardId)}/attachments`, body: {name: op.name, url: op.url}, field: 'attachments', value: {name: op.name}};
        case 'create': return {method: 'POST', route: '/1/cards', body: {idList: op.listId, name: op.name, ...(op.description !== undefined ? {desc: op.description} : {}), ...(op.closed !== undefined ? {closed: op.closed} : {}), ...(op.sourceCardId !== undefined ? {idCardSource: id(op.sourceCardId), keepFromSource: 'all'} : {}), ...(op.isTemplate ? {isTemplate: true} : {})}, field: 'create', value: {name: op.name, description: op.description ?? null, closed: op.closed ?? false, ...(op.sourceCardId !== undefined ? {source: op.sourceCardId} : {})}};
        case 'custom-field': return {method: 'PUT', route: `/1/cards/${id(op.cardId)}/customField/${id(op.fieldId)}/item`, body: op.value, field: customField, value: op.value};
        case 'list': return {method: 'PUT', route: `/1/cards/${id(op.cardId)}`, body: {idList: op.listId}, field: 'status', value: op.listId};
        case 'name': case 'desc': case 'closed': return {method: 'PUT', route: `/1/cards/${id(op.cardId)}`, body: {[op.action]: op.value}, field: op.action === 'name' ? 'title' : op.action === 'desc' ? 'description' : 'archive', value: op.value};
        // These two named operations are the only HTTP DELETE routes.
        case 'remove-label': return {method: 'DELETE', route: `/1/cards/${id(op.cardId)}/idLabels/${id(op.childId)}`, field: 'labels', value: {remove: op.childId}};
        case 'remove-member': return {method: 'DELETE', route: `/1/cards/${id(op.cardId)}/idMembers/${id(op.childId)}`, field: 'members', value: {remove: op.childId}};
        case 'add-label': return {method: 'POST', route: `/1/cards/${id(op.cardId)}/idLabels`, body: {value: id(op.childId)}, field: 'labels', value: {add: op.childId}};
        case 'add-member': return {method: 'POST', route: `/1/cards/${id(op.cardId)}/idMembers`, body: {value: id(op.childId)}, field: 'members', value: {add: op.childId}};
        // Trello ignores a JSON null for due; an empty string clears it (seen live).
        case 'due': return {method: 'PUT', route: `/1/cards/${id(op.cardId)}`, body: {due: op.value === null ? '' : timestamp(op.value)}, field: 'due', value: op.value};
        case 'create-label': return {method: 'POST', route: '/1/labels', body: {idBoard: id(op.boardId), name: op.name, color: null}, field: 'board-label', value: {name: op.name}};
      }
    }
    throw new GateRefusal('Unsupported write operation');
  }

  private file(name: string, text: string): FormData {
    if (!/^[A-Za-z0-9_.-]+\.txt$/.test(name) || Buffer.byteLength(text) > 4096) throw new GateRefusal('Only tiny named text test attachments are supported');
    const body = new FormData();
    body.append('file', new Blob([text], {type: 'text/plain'}), name);
    return body;
  }

  private async perform<T>(operation: WriteOperation, context: WriteContext): Promise<WriteResult<T>> {
    this.store.assertLocked();
    // Capture values before awaiting any read, so a caller cannot change the target.
    const op = structuredClone(operation);
    let request = this.request(op);
    const http = this.transports[op.provider];
    if (!http) throw new GateRefusal(`${op.provider}: credentials unavailable`);
    if (this.deferring) {
      const paused = this.store.pauseReason(this.config.flow) ?? this.options.pauseReason?.();
      if (paused) throw new PausedRefusal(`Writes paused: ${paused}`);
      const pair = this.pairFor(op, context.pair);
      return this.defer({time: (this.options.now ?? Date.now)(), provider: op.provider, flow: this.config.flow, cycle: this.cycle, pair, field: request.field, oldValue: context.oldValue ?? null, newValue: request.value});
    }
    {
      // A create's named container can be refused without any request or wait.
      if (op.action === 'create') this.assertAllowed(op.provider, op.provider === 'jira' ? op.projectId : op.boardId);
      await http.reserve(mutationPermit, ['list', 'add-label', 'add-member', 'create-label'].includes(op.action) ? 3 : 2);
      const otherProvider = op.provider === 'jira' ? 'trello' : 'jira';
      const otherHttp = this.transports[otherProvider];
      // Reserve every needed provider before acquiring any scope evidence.
      if (otherHttp) await otherHttp.reserve(mutationPermit, context.commentIntent ? 2 : 1); // A comment copy also rereads its source.
      this.cardClosed = undefined;
      const observedOld = await this.scope(op, http);
      if (context.footerLink) {
        if (op.provider === 'jira' && op.action === 'description') op.value = appendAdf(observedOld as Adf | null, context.footerLink, context.footerAttachments, footerOptions(this.config));
        else if (op.provider === 'trello' && op.action === 'desc' && typeof observedOld === 'string') op.value = appendMarkdown(observedOld, context.footerLink, context.footerAttachments, footerOptions(this.config));
        else throw new GateRefusal('Footer context requires a readable description target');
      }
      request = this.request(op);
      if (context.footerLink) request.field = 'footer'; // Footer repairs have their own loop budget.
      if (context.adoption) {
        if (op.action !== 'desc' && op.action !== 'description') throw new GateRefusal('An adoption write replaces a footer only');
        request.field = 'footer';
      }
      if (context.quiet && op.provider === 'jira' && (context.adoption || context.footerLink || op.action === 'custom-field')) request.route += '?notifyUsers=false';
      // Only the issue edit route takes notifyUsers: a quiet assignment is sent as an edit of the assignee field.
      if (context.quiet && op.provider === 'jira' && op.action === 'assignee') {
        request.route = `/rest/api/3/issue/${id(op.issueId)}?notifyUsers=false`;
        request.body = {fields: {assignee: op.accountId === null ? null : {accountId: account(op.accountId)}}};
      }
      const pair = this.pairFor(op, context.pair);
      const storedPair = pair === undefined ? undefined : this.store.pair(pair);
      if (pair !== undefined && this.store.suspension(pair) && !(context.adoption && this.store.suspension(pair) === adoptionSuspension)) throw new GateRefusal('Pair is suspended; reactivate it first');
      if (context.adoption) {
        if (pair === undefined || this.store.suspension(pair) !== adoptionSuspension) throw new GateRefusal('An adoption write needs a pair waiting in its adoption suspension');
        const change = footerOnlyChange(op.provider, observedOld, (op as {value?: unknown}).value, footerOptions(this.config));
        if (change) throw new GateRefusal(change);
      }
      if (op.action === 'create-label') {
        if (!storedPair) throw new GateRefusal('A board label is created only for a pair');
        await this.scope({provider: 'trello', action: 'name', cardId: storedPair.card_id, value: ''}, http); // Fresh archive flag of the pair's card.
      }
      const intent = context.intent ? this.store.intents(this.config.flow).find(entry => entry.id === context.intent) : undefined;
      if (context.intent && (!intent || intent.destination !== op.provider || intent.origin_provider !== otherProvider)) throw new GateRefusal('Create intent does not match destination');
      if (context.commentIntent) {
        const comment = this.store.commentIntent(context.commentIntent);
        if (op.action !== 'comment' || !comment || comment.pair_id !== pair || comment.origin_provider !== otherProvider || comment.status !== 'pending') throw new GateRefusal('Comment intent does not match the pending copy');
        const payload = JSON.parse(comment.payload) as {adf: Adf; markdown: string; source?: string};
        if (stable(op.provider === 'jira' ? op.body : op.text) !== stable(op.provider === 'jira' ? payload.adf : payload.markdown)) throw new GateRefusal('Comment payload differs from the durable intent');
        if (typeof payload.source !== 'string') throw new GateRefusal('Pending comment copy was not built from a checked source');
      }
      const otherId = storedPair ? (otherProvider === 'jira' ? storedPair.issue_id : storedPair.card_id) : intent?.origin_id;
      if (otherId) {
        if (!otherHttp) throw new GateRefusal('Counterpart credentials required to verify holds');
        await this.scope(otherProvider === 'jira' ? {provider: 'jira', action: 'summary', issueId: otherId, value: ''} : {provider: 'trello', action: 'name', cardId: otherId, value: ''}, otherHttp, !!intent);
      }
      if (context.commentIntent) {
        // A fresh read of the source: a copy is sent only while its source is unrestricted, on the paired record and unchanged.
        const comment = this.store.commentIntent(context.commentIntent)!, built = (JSON.parse(comment.payload) as {source: string}).source;
        if (!otherHttp || !otherId) throw new GateRefusal('Comment copy needs its paired source record');
        let body: unknown;
        if (otherProvider === 'jira') {
          const source = await otherHttp.scopeRead<{visibility?: unknown; jsdPublic?: boolean; body?: unknown}>(mutationPermit, `/rest/api/3/issue/${id(otherId)}/comment/${id(comment.origin_id)}`);
          if (source.visibility || source.jsdPublic === false) throw new GateRefusal('Restricted Jira comment cannot be copied');
          body = source.body;
        } else {
          const source = await otherHttp.scopeRead<{type?: string; data?: {text?: unknown; card?: {id?: string}}}>(mutationPermit, `/1/actions/${id(comment.origin_id)}?fields=type,data&memberCreator=false`);
          if (source.type !== 'commentCard' || source.data?.card?.id !== otherId) throw new GateRefusal('Source is not a comment on the paired card');
          body = source.data.text;
        }
        if (body === undefined || commentSource(body) !== built) throw new GateRefusal('Source comment changed since the copy was prepared; rebuilt next cycle');
      }
      if (pair !== undefined && op.action !== 'create') {
        // Fresh evidence decides: an archived card stops the pair, a changed target means decide again.
        if (this.cardClosed && !(context.archive && op.provider === 'jira' && op.action === 'transition')) throw new GateRefusal('Archived card: updates of this pair stopped');
        if (!('expected' in context)) throw new GateRefusal('A pair field write must name the value it planned against');
        if (stable(observedOld) !== stable(context.expected)) throw new GateRefusal('Stale plan: the target changed since the cycle read; decide again next cycle');
      } else if ('expected' in context && op.action !== 'create' && stable(observedOld) !== stable(context.expected)) {
        // An unpaired write (a copy's inherited footer) is also checked against the value it planned against.
        throw new GateRefusal('Stale plan: the target changed since the cycle read; decide again next cycle');
      }
      // The per field breaker counts each label on its own: many labels pair without a pause, one flapping label still pauses.
      const breakerKey = op.action === 'label-update' ? `labels:${[...op.add, ...op.remove].sort().join(',')}`
        : op.action === 'add-label' || op.action === 'remove-label' ? `labels:${op.childId}` : op.action === 'create-label' ? `labels:new:${op.name}` : request.field;
      this.checks(pair, breakerKey); // Allowlist, pause, dry run, then loop breaker.
      const now = this.options.now ?? Date.now;
      const entry = {time: now(), provider: op.provider, flow: this.config.flow, cycle: this.cycle, pair, field: request.field, oldValue: observedOld === undefined ? context.oldValue ?? null : observedOld, newValue: request.value, ...(breakerKey !== request.field ? {breakerKey} : {})};
      if (this.config.dryRun) {
        this.store.logWrite({...entry, status: null, outcome: 'dry-run'});
        this.options.log?.(`Dry run: ${op.provider} ${op.action}, field ${request.field}, pair ${pair ?? 'none'}`);
        return {sent: false, reason: 'dry-run'};
      }
      let response: Response;
      let dispatched = false;
      try {
        // The provider can still move or edit a record between this read and write.
        response = await http.dispatch(mutationPermit, request.method, request.route, request.body, () => {
          // Pause can be changed by another CLI while waiting for a rate slot.
          this.checks(pair, breakerKey);
          if (context.commentIntent) this.store.setCommentStatus(context.commentIntent, 'submitted');
          if (context.intent) this.store.setIntentStatus(context.intent, 'submitted');
          this.writesInCycle++;
          if (this.writesInCycle >= writesPerCycle) this.capped();
          dispatched = true;
          entry.time = now();
        });
      } catch (error) {
        if (!dispatched && error instanceof ProviderError && error.status === 429) return {sent: false, reason: 'retry-later', status: 429};
        if (dispatched) this.store.logWrite({...entry, status: null, outcome: 'unknown'});
        throw error;
      }
      this.store.logWrite({...entry, status: response.status, outcome: response.ok ? 'applied' : 'rejected'});
      if (response.status === 429) {
        if (context.commentIntent) this.store.setCommentStatus(context.commentIntent, 'pending');
        if (context.intent) this.store.setIntentStatus(context.intent, 'pending'); // Explicit rejection, not an unknown create outcome.
        await response.body?.cancel(); return {sent: false, reason: 'retry-later', status: 429};
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new ProviderError(op.provider, response.status, 'provider rejected write');
      }
      return {sent: true, value: await http.decode<T>(response)};
    }
  }
}
