import type { JiraFieldSchema, SyncConfig } from '../config.ts';
import type { WriteContext, WriteGate, WriteResult } from '../gate.ts';
import { Http } from '../http.ts';
import type { Adf } from '../footer.ts';

export interface JiraAttachment {id: string; filename: string}
export interface JiraComment {id: string; created: string; body: Adf; author: JiraUser; visibility?: {type: string; value: string} | null; jsdPublic?: boolean}
export interface JiraIssue {
  id: string; key: string;
  fields: {
    project: {id: string}; security: unknown | null; summary: string; updated: string; created: string; description: Adf | null;
    labels?: string[]; status: {id: string; name: string; statusCategory: {key: string}};
    attachment?: JiraAttachment[]; assignee?: JiraUser | null; duedate?: string | null; creator?: JiraUser | null;
    issuelinks?: {type?: {name?: string; outward?: string}; outwardIssue?: {id: string}; inwardIssue?: {id: string}}[];
    [field: string]: unknown;
  };
}
export interface JiraField { id: string; name: string; schema: JiraFieldSchema; allowedValues?: {id?: string; name?: string; value?: string}[]; operations?: string[]; required?: boolean; defaultValue?: {id?: string} }
export interface JiraUser { accountId: string; displayName: string; accountType?: string; active?: boolean }
export interface JiraTransition { id: string; name: string; to: {id: string; name: string; statusCategory: {key: string}} }
export class JiraClient {
  constructor(private readonly config: SyncConfig, private readonly http: Http, private readonly gate: WriteGate) {}
  get clockOffsetMs(): number | undefined { return this.http.clockOffsetMs; }
  providerNow(): number | undefined { return this.http.providerNow(); }
  async identity(): Promise<string> {
    const value = await this.http.read<{displayName: string}>('/rest/api/3/myself');
    if (!value.displayName) throw new Error('Jira identity has no display name');
    return value.displayName;
  }
  /** The token owner's account id and name, for the user map proposal. */
  async account(): Promise<JiraUser> {
    const {accountId, displayName} = await this.http.read<JiraUser>('/rest/api/3/myself');
    return {accountId, displayName};
  }
  /** Active people who can be assigned in the project; e-mail addresses are dropped here. */
  async assignable(): Promise<JiraUser[]> {
    const result: JiraUser[] = [];
    for (let start = 0; ; start += 100) {
      const page = await this.http.read<JiraUser[]>(`/rest/api/3/user/assignable/search?project=${encodeURIComponent(this.config.jira.projectKey)}&startAt=${start}&maxResults=100`);
      result.push(...page.filter(user => user.accountType === 'atlassian' && user.active !== false).map(({accountId, displayName}) => ({accountId, displayName})));
      if (page.length < 100) return result;
    }
  }
  project(): Promise<{id: string; key: string; issueTypes: {id: string; name: string}[]}> {
    return this.http.read(`/rest/api/3/project/${encodeURIComponent(this.config.jira.projectKey)}`);
  }
  /** Fields available when creating the configured issue type, including its allowed options. */
  async availableFields(): Promise<JiraField[]> {
    const fields: JiraField[] = [];
    for (let startAt = 0; ; ) {
      const page = await this.http.read<{fields: (Omit<JiraField, 'id'> & {fieldId: string})[]; total: number; maxResults: number}>(`/rest/api/3/issue/createmeta/${this.config.jira.projectId}/issuetypes/${this.config.jira.issueType.id}?startAt=${startAt}&maxResults=100`);
      fields.push(...page.fields.map(({fieldId, name, schema, allowedValues, operations, required, defaultValue}) => ({id: fieldId, name, schema, allowedValues, operations, required, defaultValue})));
      startAt += page.fields.length;
      if (!page.fields.length || startAt >= page.total) return fields;
    }
  }
  async editableFields(issueId: string): Promise<Record<string, JiraField>> {
    return (await this.http.read<{fields: Record<string, JiraField>}>(`/rest/api/3/issue/${encodeURIComponent(issueId)}/editmeta`)).fields;
  }
  private fieldNames(): string { return [...new Set(['project', 'security', 'summary', 'updated', 'created', 'description', 'status', 'labels', 'assignee', 'duedate', 'attachment', 'creator', 'issuelinks', ...(this.config.customFields ?? []).map(m => m.jiraFieldId)])].join(','); }
  issue(issueId: string): Promise<JiraIssue> {
    return this.http.read(`/rest/api/3/issue/${encodeURIComponent(issueId)}?fields=${this.fieldNames()}`);
  }
  async issues(since?: string, options: {newestOnly?: boolean} = {}): Promise<JiraIssue[]> {
    const result: JiraIssue[] = [];
    let token: string | undefined;
    // Relative JQL avoids depending on the account's configured time zone. It is fixed once:
    // Jira rejects a page token (HTTP 400) when the JQL of a later page differs, as at a minute boundary.
    const minutes = since ? Math.max(2, Math.ceil((Date.now() - Date.parse(since)) / 60_000) + 2) : undefined;
    if (minutes !== undefined && !Number.isFinite(minutes)) throw new Error('Invalid Jira polling cursor');
    const jql = `project = ${this.config.jira.projectId}${minutes === undefined ? '' : ` AND updated >= -${minutes}m`} ORDER BY ${options.newestOnly ? 'key DESC' : 'updated ASC'}`;
    do {
      const query = new URLSearchParams({jql, maxResults: options.newestOnly ? '1' : '100', fields: this.fieldNames()});
      if (token) query.set('nextPageToken', token);
      const page = await this.http.read<{issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean}>(`/rest/api/3/search/jql?${query}`);
      result.push(...page.issues);
      if (options.newestOnly) return result;
      token = page.isLast ? undefined : page.nextPageToken;
    } while (token);
    return result;
  }
  /** Indexed project issues by key, newest first, independent of update time; stops at the first one `keep` rejects. */
  async newestIssues(keep: (issue: JiraIssue) => boolean, pageSize = 20): Promise<JiraIssue[]> {
    const result: JiraIssue[] = [];
    let token: string | undefined;
    do {
      const query = new URLSearchParams({jql: `project = ${this.config.jira.projectId} ORDER BY key DESC`, maxResults: String(pageSize), fields: this.fieldNames()});
      if (token) query.set('nextPageToken', token);
      const page = await this.http.read<{issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean}>(`/rest/api/3/search/jql?${query}`);
      const kept = page.issues.filter(keep);
      result.push(...kept);
      token = kept.length === page.issues.length && !page.isLast ? page.nextPageToken : undefined;
    } while (token);
    return result;
  }
  /** One search for the given issues of the project instead of one read per pair. */
  async issuesById(ids: string[]): Promise<JiraIssue[]> {
    const result: JiraIssue[] = [];
    for (let start = 0; start < ids.length; start += 50) {
      const chunk = ids.slice(start, start + 50);
      if (!chunk.every(id => /^\d+$/.test(id))) throw new Error('Invalid Jira issue id');
      let token: string | undefined;
      do {
        const query = new URLSearchParams({jql: `project = ${this.config.jira.projectId} AND id in (${chunk.join(',')})`, maxResults: '100', fields: this.fieldNames()});
        // Jira expects repeated parameters, not a comma-separated array. Keep the
        // same reconciliation set on every page of this chunk's query.
        for (const id of chunk) query.append('reconcileIssues', id);
        if (token) query.set('nextPageToken', token);
        const page = await this.http.read<{issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean}>(`/rest/api/3/search/jql?${query}`);
        result.push(...page.issues);
        token = page.isLast ? undefined : page.nextPageToken;
      } while (token);
    }
    return result;
  }
  async comments(issueId: string): Promise<JiraComment[]> {
    const result: JiraComment[] = [];
    for (let startAt = 0; ; ) {
      const page = await this.http.read<{comments: JiraComment[]; total: number}>(`/rest/api/3/issue/${encodeURIComponent(issueId)}/comment?startAt=${startAt}&maxResults=100&orderBy=created`);
      result.push(...page.comments);
      startAt += page.comments.length;
      if (startAt >= page.total) return result;
      if (!page.comments.length) throw new Error('Jira comment page did not advance');
    }
  }
  /** One comment, read fresh before its first copy is sent. */
  comment(issueId: string, commentId: string): Promise<JiraComment> { return this.http.read(`/rest/api/3/issue/${encodeURIComponent(issueId)}/comment/${encodeURIComponent(commentId)}`); }
  addComment(issueId: string, body: Adf, context?: WriteContext, visibility?: {type: 'role' | 'group'; value: string}): Promise<WriteResult<JiraComment>> { return this.gate.execute({provider: 'jira', action: 'comment', issueId, body, visibility}, context); }
  attachFile(issueId: string, name: string, text: string): Promise<WriteResult<JiraAttachment[]>> { return this.gate.execute({provider: 'jira', action: 'attach-file', issueId, name, text}); }
  roles(): Promise<Record<string, string>> { return this.http.read(`/rest/api/3/project/${this.config.jira.projectId}/role`); }
  async statuses(): Promise<{id: string; name: string; statusCategory: {key: string}}[]> {
    const types = await this.http.read<{id: string; statuses: {id: string; name: string; statusCategory: {key: string}}[]}[]>(`/rest/api/3/project/${encodeURIComponent(this.config.jira.projectKey)}/statuses`);
    return types.find(type => type.id === this.config.jira.issueType.id)?.statuses ?? [];
  }
  async transitions(issueId: string): Promise<JiraTransition[]> {
    const value = await this.http.read<{transitions: JiraTransition[]}>(`/rest/api/3/issue/${encodeURIComponent(issueId)}/transitions`);
    return value.transitions;
  }
  create(summary: string, labels: string[] = [], description?: Adf, context?: WriteContext): Promise<WriteResult<{id: string; key: string}>> {
    return this.gate.execute({provider: 'jira', action: 'create', projectId: this.config.jira.projectId, summary, labels, description}, context);
  }
  setCustomField(issueId: string, fieldId: string, value: unknown, context?: WriteContext): Promise<WriteResult<void>> { return this.gate.execute({provider: 'jira', action: 'custom-field', issueId, fieldId, value}, context); }
  setDescription(issueId: string, value: Adf, context?: WriteContext): Promise<WriteResult<void>> { return this.gate.execute({provider: 'jira', action: 'description', issueId, value}, context); }
  setLabels(issueId: string, value: string[], context?: WriteContext): Promise<WriteResult<void>> { return this.gate.execute({provider: 'jira', action: 'labels', issueId, value}, context); }
  setAssignee(issueId: string, accountId: string | null, context?: WriteContext): Promise<WriteResult<void>> { return this.gate.execute({provider: 'jira', action: 'assignee', issueId, accountId}, context); }
  /** Adds and removes single labels; never replaces the whole set. */
  updateLabels(issueId: string, add: string[], remove: string[], context?: WriteContext): Promise<WriteResult<void>> { return this.gate.execute({provider: 'jira', action: 'label-update', issueId, add, remove}, context); }
  setDueDate(issueId: string, value: string | null, context?: WriteContext): Promise<WriteResult<void>> { return this.gate.execute({provider: 'jira', action: 'duedate', issueId, value}, context); }
  setSummary(issueId: string, value: string, context?: WriteContext): Promise<WriteResult<void>> {
    return this.gate.execute({provider: 'jira', action: 'summary', issueId, value}, context);
  }
  transition(issueId: string, transitionId: string, context?: WriteContext): Promise<WriteResult<void>> {
    return this.gate.execute({provider: 'jira', action: 'transition', issueId, transitionId}, context);
  }
  url(key: string): string { return `${this.config.jira.site}/browse/${encodeURIComponent(key)}`; }
}
