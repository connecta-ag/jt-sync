// VS2 host actions as asynchronous jobs: the request returns 202 with a job id at once (nginx's 60 s read timeout
// never applies), the job talks to the root helper (host-ui-action.sh through jt-sync-ui-action.socket) and keeps
// its redacted output in memory. One running job per flow; the last 100 jobs are kept.
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { redactText } from '../../sync/redact.ts';
import type { Job, JobAction } from './api-types.ts';

/** update-config carries the complete validated config.json as one JSON string (never logged, never kept in the job). */
export interface ActionRequest {
  action: JobAction; flow: string; operator: string; pairId?: number; configJson?: string;
  /** VS4 onboarding (host-ui-action.sh prepare-dry-run and activate-flow). */
  label?: string; credentialSource?: string; rule?: string; archived?: string; planSha256?: string; priorSyncOffConfirmed?: boolean;
  /**
   * VS5 set-credentials (flow: "shared" or a flow) and use-shared-credentials. The values travel on
   * this request line only: never logged, never kept in the job.
   */
  provider?: 'jira' | 'trello'; providers?: ('jira' | 'trello')[]; email?: string; apiKey?: string; apiToken?: string;
}
/** host-ui-action.sh reads one request line of at most 256 KiB (nginx client_max_body_size 256k). */
export const MAX_ACTION_LINE = 256 * 1024;
/**
 * Sends one request line and passes every received chunk to onData; resolves when the helper closes the
 * connection. Production: the Unix socket; tests and pnpm ui:dev inject their own.
 */
export type ActionTransport = (request: ActionRequest, onData: (chunk: string) => void) => Promise<void>;

export const DEFAULT_ACTION_SOCKET = '/run/jt-sync-ui-action/action.sock';
const IDLE_TIMEOUT_MS = 20 * 60_000;

export function socketTransport(path: string): ActionTransport {
  return (request, onData) => new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.setEncoding('utf8');
    socket.setTimeout(IDLE_TIMEOUT_MS, () => socket.destroy(new Error('No answer from the action helper within 20 minutes')));
    // The request line, then end of input: the helper reads one line and answers on the same connection.
    socket.on('connect', () => socket.end(JSON.stringify(request) + '\n'));
    socket.on('data', onData);
    socket.on('error', error => reject(new Error((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ECONNREFUSED'
      ? 'The action helper is not available (jt-sync-ui-action.socket not running)' : error.message)));
    socket.on('close', () => resolve());
  });
}

export class JobConflict extends Error { constructor(readonly jobId: string) { super('Another job for this flow (or a shared credentials update) is still running'); } }

const MAX_JOBS = 100, MAX_LINES = 2000, MAX_LINE = 2000;

export class JobStore {
  private readonly jobs = new Map<string, Job>();
  constructor(private readonly transport: ActionTransport, private readonly log?: (line: string) => void) {}

  /** Starts a job, or throws JobConflict while another job of the flow (or a shared fan-out) runs. */
  start(request: Omit<ActionRequest, 'operator'> & {operator: string | null}): Job {
    const running = [...this.jobs.values()].find(job => job.status === 'running' && (job.flow === request.flow || job.flow === 'shared' || request.flow === 'shared'));
    if (running) throw new JobConflict(running.id);
    const job: Job = {id: randomUUID(), flow: request.flow, action: request.action, pairId: request.pairId ?? null, operator: request.operator,
      startedAt: new Date().toISOString(), finishedAt: null, status: 'running', logs: [], exitCode: null, error: null};
    this.jobs.set(job.id, job);
    this.prune();
    this.log?.(`job ${job.id}: ${job.action} ${job.flow}${job.pairId ? ` pair ${job.pairId}` : ''} by ${job.operator ?? 'unknown'}`);
    const {operator: _, ...rest} = request;
    void this.run(job, {...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) as Omit<ActionRequest, 'operator'>, operator: request.operator ?? 'unknown'});
    return job;
  }

  private async run(job: Job, request: ActionRequest): Promise<void> {
    let buffer = '';
    // The helper's result is held until the transport settles, then applied with finishedAt in one step: a socket
    // error during teardown never overwrites a received result, and no status is exposed without finishedAt.
    let done: {status: 'succeeded' | 'failed'; exitCode: number | null; error: string | null} | null = null;
    const line = (raw: string) => {
      if (!raw.trim()) return;
      let message: {type?: unknown; line?: unknown; ok?: unknown; exitCode?: unknown; message?: unknown};
      try { message = JSON.parse(raw); } catch { message = {type: 'log', line: raw}; }
      if (message.type === 'done') {
        const ok = message.ok === true;
        done = {status: ok ? 'succeeded' : 'failed', exitCode: typeof message.exitCode === 'number' ? message.exitCode : null,
          error: ok ? null : redactText(String(message.message ?? 'Failed')).slice(0, MAX_LINE)};
        if (typeof message.message === 'string' && message.message) this.push(job, message.message);
      } else if (message.type === 'log') this.push(job, String(message.line ?? ''));
    };
    let failure: string | null = null;
    try {
      await this.transport(request, chunk => {
        buffer += chunk;
        let at: number;
        while ((at = buffer.indexOf('\n')) >= 0) { line(buffer.slice(0, at)); buffer = buffer.slice(at + 1); }
        if (buffer.length > 64 * 1024) { line(buffer); buffer = ''; }
      });
      line(buffer);
      if (!done) failure = 'The action helper closed the connection without a result';
    } catch (error) {
      if (!done) failure = redactText(error instanceof Error ? error.message : String(error)).slice(0, MAX_LINE);
    }
    const result: {status: 'succeeded' | 'failed'; exitCode: number | null; error: string | null} = done ?? {status: 'failed', exitCode: null, error: failure};
    Object.assign(job, {status: result.status, exitCode: result.exitCode, error: result.error, finishedAt: new Date().toISOString()});
    this.log?.(`job ${job.id}: ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ''}`);
    this.prune();
  }

  /** Drops the oldest finished jobs beyond the last 100; running jobs stay. */
  private prune(): void {
    for (const id of [...this.jobs.keys()].slice(0, Math.max(0, this.jobs.size - MAX_JOBS))) if (this.jobs.get(id)!.status !== 'running') this.jobs.delete(id);
  }

  private push(job: Job, text: string): void {
    if (job.logs.length >= MAX_LINES) { if (job.logs.length === MAX_LINES) job.logs.push('… further output dropped'); return; }
    const clean = redactText(text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ''));
    job.logs.push(clean.length > MAX_LINE ? clean.slice(0, MAX_LINE - 1) + '…' : clean);
  }

  get(id: string): Job | undefined { return this.jobs.get(id); }
  /** Newest first. */
  list(flow: string | null, limit: number): Job[] {
    return [...this.jobs.values()].reverse().filter(job => !flow || job.flow === flow).slice(0, limit);
  }
}
