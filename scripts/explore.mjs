// pnpm explore / pnpm explore:mobile: advisory, local-only Bombadil exploration of the built Web UI against the
// test-only loopback fixture (apps/ui/test/explore-fixture.ts) with apps/ui/explore/spec.ts. Never part of pnpm test,
// verify:changed or CI. Writes .local/explore/<run-id>/ (trace.bin, run.log, events.ndjson, summary.json) and prunes
// older runs to the last 5 or 1 GB, whichever is smaller, keeping every run with an open violation.
// Verdicts: pass (0), runner_failure (1), violation (2), incomplete (3). Run with tsx (the fixture is TypeScript).
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const EXPLORE_DIR = join(root, '.local', 'explore');
export const LIMITS = { maxRuns: 5, maxBytes: 1024 ** 3 };
export const EXIT = { pass: 0, runner_failure: 1, violation: 2, incomplete: 3 };
export const VIEWPORTS = { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } };
export const REQUIRED = ['discoveryOverlap', 'discoveryReleasedAfterSwitch', 'discoveryRaceMatchesFlowB', 'actionOverlap', 'actionReleasedAfterSwitch',
  'actionRaceMatchesFlowB', 'freeExploration', 'repeatedCheck'];
const RUN_ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

/** Only --mobile and --seconds <n>: the runner starts its own fixture and refuses any target URL. */
export function parseArgs(argv) {
  const options = { viewport: 'desktop', seconds: 60 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mobile') options.viewport = 'mobile';
    else if (arg === '--seconds' && /^\d+$/.test(argv[i + 1] ?? '') && Number(argv[i + 1]) >= 10) options.seconds = Number(argv[++i]);
    else if (/^[a-z]+:\/\//i.test(arg) || /^(localhost|\d+\.\d+\.\d+\.\d+)/.test(arg)) throw new Error(`explore runs only against its own loopback fixture; refusing target ${arg}`);
    else throw new Error(`unknown argument ${arg} (use --mobile, --seconds <n>)`);
  }
  return options;
}

/** Required observations from the fixture's event log: the held Flow A response overlapped Flow B requests. */
export function observeHolds(events, guidedHolds = {}) {
  const seen = { discoveryOverlap: false, discoveryReleasedAfterSwitch: false, actionOverlap: false, actionReleasedAfterSwitch: false };
  const holds = new Map();
  for (const event of events) {
    if (event.type === 'held') holds.set(event.hold, { ...event });
    const hold = holds.get(event.hold);
    if (!hold) continue;
    if (event.type === 'released') Object.assign(hold, { released: true, timedOut: event.timedOut, heldMs: event.heldMs, during: event.during ?? [] });
    if (event.type === 'completed') Object.assign(hold, { completed: true, status: event.status });
  }
  for (const kind of ['discovery', 'action']) {
    const expected = guidedHolds?.[kind];
    const candidates = expected ? [holds.get(expected.hold)].filter(h => h && h.kind === kind) : [...holds.values()].filter(h => h.kind === kind);
    for (const hold of candidates) {
      if (!hold.released || !hold.completed) continue;
      const overlap = expected?.flowB
        ? hold.during.some(req => req.includes(`/flows/${expected.flowB}`))
        : hold.during.length > 0;
      const longEnough = kind !== 'discovery' || (hold.heldMs ?? 0) >= 250;
      seen[`${kind}Overlap`] ||= overlap;
      seen[`${kind}ReleasedAfterSwitch`] ||= overlap && longEnough && !hold.timedOut && hold.status < 400;
    }
  }
  return seen;
}

/**
 * API answers of 400 and above that the fixture recorded. Expected, narrowly, and shown by the page as an error notice:
 * - 409 job_running: the server refuses a second job for a flow whose job still runs (often the held one).
 * - 400 on the forms that take typed text (alerts, instance, credentials, onboarding): generated text is refused (the
 *   reject direction). The settings editor is not on this list: it validates first and never sends an invalid apply.
 */
const REFUSED_INPUT = /^(PUT \/api\/v1\/(alerts\/config|instance|credentials\/[a-z0-9-]+)|POST \/api\/v1\/(credentials\/test|onboarding\/[a-z-]+))$/;
const expected = event => (event.status === 409 && event.code === 'job_running' && /^(POST|PUT) \/api\/v1\//.test(event.request))
  || (event.status === 400 && ['bad_request', 'invalid_instance', 'invalid_credentials'].includes(event.code) && REFUSED_INPUT.test(event.request));
const httpLines = events => events.map(event => `${event.status} ${event.code ?? 'error'} ${event.request}`);
export const unexpectedHttp = events => httpLines(events.filter(event => event.type === 'http_error' && !expected(event)));
export const expectedHttp = events => httpLines(events.filter(event => event.type === 'http_error' && expected(event)));

/**
 * runner: { error?, exitCode, states } (exitCode of bombadil browser test: 0 done, 2 violation, other failure)
 * violations: [{ property, ... }] from the trace; http: unexpected API errors; observations: REQUIRED name -> boolean.
 */
export function classify({ runner, violations, http, observations }) {
  if (runner.error || ![0, 2].includes(runner.exitCode) || !runner.states) {
    return { verdict: 'runner_failure', reason: runner.error ?? (runner.states ? `bombadil exited with ${runner.exitCode}` : 'trace has no states'), missing: [] };
  }
  if (violations.length || http.length || runner.exitCode === 2) return { verdict: 'violation', reason: [...violations.map(v => v.property), ...http].join('; ') || 'bombadil reported a violation', missing: [] };
  const missing = REQUIRED.filter(name => !observations[name]);
  return missing.length ? { verdict: 'incomplete', reason: `missing ${missing.join(', ')}`, missing } : { verdict: 'pass', reason: 'all required observations, no violation', missing: [] };
}

/**
 * Run IDs to delete, oldest first. The current run and every open violation are kept and count toward both caps; the
 * newest other runs fill what is left of the last maxRuns runs and maxBytes.
 */
export function planPrune(runs, { maxRuns, maxBytes } = LIMITS, current = null) {
  const kept = run => run.id === current || (run.verdict === 'violation' && run.finding !== 'closed');
  let count = 0, bytes = 0;
  for (const run of runs.filter(kept)) { count++; bytes += run.bytes; }
  const remove = [];
  for (const run of runs.filter(run => !kept(run)).sort((a, b) => b.id.localeCompare(a.id))) {
    if (count < maxRuns && bytes + run.bytes <= maxBytes) { count++; bytes += run.bytes; }
    else remove.push(run.id);
  }
  return remove.reverse();
}

// lstat: a symlink counts as itself, so pruning never follows it out of .local/explore/ or loops.
const sizeOf = path => { const stat = lstatSync(path); return stat.isDirectory() ? readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0) : stat.size; };
/** The runs under dir with size and verdict; a run without a readable summary counts as prunable. */
export function listRuns(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(id => RUN_ID.test(id)).map(id => {
    let summary = {};
    try { summary = JSON.parse(readFileSync(join(dir, id, 'summary.json'), 'utf8')); } catch {}
    return { id, bytes: sizeOf(join(dir, id)), verdict: summary.verdict ?? null, finding: summary.finding ?? null };
  });
}
export function prune(dir, limits = LIMITS, current = null) {
  const remove = planPrune(listRuns(dir), limits, current);
  for (const id of remove) rmSync(join(dir, id), { recursive: true, force: true });
  return remove;
}

// ---- The run ------------------------------------------------------------------------------------------------------
const stamp = date => date.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
const git = (...args) => { try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
function buildId(dir) {
  const hash = createHash('sha256');
  const walk = path => statSync(path).isDirectory() ? readdirSync(path).sort().flatMap(name => walk(join(path, name))) : [path];
  for (const file of walk(dir)) hash.update(relative(dir, file)).update(readFileSync(file));
  return hash.digest('hex').slice(0, 16);
}
const bombadil = join(root, 'node_modules', '.bin', 'bombadil');

/** Streams the trace's states; keeps the evidence this run produced, never the screenshots. */
async function readTrace(trace, origin) {
  const reader = spawn(bombadil, ['trace', '--json', trace], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  reader.stderr.on('data', chunk => stderr += chunk);
  const closed = new Promise(done => reader.on('close', done));
  const result = { states: 0, paths: new Set(), actions: {}, probes: {}, escapes: 0, freeActions: 0, violations: [], last: null };
  for await (const line of createInterface({ input: reader.stdout })) {
    const record = JSON.parse(line);
    if (!record.metadata) continue;
    const { action, state, snapshots, violations } = record.metadata;
    if (new URL(state.url).origin !== origin) throw new Error(`trace left the fixture: ${state.url}`);
    result.states++;
    const page = snapshots.find(snapshot => snapshot.name === 'page')?.value;
    result.paths.add(new URL(state.url).pathname);
    const type = !action ? null : typeof action === 'string' ? action : Object.keys(action)[0];
    if (type) result.actions[type] = (result.actions[type] ?? 0) + 1;
    if (type === 'Custom') { const kind = action.Custom.arguments?.[0] ?? action.Custom.args?.[0]; result.probes[kind] = (result.probes[kind] ?? 0) + 1; }
    if (type === 'PressKey' && action.PressKey.code === 27) result.escapes++;
    const guidedDone = ['discovery-race', 'action-race'].every(kind => result.last?.passed?.includes(kind));
    if (type && type !== 'Custom' && guidedDone) result.freeActions++;
    for (const violation of violations ?? []) {
      if (!result.violations.some(v => v.property === violation.name)) {
        result.violations.push({ property: violation.name, state: record.index, url: state.url, page, previous: result.last, detail: violation });
      }
    }
    if (page) result.last = page;
  }
  const code = await closed;
  if (code !== 0) throw new Error(`bombadil trace exited with ${code}: ${stderr.slice(-500)}`);
  return { ...result, paths: [...result.paths].sort() };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const viewport = VIEWPORTS[options.viewport];
  const runId = `${stamp(new Date())}-${randomBytes(2).toString('hex')}`;
  const runDir = join(EXPLORE_DIR, runId);
  mkdirSync(runDir, { recursive: true });
  const webDir = join(root, 'dist', 'ui', 'web');
  const startedAt = new Date();
  const summary = { runId, verdict: 'runner_failure', reason: '', commit: git('rev-parse', '--short=12', 'HEAD') + (git('status', '--porcelain') ? '-dirty' : ''),
    build: existsSync(webDir) ? buildId(webDir) : null, bombadil: JSON.parse(readFileSync(join(root, 'node_modules/@antithesishq/bombadil/package.json'), 'utf8')).version,
    fixture: null, viewport: { name: options.viewport, ...viewport }, budget: `${options.seconds}s`, startedAt: startedAt.toISOString(), durationMs: 0,
    states: 0, paths: [], actions: {}, probes: {}, escapes: 0, freeActions: 0, checks: { passed: [], rechecks: 0, failure: '' }, observations: {}, missing: [],
    violations: [], unexpectedHttp: [], expectedHttp: [], evidenceLog: [], artifacts: { trace: relative(root, join(runDir, 'trace.bin')), log: relative(root, join(runDir, 'run.log')) } };
  const runner = { exitCode: null, states: 0, error: undefined };
  let events = [], origin = '';
  try {
    const { startExploreFixture, FIXTURE_ID } = await import('../apps/ui/test/explore-fixture.ts');
    const eventsFile = join(runDir, 'events.ndjson');
    writeFileSync(eventsFile, '');
    const fixture = await startExploreFixture({ webDir, eventsFile });
    // Ctrl-C or a kill still stops Bombadil, closes the fixture and removes its temp dir.
    let child;
    const interrupt = signal => { child?.kill('SIGTERM'); void fixture.close().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143)); };
    process.once('SIGINT', interrupt).once('SIGTERM', interrupt);
    try {
      // The target is this fixture only: a loopback URL that answers health and this run's nonce.
      origin = new URL(fixture.base).origin;
      if (new URL(fixture.base).hostname !== '127.0.0.1') throw new Error(`fixture is not on loopback: ${fixture.base}`);
      const health = await (await fetch(`${fixture.base}/api/v1/health`)).json();
      const identity = await (await fetch(`${fixture.base}/__explore/identity`)).json();
      if (health.ok !== true || identity.fixture !== FIXTURE_ID || identity.nonce !== fixture.nonce) throw new Error('fixture identity check failed');
      summary.fixture = { id: FIXTURE_ID, uiCommit: health.commit };
      console.log(`explore ${runId}: ${options.viewport} ${viewport.width}x${viewport.height}, ${options.seconds}s against ${fixture.base}`);
      const args = ['browser', 'test', '--headless', '--exit-on-violation', '--width', String(viewport.width), '--height', String(viewport.height),
        '--time-limit', `${options.seconds}s`, '--output-path', join(runDir, 'trace.bin'), `${fixture.base}/`, join(root, 'apps/ui/explore/spec.ts')];
      runner.exitCode = await new Promise((done, fail) => {
        child = spawn(bombadil, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
        let log = '';
        child.stdout.on('data', chunk => log += chunk);
        child.stderr.on('data', chunk => log += chunk);
        child.on('error', fail);
        child.on('close', code => { writeFileSync(join(runDir, 'run.log'), log); done(code); });
      });
    } finally {
      process.off('SIGINT', interrupt).off('SIGTERM', interrupt);
      await fixture.close();
      events = readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    }
    const trace = await readTrace(join(runDir, 'trace.bin'), origin);
    runner.states = trace.states;
    Object.assign(summary, { states: trace.states, paths: trace.paths, actions: trace.actions, probes: trace.probes, escapes: trace.escapes, freeActions: trace.freeActions,
      violations: trace.violations, evidenceLog: trace.last?.log ?? [],
      checks: { passed: trace.last?.passed ?? [], guidedHolds: trace.last?.guidedHolds ?? {}, rechecks: trace.last?.rechecks ?? 0, failure: trace.last?.failure ?? '' } });
  } catch (error) {
    runner.error = error instanceof Error ? error.message : String(error);
  }
  summary.unexpectedHttp = unexpectedHttp(events);
  summary.expectedHttp = expectedHttp(events);
  const guidedHolds = summary.checks.guidedHolds ?? {};
  summary.observations = { ...observeHolds(events, guidedHolds),
    discoveryRaceMatchesFlowB: summary.checks.passed.includes('discovery-race') && !!guidedHolds.discovery,
    actionRaceMatchesFlowB: summary.checks.passed.includes('action-race') && !!guidedHolds.action,
    freeExploration: summary.freeActions >= 10, repeatedCheck: summary.checks.rechecks >= 1 };
  const { verdict, reason, missing } = classify({ runner, violations: summary.violations, http: summary.unexpectedHttp, observations: summary.observations });
  Object.assign(summary, { verdict, reason, missing, durationMs: Date.now() - startedAt.getTime() }, verdict === 'violation' ? { finding: 'open' } : {});
  writeFileSync(join(runDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  summary.pruned = prune(EXPLORE_DIR, LIMITS, runId);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const summary = await main();
  const { violations, evidenceLog, ...brief } = summary;
  console.log(JSON.stringify({ ...brief, violations: violations.map(({ property, state, url, page, previous }) => ({ property, state, url, page, previous })) }, null, 2));
  console.log(`explore ${summary.runId}: ${summary.verdict} (${summary.reason}); see ${relative(root, join(EXPLORE_DIR, summary.runId))}/summary.json`);
  process.exitCode = EXIT[summary.verdict];
}
