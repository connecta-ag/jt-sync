// Built-in process supervisor (supervisor mode, the default without systemd): the UI server runs one engine child per
// enabled flow (node <engine bundle> run --config <flow>/config.json), restarts it after an unexpected exit, stops it
// cleanly, and answers every host action of the web UI in-process with the NDJSON protocol of the systemd action
// helper. One action at a time (an in-process mutex, as the host lock in systemd mode). Engine work that writes to
// Jira or Trello or needs the provider clients (adopt-plan, adopt-apply, reactivate, backup) runs through the engine
// CLI as a child process, so the UI bundle keeps no provider write path. Credential values are written to 0600 files
// only: never logged, never an argument, never kept.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { normalizeJiraSite, parseApprovedFlows, validateConfig, validJiraSite, type ApprovedFlow, type ApprovedFlowRegistryEntry } from '../../sync/config.ts';
import { redactText } from '../../sync/redact.ts';
import type { ProviderName, ServiceState } from './api-types.ts';
import { credentialValueOk, PROVIDERS } from './credentials.ts';
import { CREDENTIAL_FILES, CREDENTIAL_NAMES, fingerprintOf, readCredentialFile } from './fingerprint.ts';
import { adoptionState, discoverFlows, isFlowBreaker, validFlowName, type UnitStates } from './flows.ts';
import type { ActionRequest, ActionTransport } from './jobs.ts';
import { adoptablePairCount, sha256, stateUse } from './onboarding.ts';

export interface SupervisorOptions {
  /** <dataDir>/config: instance.json, approved-flows.json, enabled-flows.json, shared/, flows/<flow>/. */
  etcDir: string;
  /** <dataDir>/state: <flow>.sqlite, adoption/<flow>/, backups/. */
  stateDir: string;
  /** Node arguments in front of an engine command: the engine bundle (tests: a fake engine). */
  engine: string[];
  log?: (line: string) => void;
  /** The environment the children's minimal environment is taken from (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** SIGTERM to SIGKILL (default 15 s). */
  stopTimeoutMs?: number;
  /** Restart delays after the 1st, 2nd, 3rd and later unexpected exits (default 5, 15, 30, 60 s). */
  backoffMs?: number[];
  /** More unexpected exits than crashLimit within crashWindowMs mark the flow failed (default 5 in 10 minutes). */
  crashLimit?: number;
  crashWindowMs?: number;
  /** How long start waits for a completed cycle (default 120 s) and how often it reads the state (default 2 s). */
  cycleWaitMs?: number;
  cyclePollMs?: number;
  /** Delay between the enabled flows started at boot (default 1 s). */
  staggerMs?: number;
  /** Backup interval (default 24 h) and runner (default: engine backup command). */
  backupIntervalMs?: number;
  backupRunner?: (flow: string, configFile: string, dir: string) => Promise<void>;
}

/** A refused or failed action: its exit code and message end the job (done line). */
class ActionFailure extends Error { constructor(readonly exitCode: number, message: string) { super(message); } }
const refused = (message: string): never => { throw new ActionFailure(2, `refused: ${message}`); };

interface Managed {
  child?: ChildProcess; exited?: Promise<void>; stopping: boolean;
  /** inactive, active (running or waiting for its restart) or failed (too many unexpected exits). */
  state: ServiceState; crashes: number[]; timer?: NodeJS.Timeout;
}
type Out = (line: string) => void;

const SHARED = 'shared';
const UNIT = /^jt-sync-engine@([a-z0-9][a-z0-9-]{0,31})\.service$/;
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const suffix = () => [...randomBytes(6)].map(byte => ALNUM[byte % ALNUM.length]).join('');
const stamp = (date = new Date()) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const oneLine = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
/** Error texts without host paths (file system errors name them). */
const scrub = (error: unknown) => redactText((error instanceof Error ? error.message : String(error)).replace(/\/[^\s'"]+/g, '[path]')).slice(0, 300);
/** Child environment: what Node and the engine need, never the UI server's own secrets (admin password). */
const CHILD_ENV = ['PATH', 'HOME', 'TZ', 'LANG', 'LC_ALL', 'TMPDIR', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'];

function isLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}
/** Refuses a symbolic link anywhere the supervisor writes or reads credentials. */
function noLink(path: string): void { if (isLink(path)) refused('symbolic links are not allowed in the data directory'); }
function ensureDir(dir: string): void {
  noLink(dir);
  mkdirSync(dir, {recursive: true, mode: 0o700});
  if (!lstatSync(dir).isDirectory()) refused('expected a directory in the data directory');
}
/** A temporary 0600 sibling, then a rename: a failure never leaves a truncated file. */
function writePrivate(file: string, content: string | Buffer): void {
  noLink(file);
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try { writeFileSync(temp, content, {mode: 0o600, flag: 'wx'}); renameSync(temp, file); }
  catch (error) { rmSync(temp, {force: true}); throw error; }
}
function eachLine(stream: Readable | null, onLine: Out): void {
  if (!stream) return;
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    let at: number;
    while ((at = buffer.indexOf('\n')) >= 0) { onLine(buffer.slice(0, at).replace(/\r$/, '')); buffer = buffer.slice(at + 1); }
    if (buffer.length > 64 * 1024) { onLine(buffer); buffer = ''; }
  });
  stream.on('end', () => { if (buffer) onLine(buffer); buffer = ''; });
}

export class Supervisor {
  private readonly flows = new Map<string, Managed>();
  private readonly tools = new Set<ChildProcess>();
  private enabled: Set<string>;
  private queue: Promise<unknown> = Promise.resolve();
  private closing = false;
  private backupTimer?: NodeJS.Timeout;

  constructor(private readonly options: SupervisorOptions) {
    this.enabled = this.loadEnabled();
  }

  private log(line: string): void { (this.options.log ?? console.log)(line); }
  private get registryFile(): string { return join(this.options.etcDir, 'approved-flows.json'); }
  private get enabledFile(): string { return join(this.options.etcDir, 'enabled-flows.json'); }
  private get sharedDir(): string { return join(this.options.etcDir, SHARED); }
  private get flowsDir(): string { return join(this.options.etcDir, 'flows'); }
  /** Only ever called with a validated flow name: no path leaves etcDir/flows. */
  private flowDir(flow: string): string {
    if (!validFlowName(flow)) refused('invalid flow name');
    return join(this.flowsDir, flow);
  }
  private configFile(flow: string): string { return join(this.flowDir(flow), 'config.json'); }
  private stateFile(flow: string): string { return join(this.options.stateDir, `${flow}.sqlite`); }
  private adoptionDir(flow: string): string { return join(this.options.stateDir, 'adoption', flow); }
  private managed(flow: string): Managed {
    let m = this.flows.get(flow);
    if (!m) this.flows.set(flow, m = {stopping: false, state: 'inactive', crashes: []});
    return m;
  }
  private running(flow: string): boolean { const m = this.flows.get(flow); return !!(m?.child || m?.timer); }

  // ---- Enabled flows ----------------------------------------------------------------------------
  private loadEnabled(): Set<string> {
    try {
      if (isLink(this.enabledFile)) throw new Error('symbolic link');
      const value: unknown = JSON.parse(readFileSync(this.enabledFile, 'utf8'));
      if (!Array.isArray(value)) throw new Error('not a list');
      return new Set(value.filter((flow): flow is string => typeof flow === 'string' && validFlowName(flow)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`supervisor: enabled-flows.json ignored (${scrub(error)}); no flow starts at boot`);
      return new Set();
    }
  }
  private setEnabled(flow: string, on: boolean): void {
    if (this.enabled.has(flow) === on) return;
    const next = new Set(this.enabled);
    if (on) next.add(flow); else next.delete(flow);
    writePrivate(this.enabledFile, JSON.stringify([...next].sort(), null, 2) + '\n');
    this.enabled = next;
  }

  /** The unit states of flows.ts: active while a child runs or waits for its restart, failed after too many exits. */
  async unitStates(units: string[]): Promise<UnitStates> {
    const result: UnitStates = new Map();
    for (const unit of units) {
      const flow = UNIT.exec(unit)?.[1], m = flow ? this.flows.get(flow) : undefined;
      result.set(unit, !flow ? {state: 'unknown', enabled: null}
        : {state: m?.child || m?.timer ? 'active' : m?.state === 'failed' ? 'failed' : 'inactive', enabled: this.enabled.has(flow)});
    }
    return result;
  }

  // ---- Children -----------------------------------------------------------------------------------
  private childEnv(): NodeJS.ProcessEnv {
    const base = this.options.env ?? process.env, env: NodeJS.ProcessEnv = {};
    for (const key of CHILD_ENV) if (base[key] !== undefined) env[key] = base[key];
    env.JT_SYNC_APPROVED_FLOWS = this.registryFile;
    return env;
  }
  private spawnEngine(args: string[]): ChildProcess {
    return spawn(process.execPath, [...this.options.engine, ...args], {env: this.childEnv(), stdio: ['ignore', 'pipe', 'pipe']});
  }
  /** One engine command (not run): every output line, redacted, to onLine; resolves with its exit code. */
  private engineCommand(args: string[], onLine: Out): Promise<number> {
    return new Promise(resolve => {
      const child = this.spawnEngine(args);
      this.tools.add(child);
      let settled = false;
      const settle = (code: number) => { if (settled) return; settled = true; this.tools.delete(child); resolve(code); };
      eachLine(child.stdout, line => onLine(redactText(line)));
      eachLine(child.stderr, line => onLine(redactText(line)));
      child.on('error', error => { onLine(`engine could not start: ${scrub(error)}`); settle(127); });
      child.on('close', (code, signal) => settle(code ?? (signal ? 128 : 1)));
    });
  }
  /** An engine command whose output is also kept in <adoption>/<name>-<UTC>.<6 chars> (read by the dry-run summary). */
  private async keepOutput(flow: string, name: string, args: string[], out: Out): Promise<number> {
    const dir = this.adoptionDir(flow), lines: string[] = [];
    const file = join(dir, `${name}-${stamp()}.${suffix()}`);
    const code = await this.engineCommand(args, line => { lines.push(line); out(line); });
    writePrivate(file, lines.join('\n') + '\n');
    out(`output kept in adoption/${flow}/${file.slice(dir.length + 1)}`);
    return code;
  }

  /** Starts the engine of a flow when it is not running; output lines go to the server log as [flow:<name>]. */
  private launch(flow: string): void {
    const m = this.managed(flow);
    if (m.child || this.closing) return;
    clearTimeout(m.timer);
    m.timer = undefined;
    const config = this.configFile(flow);
    if (!existsSync(config) || isLink(config)) { m.state = 'failed'; this.log(`[flow:${flow}] no configuration: not started`); return; }
    const child = this.spawnEngine(['run', '--config', config]);
    let finish!: () => void;
    Object.assign(m, {child, state: 'active' as ServiceState, stopping: false, exited: new Promise<void>(done => finish = done)});
    const prefix = `[flow:${flow}] `;
    eachLine(child.stdout, line => this.log(prefix + redactText(line)));
    eachLine(child.stderr, line => this.log(prefix + redactText(line)));
    let settled = false;
    const exited = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (m.child === child) m.child = undefined;
      this.exited(flow, m, code, signal);
      finish();
    };
    child.on('error', error => { this.log(`${prefix}engine could not start: ${scrub(error)}`); exited(null, null); });
    child.on('exit', exited);
  }
  private exited(flow: string, m: Managed, code: number | null, signal: NodeJS.Signals | null): void {
    if (m.stopping || this.closing) { m.state = 'inactive'; this.log(`[flow:${flow}] stopped`); return; }
    const now = Date.now(), window = this.options.crashWindowMs ?? 600_000, limit = this.options.crashLimit ?? 5;
    m.crashes = [...m.crashes.filter(time => now - time < window), now];
    const how = signal ? `signal ${signal}` : `exit ${code ?? 'unknown'}`;
    if (m.crashes.length > limit) {
      m.state = 'failed';
      this.log(`[flow:${flow}] exited unexpectedly (${how}) ${m.crashes.length} times within ${Math.round(window / 60_000)} minutes: marked failed, not restarted; start it again after fixing the cause`);
      return;
    }
    const backoff = this.options.backoffMs ?? [5_000, 15_000, 30_000, 60_000];
    const delay = backoff[Math.min(m.crashes.length - 1, backoff.length - 1)]!;
    this.log(`[flow:${flow}] exited unexpectedly (${how}): restarting in ${delay / 1000} s`);
    m.timer = setTimeout(() => { m.timer = undefined; if (this.enabled.has(flow)) this.launch(flow); }, delay);
    m.timer.unref();
  }
  /** SIGTERM, then SIGKILL after the stop timeout; no restart follows. */
  private async halt(flow: string): Promise<void> {
    const m = this.flows.get(flow);
    if (!m) return;
    clearTimeout(m.timer);
    m.timer = undefined;
    const child = m.child;
    if (child) {
      m.stopping = true;
      child.kill('SIGTERM');
      let timer: NodeJS.Timeout | undefined;
      const stopped = await Promise.race([m.exited!.then(() => true), new Promise<boolean>(done => { timer = setTimeout(() => done(false), this.options.stopTimeoutMs ?? 15_000); })]);
      clearTimeout(timer);
      if (!stopped) {
        this.log(`[flow:${flow}] no exit within ${(this.options.stopTimeoutMs ?? 15_000) / 1000} s of SIGTERM: SIGKILL`);
        child.kill('SIGKILL');
        await m.exited;
      }
    }
    Object.assign(m, {state: 'inactive' as ServiceState, crashes: [], stopping: false});
  }
  /** Completed-cycle candidates in the state file (read only): prefers lastCompletedCycle, falls back to lastCycle. */
  private completedCycle(flow: string, sinceMs: number): string | null {
    const file = this.stateFile(flow);
    if (!existsSync(file)) return null;
    try {
      const db = new DatabaseSync(file, {readOnly: true});
      try {
        const rows = db.prepare("SELECT name, value FROM cursors WHERE flow=? AND name IN ('lastCompletedCycle', 'lastCycle')").all(flow) as {name: string; value?: string}[];
        const byName = new Map(rows.map(row => [row.name, row.value]));
        for (const name of ['lastCompletedCycle', 'lastCycle']) {
          const raw = byName.get(name);
          if (!raw) continue;
          const cycle = JSON.parse(raw) as {status?: string; startedAt?: string; finishedAt?: string};
          if (cycle?.status === 'complete' && Date.parse(cycle.startedAt ?? '') >= sinceMs) return cycle.finishedAt ?? cycle.startedAt!;
        }
        return null;
      } finally { db.close(); }
    } catch { return null; }
  }
  /** Waits for a cycle that started at or after since and completed (wait_cycle of the systemd scripts). */
  private async waitCycle(flow: string, since: string): Promise<string | null> {
    const sinceMs = Date.parse(since), deadline = Date.now() + (this.options.cycleWaitMs ?? 120_000);
    for (;;) {
      const finished = this.completedCycle(flow, sinceMs);
      if (finished) return finished;
      if (!this.running(flow) || Date.now() >= deadline) return null;
      await sleep(this.options.cyclePollMs ?? 2_000);
    }
  }
  private async startAndWait(flow: string, out: Out): Promise<boolean> {
    const since = new Date().toISOString();
    const m = this.managed(flow);
    m.crashes = [];
    if (m.state === 'failed') m.state = 'inactive';
    this.launch(flow);
    const seconds = Math.round((this.options.cycleWaitMs ?? 120_000) / 1000);
    out(`flow ${flow} started; waiting for a completed cycle (at most ${seconds} s)`);
    const at = await this.waitCycle(flow, since);
    out(at ? `first cycle complete at ${at}` : `no completed cycle within ${seconds} s; read the server log ([flow:${flow}] lines)`);
    return at !== null;
  }
  private async restart(flow: string, out: Out): Promise<boolean> {
    out(`flow ${flow} runs: restarting it`);
    await this.halt(flow);
    return this.startAndWait(flow, out);
  }

  /** Boot: every flow in enabled-flows.json, one per staggerMs, serialized with host actions. */
  async startEnabled(): Promise<void> {
    let first = true;
    for (const flow of [...this.enabled].sort()) {
      if (this.closing) return;
      if (!first) await sleep(this.options.staggerMs ?? 1_000);
      first = false;
      await this.exclusive(async () => {
        if (this.closing || !this.enabled.has(flow) || this.running(flow)) return;
        this.log(`supervisor: starting enabled flow ${flow}`);
        this.launch(flow);
      });
    }
  }
  /** Shutdown: no restarts, SIGTERM to every child (engines and engine commands), SIGKILL after the stop timeout. */
  async stopAll(): Promise<void> {
    this.closing = true;
    clearInterval(this.backupTimer);
    for (const tool of this.tools) tool.kill('SIGTERM');
    await Promise.all([...this.flows.keys()].map(flow => this.halt(flow)));
  }
  /** Last resort on process exit (synchronous): no child outlives the server. */
  killAll(): void {
    for (const child of [...this.tools, ...[...this.flows.values()].flatMap(m => m.child ? [m.child] : [])]) child.kill('SIGKILL');
  }

  // ---- Daily backups ------------------------------------------------------------------------------
  /** Every backupIntervalMs (default 24 h, unref'd): a consistent copy of each flow's state, newest five kept. */
  startBackups(): () => void {
    clearInterval(this.backupTimer);
    this.backupTimer = setInterval(() => void this.backupAll(), this.options.backupIntervalMs ?? 86_400_000);
    this.backupTimer.unref();
    return () => clearInterval(this.backupTimer);
  }
  async backupAll(): Promise<void> {
    await this.exclusive(async () => {
      const dir = join(this.options.stateDir, 'backups');
      for (const found of discoverFlows({etcDir: this.options.etcDir, stateDir: this.options.stateDir, systemctl: false})) {
        if (this.closing) return;
        if (!found.config || !found.stateFile || !existsSync(found.stateFile)) continue;
        try {
          ensureDir(dir);
          await (this.options.backupRunner ?? this.engineBackup)(found.flow, this.configFile(found.flow), dir);
        } catch (error) { this.log(`[backup:${found.flow}] FAILED: ${scrub(error)}`); }
      }
    });
  }
  private readonly engineBackup = async (flow: string, configFile: string, dir: string): Promise<void> => {
    const code = await this.engineCommand(['backup', '--config', configFile, '--dir', dir], line => this.log(`[backup:${flow}] ${line}`));
    if (code !== 0) throw new Error(`engine backup exited ${code}`);
  };

  // ---- Host actions -------------------------------------------------------------------------------
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }
  /** The ActionTransport of JobStore: one request at a time, NDJSON log lines, then one done line. */
  actionTransport(): ActionTransport {
    return (request, onData) => this.exclusive(async () => {
      const send = (value: object) => onData(JSON.stringify(value) + '\n');
      const out: Out = line => send({type: 'log', line: redactText(line)});
      if (this.closing) {
        send({type: 'done', ok: false, exitCode: 1, message: 'Server is shutting down'});
        return;
      }
      let ok = true, exitCode = 0, message: string;
      try { message = await this.perform(request, out); }
      catch (error) {
        ok = false;
        if (error instanceof ActionFailure) ({exitCode, message} = error);
        else { exitCode = 1; message = `${request.action} of ${request.flow} FAILED: ${scrub(error)}`; }
      }
      this.log(`supervisor: ${request.action} ${request.flow} by ${request.operator}: exit ${exitCode} (${redactText(message)})`);
      send({type: 'done', ok, exitCode, message: redactText(message)});
    });
  }

  private async perform(r: ActionRequest, out: Out): Promise<string> {
    const flow = r.flow;
    if (typeof flow !== 'string' || !(validFlowName(flow) || (flow === SHARED && r.action === 'set-credentials'))) refused('invalid flow name');
    const operator = typeof r.operator === 'string' && /^[A-Za-z0-9._@+-]{1,64}$/.test(r.operator) ? r.operator : 'unknown';
    out(`${r.action} ${flow}${r.pairId ? ` pair ${r.pairId}` : ''} requested by ${operator}`);
    switch (r.action) {
      case 'start': return this.start(flow, out);
      case 'stop':
        this.setEnabled(flow, false);
        await this.halt(flow);
        return `flow ${flow} stopped`;
      case 'reactivate': return this.reactivate(flow, r.pairId, out);
      case 'update-config': return this.updateConfig(flow, r.configJson, out);
      case 'prepare-dry-run': return this.prepareDryRun(r, operator, out);
      case 'activate-flow': return this.activateFlow(r, operator, out);
      case 'cancel-draft': return this.cancelDraft(flow, out);
      case 'remove-flow': return this.removeFlow(flow, out);
      case 'complete-adoption': return this.completeAdoption(flow, out);
      case 'set-credentials': return this.setCredentials(r, out);
      case 'use-shared-credentials': return this.useSharedCredentials(flow, r.providers, out);
      default: return refused('unknown action');
    }
  }

  private requireConfig(flow: string): string {
    const dir = this.flowDir(flow), file = this.configFile(flow);
    noLink(dir); noLink(file);
    if (!existsSync(file)) refused(`flow ${flow} has no configuration`);
    return file;
  }
  private requireFlowDir(flow: string): string {
    const dir = this.flowDir(flow);
    noLink(this.flowsDir); noLink(dir);
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) refused(`no flow ${flow}`);
    return dir;
  }
  private quiet(flow: string, what: string): void {
    if (this.running(flow) || this.enabled.has(flow)) refused(`flow ${flow} runs or is enabled; ${what}`);
  }

  private async start(flow: string, out: Out): Promise<string> {
    this.requireConfig(flow);
    if (!existsSync(this.stateFile(flow)) && existsSync(this.adoptionDir(flow))) {
      refused(`flow ${flow} is an unactivated onboarding draft; complete activation in the onboarding wizard first`);
    }
    this.setEnabled(flow, true);
    if (this.flows.get(flow)?.child) return `flow ${flow} already runs`;
    if (!await this.startAndWait(flow, out)) throw new ActionFailure(4, `start of flow ${flow} FAILED (no completed cycle); the flow stays enabled`);
    return `flow ${flow} started, first cycle complete`;
  }

  private async reactivate(flow: string, pairId: unknown, out: Out): Promise<string> {
    if (typeof pairId !== 'number' || !Number.isSafeInteger(pairId) || pairId < 1 || pairId > 999_999_999) refused('pairId must be an integer from 1 to 999999999');
    const config = this.requireConfig(flow), was = this.running(flow);
    if (was) { out(`flow ${flow} runs: stopping it for the reactivation`); await this.halt(flow); }
    else out(`flow ${flow} is not running; it stays stopped`);
    const code = await this.engineCommand(['reactivate', '--config', config, '--pair', String(pairId)], out);
    if (was) {
      out(`starting flow ${flow} again`);
      if (!await this.startAndWait(flow, out)) {
        throw new ActionFailure(4, code === 0 ? `pair ${pairId} reactivated, but flow ${flow} did not start again (or no cycle completed)`
          : `reactivate of pair ${pairId} FAILED and flow ${flow} did not start again`);
      }
    }
    const again = was ? `, flow ${flow} running again` : '';
    if (code !== 0) throw new ActionFailure(code, `reactivate of pair ${pairId} FAILED${again}`);
    return `pair ${pairId} reactivated${again}`;
  }

  // ---- Configurations and the registry --------------------------------------------------------------
  private registry(): ApprovedFlowRegistryEntry[] {
    noLink(this.registryFile);
    if (!existsSync(this.registryFile)) return [];
    try { return [...parseApprovedFlows(readFileSync(this.registryFile, 'utf8'))]; }
    catch (error) { return refused(`the approved flows registry is malformed (${scrub(error)}); fix it first`); }
  }
  private writeRegistry(entries: ApprovedFlowRegistryEntry[]): void {
    const text = JSON.stringify({version: 1, flows: entries}, null, 2) + '\n';
    parseApprovedFlows(text);
    writePrivate(this.registryFile, text);
  }
  /** configJson as an object of this flow, site normalized as loadConfig does. */
  private parseConfig(flow: string, configJson: unknown): Record<string, unknown> {
    if (typeof configJson !== 'string') refused('configJson must be a JSON object text');
    let c: unknown;
    try { c = JSON.parse(configJson as string); } catch { refused('configJson is not JSON'); }
    if (!plain(c)) return refused('configJson must be a JSON object text');
    if (c.flow !== flow) refused('configJson names another flow');
    if (plain(c.jira) && validJiraSite(c.jira.site)) c.jira.site = normalizeJiraSite(c.jira.site);
    return c;
  }
  /** validateConfig against the registry, the flow's own paths in the data directory, one board and project per flow. */
  private checkConfig(flow: string, c: Record<string, unknown>, approved: readonly ApprovedFlow[]): string {
    const dir = this.flowDir(flow), jira = c.jira as Record<string, unknown> | undefined, trello = c.trello as Record<string, unknown> | undefined;
    if (c.stateFile !== this.stateFile(flow) || jira?.credentialsFile !== join(dir, CREDENTIAL_FILES.jira) || trello?.credentialsFile !== join(dir, CREDENTIAL_FILES.trello)) {
      refused(`the state file and credential files of flow ${flow} must stay in its data directory`);
    }
    try { validateConfig(c, approved); } catch (error) { refused(`configuration refused: ${scrub(error)}`); }
    for (const other of discoverFlows({etcDir: this.options.etcDir, stateDir: this.options.stateDir, systemctl: false})) {
      if (other.flow === flow || !other.config) continue;
      const o = other.config;
      if (o.trello.boardId === trello?.boardId || o.trello.boardShortLink === trello?.boardShortLink) refused(`this Trello board is already synced by flow ${other.flow}`);
      if (o.jira.projectId === jira?.projectId || o.jira.projectKey === jira?.projectKey) refused(`this Jira project is already synced by flow ${other.flow}`);
    }
    return JSON.stringify(c, null, 2) + '\n';
  }

  private async updateConfig(flow: string, configJson: unknown, out: Out): Promise<string> {
    const file = this.requireConfig(flow);
    const text = this.checkConfig(flow, this.parseConfig(flow, configJson), this.registry());
    out('configuration valid');
    const previous = readFileSync(file);
    out('installed configuration backed up');
    const was = this.running(flow);
    if (was) { out(`flow ${flow} runs: stopping it to install the configuration`); await this.halt(flow); }
    else out(`flow ${flow} is not running; it stays stopped`);
    try { writePrivate(file, text); } catch (error) {
      if (was) {
        out('installing the new configuration failed: restarting with the previous configuration');
        await this.startAndWait(flow, out);
      }
      throw error;
    }
    out('configuration installed');
    if (!was) return `configuration of flow ${flow} installed; the flow stays stopped`;
    out(`starting flow ${flow} with the new configuration`);
    if (await this.startAndWait(flow, out)) return `configuration of flow ${flow} installed, flow running again, first cycle complete`;
    out(`flow ${flow} did not complete a cycle with the new configuration: restoring the previous one`);
    await this.halt(flow);
    writePrivate(file, previous);
    out('previous configuration restored');
    const again = await this.startAndWait(flow, out);
    throw new ActionFailure(4, `configuration of flow ${flow} REFUSED at start; previous configuration restored${again ? ', flow running again' : ', but the flow did not start again either'}`);
  }

  // ---- Onboarding --------------------------------------------------------------------------------------
  private adoptOptions(r: ActionRequest): string[] {
    if (r.rule !== undefined && r.rule !== 'trello-leads' && r.rule !== 'last-change-wins') refused('rule must be trello-leads or last-change-wins');
    if (r.archived !== undefined && r.archived !== 'suspended' && r.archived !== 'skip') refused('archived must be suspended or skip');
    return [...(r.rule ? ['--rule', r.rule] : []), ...(r.archived ? ['--archived', r.archived] : [])];
  }
  private credentialSource(flow: string, source: unknown): string {
    if (typeof source !== 'string' || source === flow || !(source === SHARED || validFlowName(source))) refused('credentialSource must be shared or another flow');
    const dir = source === SHARED ? this.sharedDir : this.flowDir(source as string);
    noLink(dir);
    for (const provider of PROVIDERS) {
      noLink(join(dir, CREDENTIAL_FILES[provider]));
      if (readCredentialFile(dir, provider).state !== 'ok') refused(`credential source ${source} has no complete Jira and Trello credentials`);
    }
    return dir;
  }

  private async prepareDryRun(r: ActionRequest, operator: string, out: Out): Promise<string> {
    const flow = r.flow, dir = this.flowDir(flow), file = this.configFile(flow);
    noLink(this.flowsDir); noLink(dir);
    const existed = existsSync(dir), registry = this.registry();
    if (existed) {
      if (!registry.some(entry => entry.flow === flow)) refused(`flow ${flow} is installed and is not a web UI draft; choose another flow name`);
      this.quiet(flow, 'only a stopped, never-started draft can be prepared again');
    }
    const use = stateUse({flow, unit: '', stateFile: this.stateFile(flow)});
    if (use.cycles || use.pairs || use.started) refused(`flow ${flow} has a state file with recorded sync activity; choose another flow name`);
    if (!oneLine(r.label, 80)) refused('label must be one line of 1 to 80 characters');
    const sourceDir = this.credentialSource(flow, r.credentialSource), adopt = this.adoptOptions(r);
    const c = this.parseConfig(flow, r.configJson), jira = (c.jira ?? {}) as Record<string, unknown>, trello = (c.trello ?? {}) as Record<string, unknown>;
    const type = (jira.issueType ?? {}) as Record<string, unknown>;
    const entry = {flow, label: r.label!.trim(), jiraSite: jira.site, boardId: trello.boardId, boardShortLink: trello.boardShortLink, projectId: jira.projectId,
      projectKey: jira.projectKey, issueType: {id: type.id, name: type.name}, approvedBy: operator, approvedAt: new Date().toISOString()} as ApprovedFlowRegistryEntry;
    const entries = [...registry.filter(item => item.flow !== flow), entry];
    try { parseApprovedFlows(JSON.stringify({version: 1, flows: entries})); } catch (error) { refused(`registry entry refused: ${scrub(error)}`); }
    const text = this.checkConfig(flow, c, entries);
    // Rollback material: the registry and, for a draft prepared again, its files.
    const keep = (path: string) => existsSync(path) ? readFileSync(path) : null;
    const before = {registry: keep(this.registryFile), config: keep(file), ...Object.fromEntries(PROVIDERS.map(p => [p, keep(join(dir, CREDENTIAL_FILES[p]))]))} as Record<string, Buffer | null>;
    try {
      ensureDir(this.flowsDir);
      ensureDir(dir);
      for (const provider of PROVIDERS) writePrivate(join(dir, CREDENTIAL_FILES[provider]), readFileSync(join(sourceDir, CREDENTIAL_FILES[provider])));
      out(`credentials of ${r.credentialSource} copied to flow ${flow} (0600)`);
      this.writeRegistry(entries);
      out(`registry entry for flow ${flow} approved by ${operator}`);
      writePrivate(file, text);
      out('stopped configuration installed');
    } catch (error) {
      try {
        if (before.registry) writePrivate(this.registryFile, before.registry); else rmSync(this.registryFile, {force: true});
        if (!existed) rmSync(dir, {recursive: true, force: true});
        else for (const [name, path] of [['config', file], ...PROVIDERS.map(p => [p, join(dir, CREDENTIAL_FILES[p])])] as [string, string][]) {
          if (before[name]) writePrivate(path, before[name]!); else rmSync(path, {force: true});
        }
      } catch (rollback) { throw new ActionFailure(5, `draft of flow ${flow} FAILED and could NOT be rolled back (${scrub(rollback)}); check the data directory`); }
      throw new ActionFailure(1, `draft of flow ${flow} FAILED (${scrub(error)}); nothing kept`);
    }
    const adoptionRoot = join(this.options.stateDir, 'adoption'), adoption = this.adoptionDir(flow), plan = join(adoption, 'adoption-plan.json');
    noLink(adoptionRoot); noLink(adoption);
    ensureDir(adoptionRoot);
    ensureDir(adoption);
    out('adoption plan: GET requests only');
    if (await this.keepOutput(flow, 'plan', ['adopt-plan', '--config', file, '--out', adoption], out) !== 0)
      throw new ActionFailure(1, `adoption plan of flow ${flow} FAILED; the stopped draft stays (prepare again or discard it)`);
    out('adoption dry run: GET requests only, no state file');
    if (await this.keepOutput(flow, 'dry-run', ['adopt-apply', '--config', file, '--plan', plan, '--dry-run', ...adopt], out) !== 0)
      throw new ActionFailure(1, `adoption dry run of flow ${flow} FAILED; the stopped draft stays (prepare again or discard it)`);
    noLink(plan);
    const sha = sha256(readFileSync(plan));
    out(`planSha256 ${sha}`);
    return `dry run of flow ${flow} ready (plan ${sha.slice(0, 12)}); nothing was written to Jira or Trello`;
  }

  private async activateFlow(r: ActionRequest, operator: string, out: Out): Promise<string> {
    const flow = r.flow, file = this.requireConfig(flow);
    this.quiet(flow, 'only a stopped flow is adopted and started');
    const plan = join(this.adoptionDir(flow), 'adoption-plan.json');
    noLink(plan);
    if (!existsSync(plan)) refused(`flow ${flow} has no adoption plan; run the dry run first`);
    const planBytes = readFileSync(plan), sha = sha256(planBytes);
    if (typeof r.planSha256 !== 'string' || r.planSha256 !== sha) {
      refused(`the adoption plan of flow ${flow} changed since the dry run you reviewed (now ${sha.slice(0, 12)}); run the dry run again`);
    }
    out(`adoption plan verified: planSha256 ${sha}`);
    const adopt = this.adoptOptions(r);
    const next = r.configJson === undefined ? undefined : this.parseConfig(flow, r.configJson);
    const text = next ? this.checkConfig(flow, next, this.registry()) : undefined;
    const effective = (next ?? JSON.parse(readFileSync(file, 'utf8'))) as {jira?: {site?: string; projectId?: string}; trello?: {boardId?: string}; adoption?: {manualPairs?: unknown[]}};
    let parsedPlan: {board?: {id?: string}; project?: {id?: string; url?: string}};
    try { parsedPlan = JSON.parse(planBytes.toString('utf8')) as typeof parsedPlan; } catch { return refused('the adoption plan is not valid JSON; run the dry run again'); }
    let planSite = '';
    try { planSite = new URL(parsedPlan.project?.url ?? '').origin; } catch { /* refused below */ }
    if (planSite !== effective.jira?.site || parsedPlan.board?.id !== effective.trello?.boardId || parsedPlan.project?.id !== effective.jira?.projectId) {
      refused(`the adoption plan of flow ${flow} does not match its Jira site, board or project; run the dry run again`);
    }
    const manual = effective.adoption?.manualPairs?.length ?? 0;
    let pairs: number;
    try { pairs = adoptablePairCount(planBytes, manual); } catch (error) { throw new ActionFailure(1, scrub(error)); }
    if (pairs > 0 && r.priorSyncOffConfirmed !== true) refused('confirm that any previous sync tool for this board is switched off');
    if (pairs > 0) out(`${operator} confirmed that any previous sync tool for this board is switched off`);
    if (text) { writePrivate(file, text); out('reviewed configuration installed'); }
    if (pairs > 0) {
      out(`applying the verified plan: ${pairs} pairs to adopt or store suspended`);
      if (await this.keepOutput(flow, 'apply', ['adopt-apply', '--config', file, '--plan', plan, ...adopt], out) !== 0)
        throw new ActionFailure(1, `adoption of flow ${flow} FAILED; the flow stays stopped (read the output, then activate again)`);
    } else out('the plan has no pairs to adopt or store suspended: adoption apply skipped');
    this.setEnabled(flow, true);
    if (!await this.startAndWait(flow, out)) throw new ActionFailure(4, `flow ${flow} adopted but its start FAILED (or no cycle completed); read the server log`);
    return `flow ${flow} live: plan ${sha.slice(0, 12)} applied, first cycle complete`;
  }

  private async completeAdoption(flow: string, out: Out): Promise<string> {
    const file = this.requireConfig(flow);
    const plan = join(this.adoptionDir(flow), 'adoption-plan.json');
    noLink(join(this.options.stateDir, 'adoption'));
    noLink(this.adoptionDir(flow));
    noLink(plan);
    if (!existsSync(plan)) refused(`flow ${flow} has no adoption plan; it goes live through the onboarding wizard`);
    const sha = sha256(readFileSync(plan));
    const stateFile = this.stateFile(flow);
    noLink(stateFile);
    let state: ReturnType<typeof adoptionState>;
    try { state = adoptionState({flow, unit: '', config: {} as never, stateFile}); }
    catch { return refused(`the state of flow ${flow} cannot be read`); }
    if (!state || (!state.adopted && !state.waiting)) return refused(`flow ${flow} was never adopted (no adopted pair, none waiting); it goes live through the onboarding wizard`);
    if (state.globalPause) refused('the global pause is set; lift it with Resume all first (complete-adoption lifts only the flow breaker\'s own pause)');
    const breaker = isFlowBreaker(state.flowPause);
    if (state.flowPause && !breaker) {
      refused(`flow ${flow} is paused (${state.flowPause}); only a flow breaker pause is lifted here: check the cause, resume the flow, then complete the adoption`);
    }
    out(`adoption plan ${sha.slice(0, 12)}: ${state.adopted} pairs adopted, ${state.waiting} waiting`);
    const was = this.running(flow) || this.enabled.has(flow);
    if (was) {
      out(`flow ${flow} runs: stopping it for the adoption`);
      await this.halt(flow);
    } else out(`flow ${flow} is not running; it stays stopped after the adoption`);
    let code = 0, text = `adoption of flow ${flow} completed (plan ${sha.slice(0, 12)})`;
    try {
      if (breaker) {
        out(`lifting the flow breaker pause: ${state.flowPause}`);
        if (await this.engineCommand(['resume', '--config', file, '--flow', flow], out) !== 0) {
          code = 1;
          text = `lifting the flow breaker pause of flow ${flow} FAILED; nothing adopted`;
        }
      }
      if (code === 0) {
        out('applying the plan with the flow\'s configured adoption options');
        code = await this.keepOutput(flow, 'apply', ['adopt-apply', '--config', file, '--plan', plan], out);
        if (code !== 0) text = `adoption of flow ${flow} FAILED (read the output above)`;
      }
    } catch (error) {
      code = 1;
      text = `adoption of flow ${flow} FAILED (${scrub(error)})`;
    }
    if (was) {
      out(`starting flow ${flow} again`);
      if (!await this.startAndWait(flow, out)) {
        throw new ActionFailure(4, `${text}; flow ${flow} did NOT start again (or no cycle completed): start it on its page`);
      }
      text = `${text}; flow ${flow} running again, first cycle complete`;
    }
    if (code !== 0) throw new ActionFailure(code, text);
    return text;
  }

  private unregister(flow: string, out: Out): void {
    const registry = this.registry();
    if (!registry.some(entry => entry.flow === flow)) { out(`flow ${flow} is not in the approved flows registry`); return; }
    this.writeRegistry(registry.filter(entry => entry.flow !== flow));
    out(`registry entry of flow ${flow} removed`);
  }

  private async cancelDraft(flow: string, out: Out): Promise<string> {
    if (!this.registry().some(entry => entry.flow === flow)) refused(`flow ${flow} is not a web UI draft (not in the approved flows registry)`);
    const dir = this.flowDir(flow);
    noLink(this.flowsDir); noLink(dir);
    this.quiet(flow, 'only a stopped, never-started draft can be discarded');
    const use = stateUse({flow, unit: '', stateFile: this.stateFile(flow)});
    if (use.cycles || use.pairs || use.started) refused(`flow ${flow} is not a draft: it has recorded sync activity; remove it from its settings page instead (keeps its state)`);
    noLink(join(this.options.stateDir, 'adoption'));
    noLink(this.adoptionDir(flow));
    rmSync(dir, {recursive: true, force: true});
    rmSync(this.adoptionDir(flow), {recursive: true, force: true});
    for (const end of ['', '-wal', '-shm', '.lock']) rmSync(this.stateFile(flow) + end, {force: true});
    out(`configuration, credentials, adoption files and the empty state of flow ${flow} removed`);
    this.unregister(flow, out);
    this.flows.delete(flow);
    return `draft flow ${flow} discarded: configuration, credentials, adoption files and registry entry removed`;
  }

  private async removeFlow(flow: string, out: Out): Promise<string> {
    const dir = this.requireFlowDir(flow);
    this.quiet(flow, 'stop it first');
    rmSync(dir, {recursive: true, force: true});
    out(`configuration and credentials of flow ${flow} removed`);
    this.unregister(flow, out);
    this.flows.delete(flow);
    return `flow ${flow} removed; its state file, backups and adoption files stay`;
  }

  // ---- Credentials ---------------------------------------------------------------------------------
  private fingerprint(dir: string, provider: ProviderName): string | null {
    if (isLink(join(dir, CREDENTIAL_FILES[provider]))) return null;
    const file = readCredentialFile(dir, provider);
    return file.state === 'ok' ? file.fingerprint : null;
  }
  private async setCredentials(r: ActionRequest, out: Out): Promise<string> {
    const provider = r.provider;
    if (provider !== 'jira' && provider !== 'trello') return refused('provider must be jira or trello');
    if (provider === 'jira' ? r.apiKey !== undefined : r.email !== undefined) refused(`unknown field for ${provider} credentials`);
    const raw = provider === 'jira' ? [r.email, r.apiToken] : [r.apiKey, r.apiToken];
    if (!raw.every(credentialValueOk)) refused('credential values must be one line of 1 to 1024 printable characters without spaces, quotes, #, $, backslash or backtick');
    if (provider === 'jira' && !/^[^@]+@[^@]+\.[^@]+$/.test(r.email!)) refused('email must be an e-mail address');
    const values = Object.fromEntries(CREDENTIAL_NAMES[provider].map((name, index) => [name, raw[index] as string]));
    const content = CREDENTIAL_NAMES[provider].map(name => `${name}=${values[name]}\n`).join(''), fresh = fingerprintOf(provider, values), name = CREDENTIAL_FILES[provider];
    if (r.flow !== SHARED) {
      const flow = r.flow, dir = this.requireFlowDir(flow), was = this.running(flow);
      writePrivate(join(dir, name), content);
      out(`flow ${flow}: ${provider} credentials updated (${fresh})`);
      if (was && !await this.restart(flow, out)) throw new ActionFailure(4, `${provider} credentials of flow ${flow} set (${fresh}), but the flow did not start again (or no cycle completed)`);
      return `${provider} credentials of flow ${flow} set (${fresh})`;
    }
    ensureDir(this.sharedDir);
    const old = this.fingerprint(this.sharedDir, provider);
    writePrivate(join(this.sharedDir, name), content);
    out(`shared ${provider} credentials: fingerprint ${old ?? 'none'} -> ${fresh}`);
    if (!old) return `shared ${provider} credentials set (${fresh}); there were none before, so no flow changed`;
    if (old === fresh) return `shared ${provider} credentials unchanged (${fresh}); no flow changed`;
    let entries: string[] = [];
    try { if (!isLink(this.flowsDir)) entries = readdirSync(this.flowsDir, {withFileTypes: true}).filter(e => e.isDirectory() && validFlowName(e.name)).map(e => e.name).sort(); } catch { /* no flows */ }
    const affected = entries.filter(flow => this.fingerprint(this.flowDir(flow), provider) === old);
    if (!affected.length) return `shared ${provider} credentials rotated (${old} -> ${fresh}); no flow used the previous ones`;
    out(`flows with the previous shared ${provider} credentials: ${affected.join(', ')}`);
    const failed: string[] = [];
    for (const flow of affected) {
      const was = this.running(flow);
      try { writePrivate(join(this.flowDir(flow), name), content); }
      catch (error) { out(`flow ${flow}: ${provider} credentials NOT updated (${scrub(error)})`); failed.push(flow); continue; }
      out(`flow ${flow}: ${provider} credentials updated`);
      if (!was) { out(`flow ${flow} is not running; it stays stopped`); continue; }
      if (!await this.restart(flow, out)) failed.push(flow);
    }
    if (failed.length) throw new ActionFailure(4, `shared ${provider} credentials rotated (${old} -> ${fresh}); FAILED for: ${failed.join(', ')} (read the output above)`);
    return `shared ${provider} credentials rotated (${old} -> ${fresh}) and fanned out to ${affected.length} flows: ${affected.join(', ')}`;
  }

  private async useSharedCredentials(flow: string, requested: unknown, out: Out): Promise<string> {
    const list = requested ?? [...PROVIDERS];
    if (!Array.isArray(list) || !list.length || list.some(p => p !== 'jira' && p !== 'trello') || new Set(list).size !== list.length) refused('providers must be a non-empty list of jira and trello');
    const providers = PROVIDERS.filter(p => (list as string[]).includes(p)), dir = this.requireFlowDir(flow);
    noLink(this.sharedDir);
    for (const p of providers) if (this.fingerprint(this.sharedDir, p) === null) refused(`the shared ${p} credentials are missing or incomplete; nothing changed`);
    const was = this.running(flow), changed: string[] = [];
    for (const p of providers) {
      const source = readFileSync(join(this.sharedDir, CREDENTIAL_FILES[p])), target = join(dir, CREDENTIAL_FILES[p]);
      noLink(target);
      if (existsSync(target) && readFileSync(target).equals(source)) { out(`flow ${flow} already has the shared ${p} credentials`); continue; }
      writePrivate(target, source);
      out(`flow ${flow}: shared ${p} credentials copied (${this.fingerprint(dir, p)})`);
      changed.push(p);
    }
    if (!changed.length) return `flow ${flow} already uses the shared credentials; nothing changed`;
    if (!was) return `flow ${flow} now uses the shared credentials: ${changed.join(', ')}; it stays stopped`;
    if (!await this.restart(flow, out)) throw new ActionFailure(4, `flow ${flow} uses the shared credentials: ${changed.join(', ')}, but did not start again (or no cycle completed)`);
    return `flow ${flow} uses the shared credentials: ${changed.join(', ')}; restarted, first cycle complete`;
  }
}
