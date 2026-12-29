import type { SyncConfig } from '../config.ts';
import type { WriteContext, WriteGate, WriteResult } from '../gate.ts';
import { Http } from '../http.ts';

export interface TrelloList { id: string; idBoard: string; name: string; closed: boolean; pos: number }
export interface TrelloLabel { id: string; idBoard?: string; name: string; color: string | null }
export interface TrelloCustomField { id: string; idModel: string; name: string; type: 'text' | 'number' | 'date' | 'checkbox' | 'list'; options?: {id: string; value: {text: string}}[] }
export interface TrelloCustomItem { idCustomField: string; idValue?: string; value?: {text?: string; number?: string; date?: string; checked?: string} }
export interface TrelloMember { id: string; fullName: string }
export interface TrelloAttachment { id: string; name: string; url: string; isUpload: boolean }
export interface TrelloComment {id: string; date: string; memberCreator: TrelloMember; data: {text: string; card: {id: string}}}
export interface TrelloCard {
  id: string; idBoard: string; idList: string; name: string; desc: string; shortLink: string;
  closed: boolean; dateLastActivity: string; url: string;
  customFieldItems?: TrelloCustomItem[];
  attachments?: TrelloAttachment[]; idMembers?: string[]; labels?: TrelloLabel[]; due?: string | null; isTemplate?: boolean;
  [field: string]: unknown;
}
export interface CardCreation { date: string; boardId: string; type?: string | null; sourceId?: string | null; memberId?: string | null }
export class TrelloClient {
  constructor(private readonly config: SyncConfig, private readonly http: Http, private readonly gate: WriteGate) {}
  get clockOffsetMs(): number | undefined { return this.http.clockOffsetMs; }
  providerNow(): number | undefined { return this.http.providerNow(); }
  async identity(): Promise<string> {
    const member = await this.http.read<{fullName: string}>('/1/members/me?fields=fullName');
    if (!member.fullName) throw new Error('Trello identity has no display name');
    return member.fullName;
  }
  async account(): Promise<TrelloMember> {
    const {id, fullName} = await this.http.read<TrelloMember>('/1/members/me?fields=fullName');
    return {id, fullName};
  }
  async members(): Promise<TrelloMember[]> {
    return (await this.http.read<TrelloMember[]>(`/1/boards/${this.config.trello.boardId}/members?fields=fullName`)).map(({id, fullName}) => ({id, fullName}));
  }
  labels(): Promise<TrelloLabel[]> {
    return this.http.read(`/1/boards/${this.config.trello.boardId}/labels?fields=name,color,idBoard&limit=1000`);
  }
  customFields(): Promise<TrelloCustomField[]> { return this.http.read(`/1/boards/${this.config.trello.boardId}/customFields`); }
  board(): Promise<{id: string; name: string; shortLink: string; closed: boolean}> {
    return this.http.read(`/1/boards/${this.config.trello.boardShortLink}?fields=name,shortLink,closed`);
  }
  lists(): Promise<TrelloList[]> {
    return this.http.read(`/1/boards/${this.config.trello.boardId}/lists?filter=all&fields=name,closed,pos,idBoard`);
  }
  cards(): Promise<TrelloCard[]> {
    return this.http.read(`/1/boards/${this.config.trello.boardId}/cards?filter=all&fields=idBoard,idList,name,desc,closed,dateLastActivity,url,shortLink,idMembers,labels,due,isTemplate&customFieldItems=true&attachments=true&attachment_fields=id,name,url,isUpload`);
  }
  card(cardId: string): Promise<TrelloCard> {
    return this.http.read(`/1/cards/${encodeURIComponent(cardId)}?fields=idBoard,idList,name,desc,closed,dateLastActivity,url,shortLink,idMembers,labels,due,isTemplate&customFieldItems=true&attachments=true&attachment_fields=id,name,url,isUpload`);
  }
  /** One board action page per cycle. A full page is drained backwards over later cycles. */
  commentActions(since: string, before?: string): Promise<TrelloComment[]> {
    const query = new URLSearchParams({filter: 'commentCard', since, limit: '1000', ...(before ? {before} : {})});
    return this.http.read(`/1/boards/${this.config.trello.boardId}/actions?${query}`);
  }
  async comments(cardId: string, since?: string): Promise<TrelloComment[]> {
    const result: TrelloComment[] = [];
    let before: string | undefined;
    while (true) {
      const query = new URLSearchParams({filter: 'commentCard', limit: '1000', ...(since ? {since} : {}), ...(before ? {before} : {})});
      const page = await this.http.read<TrelloComment[]>(`/1/cards/${encodeURIComponent(cardId)}/actions?${query}`);
      result.push(...page);
      if (page.length < 1000) return result;
      const next = page.at(-1)!.id;
      if (next === before) throw new Error('Trello comment page did not advance');
      before = next;
    }
  }
  /** One comment action, read fresh before its first copy is sent; type and card are checked by the caller. */
  commentAction(actionId: string): Promise<TrelloComment & {type?: string}> { return this.http.read(`/1/actions/${encodeURIComponent(actionId)}?fields=type,date,data,idMemberCreator&memberCreator=true&memberCreator_fields=fullName`); }
  addComment(cardId: string, text: string, context?: WriteContext): Promise<WriteResult<TrelloComment>> { return this.gate.execute({provider: 'trello', action: 'comment', cardId, text}, context); }
  attachFile(cardId: string, name: string, text: string): Promise<WriteResult<TrelloAttachment>> { return this.gate.execute({provider: 'trello', action: 'attach-file', cardId, name, text}); }
  attachLink(cardId: string, name: string, url: string): Promise<WriteResult<TrelloAttachment>> { return this.gate.execute({provider: 'trello', action: 'attach-link', cardId, name, url}); }
  /**
   * The card's own creation action. A copy, and a card made from a template, carry copyCard with the source card;
   * a card sent to the board's e-mail address carries emailCard, one made from a checklist item
   * convertToCardFromCheckItem. Trello returns only the types named here, by their full names.
   */
  async creation(cardId: string): Promise<CardCreation | undefined> {
    const actions = await this.http.read<{type?: string; idMemberCreator?: string; date: string; data: {board?: {id: string}; cardSource?: {id?: string}}}[]>(`/1/cards/${encodeURIComponent(cardId)}/actions?filter=createCard,copyCard,convertToCardFromCheckItem,emailCard&limit=1000`);
    const action = actions.at(-1);
    return action?.data.board ? {date: action.date, boardId: action.data.board.id, type: action.type ?? null, sourceId: action.data.cardSource?.id ?? null, memberId: action.idMemberCreator ?? null} : undefined;
  }
  create(name: string, listId: string, description?: string, context?: WriteContext, closed?: boolean, isTemplate?: boolean): Promise<WriteResult<TrelloCard>> {
    return this.gate.execute({provider: 'trello', action: 'create', boardId: this.config.trello.boardId, listId, name, description, closed, ...(isTemplate ? {isTemplate} : {})}, context);
  }
  /** A copy of a card with everything kept (live tests only). */
  copy(sourceCardId: string, listId: string, name: string): Promise<WriteResult<TrelloCard>> {
    return this.gate.execute({provider: 'trello', action: 'create', boardId: this.config.trello.boardId, listId, name, sourceCardId});
  }
  setCustomField(cardId: string, fieldId: string, value: unknown, context?: WriteContext): Promise<WriteResult<unknown>> { return this.gate.execute({provider: 'trello', action: 'custom-field', cardId, fieldId, value}, context); }
  setDescription(cardId: string, value: string, context?: WriteContext): Promise<WriteResult<TrelloCard>> { return this.gate.execute({provider: 'trello', action: 'desc', cardId, value}, context); }
  move(cardId: string, listId: string, context?: WriteContext): Promise<WriteResult<TrelloCard>> { return this.gate.execute({provider: 'trello', action: 'list', cardId, listId}, context); }
  archive(cardId: string, context?: WriteContext): Promise<WriteResult<TrelloCard>> {
    return this.gate.execute({provider: 'trello', action: 'closed', cardId, value: true}, context);
  }
  setName(cardId: string, value: string, context?: WriteContext): Promise<WriteResult<TrelloCard>> {
    return this.gate.execute({provider: 'trello', action: 'name', cardId, value}, context);
  }
  addMember(cardId: string, memberId: string, context?: WriteContext): Promise<WriteResult<unknown>> { return this.gate.execute({provider: 'trello', action: 'add-member', cardId, childId: memberId}, context); }
  addLabel(cardId: string, labelId: string, context?: WriteContext): Promise<WriteResult<unknown>> { return this.gate.execute({provider: 'trello', action: 'add-label', cardId, childId: labelId}, context); }
  setDue(cardId: string, value: string | null, context?: WriteContext): Promise<WriteResult<TrelloCard>> { return this.gate.execute({provider: 'trello', action: 'due', cardId, value}, context); }
  /** A board label without colour; only when createMissingBoardLabels is on. */
  createLabel(name: string, context?: WriteContext): Promise<WriteResult<TrelloLabel>> { return this.gate.execute({provider: 'trello', action: 'create-label', boardId: this.config.trello.boardId, name}, context); }
  removeLabel(cardId: string, labelId: string, context?: WriteContext): Promise<WriteResult<unknown>> {
    return this.gate.execute({provider: 'trello', action: 'remove-label', cardId, childId: labelId}, context);
  }
  removeMember(cardId: string, memberId: string, context?: WriteContext): Promise<WriteResult<unknown>> {
    return this.gate.execute({provider: 'trello', action: 'remove-member', cardId, childId: memberId}, context);
  }
}
