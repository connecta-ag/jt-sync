// Browser-free checks of the advisory explorer's runner (scripts/explore.mjs): outcome classification, required
// observations from the fixture's event log, argument refusal and the retention cap of .local/explore/.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classify, expectedHttp, LIMITS, observeHolds, parseArgs, planPrune, prune, REQUIRED, unexpectedHttp } from './explore.mjs';

const all = Object.fromEntries(REQUIRED.map(name => [name, true]));
const clean = { runner: { exitCode: 0, states: 120 }, violations: [], http: [], observations: all };

test('classify: four distinct outcomes', () => {
  assert.equal(classify(clean).verdict, 'pass');
  const incomplete = classify({ ...clean, observations: { ...all, actionOverlap: false, repeatedCheck: false } });
  assert.deepEqual([incomplete.verdict, incomplete.missing], ['incomplete', ['actionOverlap', 'repeatedCheck']]);
  assert.equal(classify({ ...clean, violations: [{ property: 'editsSurvive' }] }).verdict, 'violation');
  assert.equal(classify({ ...clean, http: ['500 internal GET /api/v1/flows'] }).verdict, 'violation');
  assert.equal(classify({ ...clean, runner: { exitCode: 2, states: 9 } }).verdict, 'violation');
  // A violation outranks missing observations: the run stopped at the first one.
  assert.equal(classify({ ...clean, violations: [{ property: 'semanticChecks' }], observations: {} }).verdict, 'violation');
  for (const runner of [{ exitCode: 0, states: 120, error: 'Missing or unreadable trace' }, { exitCode: 1, states: 40 }, { exitCode: 0, states: 0 }, { exitCode: null, states: 0, error: 'spawn failed' }])
    assert.equal(classify({ ...clean, runner, violations: [{ property: 'x' }] }).verdict, 'runner_failure', JSON.stringify(runner));
});

test('observeHolds: overlap needs Flow B requests during the hold, 250 ms+ discovery duration, correlated guided hold ID and clean completion', () => {
  const hold = (id, kind, during, { timedOut = false, status = 200, heldMs = 260 } = {}) => [
    { t: 1, type: 'held', hold: id, kind, flow: 'demo' },
    { t: 2, type: 'released', hold: id, kind, flow: 'demo', timedOut, heldMs, during },
    { t: 3, type: 'completed', hold: id, kind, flow: 'demo', status }];
  assert.deepEqual(observeHolds([...hold('a', 'discovery', ['GET /api/v1/flows/ops/config']), ...hold('b', 'action', ['GET /api/v1/flows/ops'])],
    { discovery: { hold: 'a', flowB: 'ops' }, action: { hold: 'b', flowB: 'ops' } }),
    { discoveryOverlap: true, discoveryReleasedAfterSwitch: true, actionOverlap: true, actionReleasedAfterSwitch: true });
  assert.deepEqual(observeHolds([...hold('a', 'discovery', []), ...hold('b', 'action', ['GET /api/v1/flows/ops'], { timedOut: true })]),
    { discoveryOverlap: false, discoveryReleasedAfterSwitch: false, actionOverlap: true, actionReleasedAfterSwitch: false });
  assert.equal(observeHolds(hold('a', 'discovery', ['GET /api/v1/flows/ops'], { status: 499 })).discoveryReleasedAfterSwitch, false, 'aborted request');
  assert.equal(observeHolds(hold('a', 'discovery', ['GET /api/v1/flows/ops'], { heldMs: 120 })).discoveryReleasedAfterSwitch, false, 'discovery hold shorter than 250 ms');
  // An aborted guided hold cannot be rescued by a separate passing free hold.
  const mixed = [...hold('guided-1', 'discovery', ['GET /api/v1/flows/ops/config'], { status: 499 }), ...hold('free-2', 'discovery', ['GET /api/v1/flows/ops/config'])];
  assert.equal(observeHolds(mixed, { discovery: { hold: 'guided-1', flowB: 'ops' } }).discoveryReleasedAfterSwitch, false, 'free hold cannot mask failed guided hold');
  assert.equal(observeHolds(hold('a', 'discovery', ['GET /api/v1/flows/staging/config']), { discovery: { hold: 'a', flowB: 'ops' } }).discoveryOverlap, false, 'overlap must match Flow B');
});

test('HTTP errors: only the narrow expected refusals are excused', () => {
  const events = [
    { type: 'http_error', status: 409, code: 'job_running', request: 'POST /api/v1/flows/staging/credentials/use-shared' },
    { type: 'http_error', status: 400, code: 'bad_request', request: 'PUT /api/v1/alerts/config' },
    { type: 'http_error', status: 409, code: 'config_changed', request: 'POST /api/v1/flows/demo/config/validate' },
    { type: 'http_error', status: 400, code: 'no_changes', request: 'PUT /api/v1/flows/demo/config' }];
  assert.deepEqual(expectedHttp(events), ['409 job_running POST /api/v1/flows/staging/credentials/use-shared', '400 bad_request PUT /api/v1/alerts/config']);
  assert.deepEqual(unexpectedHttp(events), ['409 config_changed POST /api/v1/flows/demo/config/validate', '400 no_changes PUT /api/v1/flows/demo/config']);
});

test('parseArgs: refuses target URLs and unknown options', () => {
  assert.deepEqual(parseArgs([]), { viewport: 'desktop', seconds: 60 });
  assert.deepEqual(parseArgs(['--mobile', '--seconds', '300']), { viewport: 'mobile', seconds: 300 });
  assert.throws(() => parseArgs(['https://jt-sync.example.com']), /refusing target/);
  assert.throws(() => parseArgs(['127.0.0.1:8080']), /refusing target/);
  assert.throws(() => parseArgs(['--seconds', '1']), /unknown argument/);
});

const run = (n, verdict = 'pass', bytes = 1000, finding = undefined) => ({ id: `20261220-1200${String(n).padStart(2, '0')}-abcd`, bytes, verdict, finding });

test('planPrune: keeps the last 5 runs', () => {
  const runs = [1, 2, 3, 4, 5, 6, 7].map(n => run(n));
  assert.deepEqual(planPrune(runs, LIMITS), [run(1).id, run(2).id]);
  assert.deepEqual(planPrune(runs.slice(0, 5), LIMITS), []);
});

test('planPrune: 1 GB is the cap when it is smaller', () => {
  const big = [1, 2, 3, 4].map(n => run(n, 'pass', 400 * 1024 ** 2));
  assert.deepEqual(planPrune(big, LIMITS), [run(1).id, run(2).id], 'two newest runs fit in 1 GB');
});

test('planPrune: never prunes an open violation or the current run', () => {
  const runs = [run(1, 'violation'), run(2, 'violation', 1000, 'closed'), run(3, 'incomplete'), run(4), run(5, 'runner_failure'), run(6), run(7), run(8)];
  assert.deepEqual(planPrune(runs, LIMITS), [run(2).id, run(3).id, run(4).id]);
  const huge = [run(1, 'violation', 2 * 1024 ** 3), run(2, 'pass', 2 * 1024 ** 3)];
  assert.deepEqual(planPrune(huge, LIMITS, run(2).id), [], 'the current run stays even above the cap');
});

test('prune: deletes run directories on disk, ignores foreign entries', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-explore-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [n, verdict] of [[1, 'violation'], [2, 'pass'], [3, 'pass'], [4, 'incomplete'], [5, 'pass'], [6, 'pass'], [7, null]]) {
    mkdirSync(join(dir, run(n).id));
    writeFileSync(join(dir, run(n).id, 'trace.bin'), Buffer.alloc(64));
    if (verdict) writeFileSync(join(dir, run(n).id, 'summary.json'), JSON.stringify({ verdict, ...(verdict === 'violation' ? { finding: 'open' } : {}) }));
  }
  mkdirSync(join(dir, 'notes'));
  assert.deepEqual(prune(dir, LIMITS, run(7).id), [run(2).id, run(3).id]);
  assert.deepEqual(readdirSync(dir).sort(), [run(1).id, run(4).id, run(5).id, run(6).id, run(7).id, 'notes'].sort());
});
