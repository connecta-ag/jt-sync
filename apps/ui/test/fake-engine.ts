// A stand-in for dist/sync/jt-sync.mjs in the supervisor tests (node --import tsx fake-engine.ts COMMAND --config FILE).
// It validates configurations with the engine's own loader (JT_SYNC_APPROVED_FLOWS), stores cycles in a real Store
// and backs up through the real backupState; provider work (adopt-plan, adopt-apply, reactivate) is simulated.
// Markers: <flow dir>/crash or pollIntervalMs 4242 → run exits 3 at once; <flow dir>/ignore-sigterm → run ignores SIGTERM;
// a plan for the board NEW_BOARD has pairs, any other board none; reactivate --pair 999 fails.
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { backupState } from '../../sync/backup.ts';
import { loadConfig } from '../../sync/config.ts';
import { Store } from '../../sync/store.ts';
import { NEW_BOARD, writeFakeAdoption } from './fake-providers.ts';

const {values, positionals} = parseArgs({allowPositionals: true, options: {
  config: {type: 'string'}, out: {type: 'string'}, plan: {type: 'string'}, 'dry-run': {type: 'boolean'}, pair: {type: 'string'},
  dir: {type: 'string'}, rule: {type: 'string'}, archived: {type: 'string'}, flow: {type: 'string'}
}});
const command = positionals[0], file = values.config!;
const config = loadConfig(file, command === 'adopt-plan' || !!values['dry-run']);
const flowDir = dirname(file);

if (command === 'run') {
  if (config.pollIntervalMs === 4242 || existsSync(join(flowDir, 'crash'))) { console.error('fake engine: simulated crash'); process.exit(3); }
  const store = new Store(config.stateFile);
  store.acquireLock();
  const startedAt = new Date().toISOString();
  const finishedAt = new Date().toISOString();
  store.enable(config.flow);
  store.setCursor(config.flow, 'completedCycles', (store.cursor<number>(config.flow, 'completedCycles') ?? 0) + 1);
  const completed = {id: randomUUID(), startedAt, finishedAt, status: 'complete'};
  store.setCursor(config.flow, 'lastCompletedCycle', completed);
  if (existsSync(join(flowDir, 'back-to-back'))) {
    store.setCursor(config.flow, 'lastCycle', {id: randomUUID(), startedAt: finishedAt, status: 'running'});
  } else {
    store.setCursor(config.flow, 'lastCycle', completed);
  }
  console.log(`run started, flow ${config.flow}`);
  console.log('GET https://api.trello.com/1/boards/x?key=fake-key-in-url&token=fake-token-in-url 200');
  if (existsSync(join(flowDir, 'ignore-sigterm'))) process.on('SIGTERM', () => console.log('ignoring SIGTERM'));
  else process.on('SIGTERM', () => { store.close(); console.log('run stopped'); process.exit(0); });
  setInterval(() => undefined, 60_000);
} else if (command === 'adopt-plan') {
  const out = values.out!, pairs = config.trello.boardShortLink === NEW_BOARD.shortLink;
  writeFakeAdoption(out, {board: {id: config.trello.boardId, name: 'Board', shortLink: config.trello.boardShortLink},
    project: {id: config.jira.projectId, key: config.jira.projectKey, name: 'Project'}, pairs, jiraSite: config.jira.site}, new Date(Date.now() - 2000));
  // Only the plan: the dry-run output is the supervisor's own kept output of the next command.
  for (const name of readdirSync(out)) if (name.startsWith('dry-run-')) rmSync(join(out, name));
  console.log('Wrote adoption-plan.json and adoption-report.md');
} else if (command === 'adopt-apply') {
  const plan = JSON.parse(readFileSync(values.plan!, 'utf8')) as {counts: {mutualPairs: number; repairablePairs: number}};
  const n = plan.counts.mutualPairs + plan.counts.repairablePairs;
  if (values['dry-run']) {
    console.log([
      `Dry run (nothing stored, nothing written): rule ${values.rule === 'last-change-wins' ? 'changed last wins' : 'Trello leads'}, archived pairs ${values.archived ?? 'suspended'}.`,
      `Pairs: ${n} would be adopted, 0 already adopted, 0 would be stored suspended (archived card), 0 deferred to the next run, 0 skipped, 0 held.`,
      `Footers to write: ${n} on cards, ${n} on issues; existing attachments shown as link lines: 0.`,
      `Engine writes expected in its first cycle: ${n} (budget 40).`,
      'Pairs repaired by rule or confirmed manually: 0.'].join('\n'));
  } else {
    const store = new Store(config.stateFile);
    store.acquireLock();
    store.setCursor(config.flow, 'adoptApplied', n);
    store.close();
    console.log(`Applied: ${n} pairs adopted`);
  }
} else if (command === 'reactivate') {
  if (values.pair === '999') { console.error('Unknown pair'); process.exit(1); }
  console.log(`Pair ${values.pair} reactivated without a write`);
} else if (command === 'resume') {
  const store = new Store(config.stateFile);
  try { store.resume(values.flow ?? '*'); console.log('Resumed'); } finally { store.close(); }
} else if (command === 'backup') {
  const store = new Store(config.stateFile);
  try { console.log(await backupState(config, store, values.dir)); } finally { store.close(); }
} else {
  console.error('fake engine: unknown command');
  process.exit(2);
}
