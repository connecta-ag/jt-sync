import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ConfigError, DraftConfigError, loadConfig, type SyncConfig } from './config.ts';
import { CredentialsError } from './credentials.ts';
import { Engine } from './engine.ts';
import { GateRefusal } from './gate.ts';
import { ProviderError } from './http.ts';
import { createRuntime, requireClients } from './runtime.ts';
import { reactivatePair } from './reactivate.ts';
import { StateLockError, Store } from './store.ts';
import { redactText } from './redact.ts';
import { proposeFields } from './fields/custom-fields.ts';
import { proposeUsers } from './users.ts';
import { editKinds, formatReport, Soak, type EditKind, type Side } from './soak.ts';
import { version } from './version.ts';
import { backupState } from './backup.ts';
import { runAdoptPlan } from './adopt-read.ts';
import { formatApply, runAdoptApply } from './adopt-apply.ts';
import { abandonIntent, linkIntent, listIntents } from './intents.ts';

// Known errors carry only safe metadata. Unknown errors never reach the terminal.
const safeMessage = (error: unknown) => error instanceof CredentialsError || error instanceof ProviderError || error instanceof GateRefusal || error instanceof StateLockError || error instanceof DraftConfigError || error instanceof ConfigError ? redactText(error.message) : 'Sync command failed; check configuration, state permissions and provider access';
function report(error: unknown): void { console.error(safeMessage(error)); }
const versionLine = () => `jt-sync ${version.commit}${version.builtAt ? ` built ${version.builtAt}` : ' (source)'}`;
const commands = ['version', 'check-config', 'whoami', 'status', 'pause', 'resume', 'once', 'run', 'reactivate', 'propose-users', 'propose-fields', 'backup', 'soak', 'adopt-plan', 'adopt-apply', 'intent'];

interface StatusView {
  enabledAt: string | null; pause: {flow: string; paused: number; reason: string | null}[]; pairCount: number;
  pairs: {id: number; issue_key: string | null; trelloUrl: string | null}[]; openIntents: unknown[]; heldFields: {field: string; reason: string; pair_id?: number; record_id?: string}[];
  lastCycle: {status: string; startedAt: string; finishedAt?: string} | null; suspendedPairs: {pair_id: number; reason: string}[];
  recentWrites: {time: number; provider: string | null; field: string; outcome: string; http_status: number | null; pair_id: number | null}[];
  requestCounters: {provider: string; requestsSent: number; rateLimited: number; serverErrors: number; timeouts: number; readRetries: number}[];
  unmappedPeople: unknown[]; unmappedLabels: unknown[];
  intake: {waiting: {provider: string; id: string; title: string}[]; held: {provider: string; id: string; title: string; reason: string}[]};
}
function formatStatus(config: SyncConfig, store: Store, s: StatusView): string {
  const paused = s.pause.filter(row => row.paused);
  return [`${versionLine()}; flow ${config.flow}${config.dryRun ? ' (dry run)' : ''}, enabled since ${s.enabledAt ?? 'never'}`,
    `Pause: ${paused.map(row => `${row.flow}: ${row.reason ?? 'paused'}`).join('; ') || 'none'}`,
    `Last cycle: ${s.lastCycle ? `${s.lastCycle.status}, finished ${s.lastCycle.finishedAt ?? 'running'}` : 'none'}; completed cycles ${store.cursor<number>(config.flow, 'completedCycles') ?? 0}`,
    `Pairs: ${s.pairCount}`, ...s.pairs.map(p => `  ${p.id} ${p.issue_key ?? '-'} ${p.trelloUrl ?? '-'}`),
    `Suspended pairs: ${s.suspendedPairs.map(p => `${p.pair_id} (${p.reason})`).join(', ') || 'none'}; open intents ${s.openIntents.length}`,
    `Waiting for intake: ${s.intake.waiting.length}`, ...s.intake.waiting.map(r => `  ${r.provider} ${r.id} "${r.title}"`),
    `Held by copy and recovery rules: ${s.intake.held.length}`, ...s.intake.held.map(r => `  ${r.provider} ${r.id} "${r.title}": ${r.reason}`),
    `Held fields: ${s.heldFields.length}`, ...s.heldFields.map(h => `  ${h.pair_id !== undefined ? `pair ${h.pair_id}` : `record ${h.record_id}`} ${h.field}: ${h.reason}`),
    `Recent writes:`, ...s.recentWrites.slice(0, 10).map(w => `  ${new Date(w.time).toISOString()} pair ${w.pair_id ?? '-'} ${w.field}@${w.provider ?? '-'} ${w.outcome} ${w.http_status ?? ''}`.trimEnd()),
    `Requests today: ${s.requestCounters.map(c => `${c.provider} ${c.requestsSent} (429: ${c.rateLimited}, 5xx: ${c.serverErrors}, timeouts: ${c.timeouts}, retries: ${c.readRetries})`).join('; ') || 'none'}`,
    `Unmapped people ${s.unmappedPeople.length}, labels ${s.unmappedLabels.length}`].join('\n');
}

async function main(): Promise<void> {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    config: {type: 'string'}, 'dry-run': {type: 'boolean'}, flow: {type: 'string'}, reason: {type: 'string'}, pair: {type: 'string'}, help: {type: 'boolean'},
    json: {type: 'boolean'}, dir: {type: 'string'}, pairs: {type: 'string'}, create: {type: 'boolean'}, kind: {type: 'string'}, side: {type: 'string'}, out: {type: 'string'}, plan: {type: 'string'}, rule: {type: 'string'}, archived: {type: 'string'}, limit: {type: 'string'}, 'confirm-no-counterpart': {type: 'boolean'}
  }});
  if (values.help || !positionals.length) {
    console.log('jt-sync <version|check-config|whoami|status|pause|resume|once|run|reactivate|propose-users|propose-fields|backup|soak|adopt-plan|adopt-apply|intent> --config FILE [--dry-run] [--flow NAME] [--reason TEXT] [--pair ID] [--json]');
    console.log('Every command except version needs --config FILE. With an approved flows registry (JT_SYNC_APPROVED_FLOWS, or /etc/jt-sync-engine/approved-flows.json when present) the flow must match one of its entries; without one, the configuration alone decides (one board, one project, both on the allowlist).');
    console.log('check-config --config FILE validates the configuration (Jira site, ids, allowlist, approved flow when a registry is configured, paths without control characters) and prints its flow, ids and paths as one JSON object. It opens no state file and sends no request.');
    console.log('status prints a summary; status --json prints everything for machines. backup [--dir DIR] copies the state consistently while the engine runs and keeps the newest five.');
    console.log('soak init --pairs N | soak step [--create | --kind KIND --side trello|jira] | soak report [--json] | soak finish: soak driver for a test board, with its own state file (configuration section soak with allowBoardId and allowProjectId of this flow).');
    console.log('reactivate --pair ID stores both current sides as baseline, lifts suspension and field holds, and writes nothing. Stop the engine first.');
    console.log('propose-users reads board members and assignable Jira users, matches them by name and prints a user map proposal. It writes nothing.');
    console.log('propose-fields reads board fields and Jira field metadata of the configured issue type and prints names and ids only. It writes nothing.');
    console.log('adopt-plan --config FILE --out DIR reads a board and a project with GET requests only and writes adoption-plan.json and adoption-report.md to DIR (outside the repository). No write gate, no state file.');
    console.log('adopt-apply --config FILE --plan FILE [--rule trello-leads|last-change-wins] [--archived suspended|skip] [--dry-run] [--limit N] imports the mutual pairs of a plan into the state file and replaces the Unito footers. Defaults: adoption.rule and adoption.archived of the configuration, else trello-leads and suspended. Stop the engine first. --dry-run only reads and prints.');
    console.log('intent list prints unresolved and held create intents with origin, age and reason. intent link INTENT DESTINATION stores the pair with a readable destination on the allowlisted board or project that carries the intent\'s origin marker. intent abandon INTENT --confirm-no-counterpart asserts that no counterpart exists; the origin becomes a new record again. link and abandon need the state file lock: stop the engine first.');
    console.log('pause/resume are global unless --flow is supplied. State defaults outside the repository.');
    return;
  }
  const command = positionals[0];
  if (command === 'version') { console.log(versionLine()); return; }
  const intentArity = {list: 2, link: 4, abandon: 3}[positionals[1] as 'list' | 'link' | 'abandon'];
  if (positionals.length !== (command === 'soak' ? 2 : command === 'intent' ? intentArity ?? -1 : 1) || !commands.includes(command)) throw new GateRefusal(command === 'intent' ? 'intent list | intent link INTENT DESTINATION | intent abandon INTENT --confirm-no-counterpart' : 'Unknown command');
  // Every command but version and --help reads one configuration; there is no default file.
  if (!values.config) throw new GateRefusal(`No configuration: ${command} needs --config FILE`);
  if (command === 'check-config') { console.log(JSON.stringify(configSummary(loadConfig(values.config)))); return; }
  if (command === 'adopt-apply') {
    if (!values['dry-run']) checkStateFlow(loadConfig(values.config)); // Before adopt-apply takes the state file.
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (!values.plan || limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) throw new GateRefusal('adopt-apply needs --config FILE --plan FILE [--rule trello-leads|last-change-wins] [--archived suspended|skip] [--dry-run] [--limit N]');
    const {result, requests, options} = await runAdoptApply(values.config, values.plan, {rule: values.rule, archived: values.archived, dryRun: !!values['dry-run'], limit, log: line => console.log(line)});
    for (const line of formatApply(result, options)) console.log(line);
    if (options.dryRun) console.log(`Requests: ${requests}`);
    return;
  }
  if (command === 'adopt-plan') {
    // Read only by construction: no WriteGate, no Store, transports that refuse every method but GET.
    if (!values.out) throw new GateRefusal('adopt-plan needs --config FILE --out DIR');
    const result = await runAdoptPlan(values.config, values.out, line => console.log(line));
    console.log(`Requests: ${result.requests.map(r => `${r.provider} ${r.requestsSent} (429: ${r.rateLimited})`).join('; ')}`);
    console.log(`Wrote ${result.plan} and ${result.report}`);
    return;
  }
  const config = loadConfig(values.config, values['dry-run']);
  if (command === 'soak') return soak(config, positionals[1], values);
  if (values.flow && values.flow !== config.flow) throw new Error('Unknown flow');
  const store = new Store(config.stateFile);
  try { refuseOtherFlows(config, store); } catch (error) { store.close(); throw error; }
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let runtime: ReturnType<typeof createRuntime> | undefined;
  try {
    if (command === 'status') {
      const status = store.status(config.flow, config.jira.site);
      console.log(values.json ? JSON.stringify({version, ...status as object}, null, 2) : formatStatus(config, store, status as StatusView));
      return;
    }
    if (command === 'intent' && positionals[1] === 'list') {
      const rows = listIntents(config, store);
      console.log(values.json ? JSON.stringify(rows, null, 2) : rows.map(r => `${r.id} ${r.status} ${r.origin} -> ${r.destination}, ${r.ageMinutes} min, "${redactText(r.title.slice(0, 60))}": ${r.reason || '-'}`).join('\n') || 'No unresolved intents');
      return;
    }
    if (command === 'intent' && positionals[1] === 'abandon') {
      if (!values['confirm-no-counterpart']) throw new GateRefusal('intent abandon needs --confirm-no-counterpart: you assert that no counterpart of this origin exists');
      store.acquireLock(); // Never races a running engine.
      console.log(abandonIntent(config, store, positionals[2]));
      return;
    }
    if (command === 'backup') { console.log(await backupState(config, store, values.dir)); return; }
    if (command === 'pause') { store.pause(values.flow ?? '*', values.reason ?? 'Operator pause'); console.log('Paused'); return; }
    if (command === 'resume') { store.resume(values.flow ?? '*'); console.log('Resumed'); return; }
    runtime = createRuntime(config, store, {signal: abort.signal, log: console.log});
    if (command === 'whoami') {
      for (const provider of ['jira', 'trello'] as const) {
        const client = runtime[provider];
        if (client) console.log(`${provider}: ${await client.identity()}`);
        else { console.error(runtime.missing[provider]); process.exitCode = 1; }
      }
      return;
    }
    const clients = requireClients(runtime);
    if (command === 'propose-fields') {
      console.log(JSON.stringify(proposeFields(await clients.trello.customFields(), await clients.jira.availableFields()), null, 2));
      return;
    }
    if (command === 'propose-users') {
      // Names and ids only; the clients never return e-mail addresses.
      const owner = {trello: await clients.trello.account(), jira: await clients.jira.account()};
      console.log(JSON.stringify(proposeUsers(await clients.trello.members(), await clients.jira.assignable(), config.users, owner), null, 2));
      return;
    }
    if (command === 'intent') {
      store.acquireLock(); // Never races a running engine.
      console.log(await linkIntent(config, store, runtime, positionals[2], positionals[3]));
      return;
    }
    if (command === 'reactivate') {
      const pair = Number(values.pair);
      if (!Number.isSafeInteger(pair) || pair < 1) throw new GateRefusal('reactivate needs --pair ID');
      store.acquireLock(); // Never races a running engine.
      console.log(`Pair ${pair} reactivated without a write; baselines stored for ${(await reactivatePair(config, store, runtime, pair)).join(', ')}`);
      return;
    }
    const engine = new Engine(config, store, runtime);
    if (command === 'once') { store.acquireLock(); await engine.cycle(abort.signal); console.log('Cycle complete'); }
    else {
      console.log(`${versionLine()}: run started, flow ${config.flow}, polling every ${config.pollIntervalMs / 1000} s${config.dryRun ? ', dry run' : ''}`);
      await engine.run(abort.signal, safeMessage, {log: line => console.log(line)});
      console.log('run stopped');
    }
  } catch (error) { if (!abort.signal.aborted) throw error; }
  finally {
    try {runtime?.flushCounters();}
    finally {
      store.close();
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  }
}

/** What check-config prints, as one JSON object: names, ids and paths, never a credential value. The host scripts parse it field by field. */
function configSummary(config: SyncConfig): Record<string, string | boolean> {
  return {flow: config.flow, projectKey: config.jira.projectKey, projectId: config.jira.projectId, boardShortLink: config.trello.boardShortLink,
    boardId: config.trello.boardId, stateFile: config.stateFile, jiraCredentials: config.jira.credentialsFile,
    trelloCredentials: config.trello.credentialsFile, dryRun: config.dryRun, soak: !!config.soak};
}
/** One state file serves one flow on one Jira site: a configuration never opens the state of another flow or Jira site. */
function refuseOtherFlows(config: SyncConfig, store: Store): void {
  const others = store.otherFlows(config.flow);
  if (others.length) throw new GateRefusal(`State file ${config.stateFile} holds flow ${others.join(', ')}, not ${config.flow}`);
  const storedSite = store.cursor<string>(config.flow, 'jiraSite');
  if (storedSite && storedSite !== config.jira.site) throw new GateRefusal(`State file ${config.stateFile} belongs to Jira site ${storedSite}, not ${config.jira.site}`);
}
function checkStateFlow(config: SyncConfig, stateFile = config.stateFile): void {
  if (!existsSync(stateFile)) return;
  const store = new Store(stateFile);
  try { refuseOtherFlows({...config, stateFile}, store); } finally { store.close(); }
}

async function soak(config: SyncConfig, action: string, values: {pairs?: string; create?: boolean; json?: boolean; kind?: string; side?: string}): Promise<void> {
  if (!['init', 'step', 'report', 'finish'].includes(action)) throw new GateRefusal('Unknown soak command');
  if (values.kind !== undefined && !(editKinds as readonly string[]).includes(values.kind) || values.side !== undefined && !['trello', 'jira'].includes(values.side)) throw new GateRefusal(`--kind is one of ${editKinds.join(', ')}; --side is trello or jira`);
  // Both state files the soak opens, the engine's and its own, before any soak work.
  checkStateFlow(config);
  if (config.soak) checkStateFlow(config, config.soak.stateFile);
  const driver = new Soak(config, {lock: action !== 'report'});
  try {
    if (action === 'init') await driver.init(Number(values.pairs ?? 8), console.log);
    else if (action === 'step') await driver.step({forceCreate: values.create, kind: values.kind as EditKind | undefined, side: values.side as Side | undefined}, console.log);
    else if (action === 'finish') { if (!await driver.finish(console.log)) process.exitCode = 1; }
    else {
      const result = driver.report();
      console.log(values.json ? JSON.stringify(result, null, 2) : formatReport(result));
      if (!result.healthy) process.exitCode = 1;
    }
  } finally { driver.close(); }
}

main().catch(error => { report(error); process.exitCode = 1; });
