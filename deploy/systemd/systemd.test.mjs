// pnpm systemd:test: smoke tests of the systemd deployment without root or systemd. Checks the shell syntax, the
// unit files against the paths of host-lib.sh, and runs host-lib.sh and host-ui-action.sh in a temporary fake root
// with fake id and systemctl commands. Runs on Linux and macOS (bash 3.2 or newer); not part of sync:test.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const read = file => readFileSync(join(here, file), 'utf8');
const scripts = readdirSync(here).filter(file => file.endsWith('.sh')).sort();
const unitFiles = readdirSync(join(here, 'units')).sort();
const units = Object.fromEntries(unitFiles.map(file => [file, read(join('units', file))]));
const lib = read('host-lib.sh');
const setting = name => lib.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1].replace(/^"|"$/g, '');
const [APP, BASE, STATE, ETC] = ['APP', 'BASE', 'STATE', 'ETC'].map(setting);
const directives = (unit, key) => [...unit.matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))].map(match => match[1]);

test('every deploy script passes bash -n and runs strict', () => {
  assert.ok(scripts.includes('host-lib.sh') && scripts.includes('host-ui-action.sh'));
  for (const script of scripts) {
    execFileSync('bash', ['-n', join(here, script)]);
    assert.match(read(script), /^#!\/bin\/bash\n/, script);
    assert.match(read(script), /^set -euo pipefail$/m, script);
  }
});

test('the unit files are the ones host-lib.sh manages, each marked as ours', () => {
  const expand = value => value.replace(/\$(\w+)/g, (_, name) => expand(setting(name)));
  assert.deepEqual(expand(setting('ALL_UNIT_FILES')).split(/\s+/).sort(), unitFiles);
  assert.equal(unitFiles.length, 7);
  for (const [file, unit] of Object.entries(units)) {
    assert.ok(unit.startsWith(`${setting('MARK')}\n`), `${file}: first line is the install.sh marker`);
    // install.sh fills exactly these placeholders; nothing personal or host specific is committed.
    assert.deepEqual([...new Set(unit.match(/__[A-Z_]+__/g) ?? [])].filter(name => !['__NODE_BIN__', '__SOCKET_GROUP__'].includes(name)), [], file);
    assert.doesNotMatch(unit, /\/(?:home|Users|root)\/|~\//, file);
  }
  assert.match(read('install.sh'), /cp "\$HERE\/host-lib\.sh" "\$HERE\/host-ui-action\.sh" "\$tmp\/release\/"/);
});

test('services run hardened as the service user with the paths of host-lib.sh', () => {
  const hardened = ['NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes', 'PrivateDevices=yes', 'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes', 'ProtectKernelLogs=yes', 'ProtectControlGroups=yes', 'RestrictNamespaces=yes', 'RestrictSUIDSGID=yes', 'LockPersonality=yes',
    'CapabilityBoundingSet=', 'UMask=0077', `User=${APP}`, `Group=${APP}`, `ReadWritePaths=${STATE}`];
  const approved = `Environment=JT_SYNC_APPROVED_FLOWS=${ETC}/approved-flows.json`;
  const expected = {
    'jt-sync-engine@.service': [approved, `ExecStart=__NODE_BIN__ ${BASE}/current/jt-sync.mjs run --config ${ETC}/flows/%i/config.json`],
    'jt-sync-engine-backup@.service': [approved, `ExecStart=__NODE_BIN__ ${BASE}/current/jt-sync.mjs backup --config ${ETC}/flows/%i/config.json`],
    'jt-sync-ui.service': [`ExecStart=__NODE_BIN__ ${BASE}/current/ui/server.mjs`, `EnvironmentFile=${ETC}/ui.env`, `ReadOnlyPaths=${ETC}`],
  };
  for (const [file, lines] of Object.entries(expected)) {
    for (const line of [...hardened, ...lines]) assert.ok(units[file].split('\n').includes(line), `${file}: ${line}`);
    assert.deepEqual(directives(units[file], 'ExecStart').length, 1, file);
  }
  // The root helper: one instance per connection of its socket, which only root and the service group reach.
  const action = units['jt-sync-ui-action@.service'];
  for (const line of ['User=root', `ExecStart=/bin/bash ${BASE}/current/host-ui-action.sh`, 'StandardInput=socket', 'ProtectHome=yes', 'PrivateTmp=yes', 'PartOf=jt-sync-ui-action.socket']) {
    assert.ok(action.split('\n').includes(line), `jt-sync-ui-action@.service: ${line}`);
  }
  const jobs = readFileSync(join(here, '../../apps/ui/server/jobs.ts'), 'utf8').match(/DEFAULT_ACTION_SOCKET = '([^']+)'/)?.[1];
  assert.deepEqual(directives(units['jt-sync-ui-action.socket'], 'ListenStream'), [jobs]);
  assert.deepEqual(directives(units['jt-sync-ui.socket'], 'ListenStream'), ['/run/jt-sync-ui/api.sock']);
  for (const line of ['Accept=yes', 'SocketUser=root', `SocketGroup=${APP}`, 'SocketMode=0660']) assert.ok(units['jt-sync-ui-action.socket'].split('\n').includes(line), line);
  for (const line of [`SocketUser=${APP}`, 'SocketGroup=__SOCKET_GROUP__', 'SocketMode=0660']) assert.ok(units['jt-sync-ui.socket'].split('\n').includes(line), line);
  assert.deepEqual(directives(units['jt-sync-engine-backup@.timer'], 'OnCalendar'), ['daily']);
});

// ---- Fake root ---------------------------------------------------------------------------------
/**
 * A copy of the release (host-lib.sh, host-ui-action.sh, node-bin) whose fixed system paths point into a temporary
 * root, plus fake id and systemctl commands first on PATH. systemctl only records its arguments.
 */
function fakeRoot(t, {uid = 0} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jt-sync-systemd-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const current = join(root, 'opt/jt-sync-engine/current'), bin = join(root, 'bin');
  for (const dir of [current, bin, join(root, 'run'), join(root, 'etc/jt-sync-engine'), join(root, 'var/lib/jt-sync-engine')]) mkdirSync(dir, {recursive: true});
  let rewrites = 0;
  const rewrite = text => text.replace(/^(BASE|STATE|ETC|UNIT_DIR|WRAPPER|HOST_LOCK|UI_ACTION_TMP)=\//gm, (_, name) => { rewrites++; return `${name}=${root}/`; });
  writeFileSync(join(current, 'host-lib.sh'), rewrite(lib));
  writeFileSync(join(current, 'host-ui-action.sh'), rewrite(read('host-ui-action.sh')));
  assert.equal(rewrites, 7, 'every fixed system path of the helper is redirected into the fake root');
  writeFileSync(join(current, 'node-bin'), process.execPath);
  const log = join(root, 'systemctl.log');
  const shim = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  shim('id', `[ "$1" = -u ] && { echo ${uid}; exit 0; }; exec /usr/bin/id "$@"`);
  shim('systemctl', `echo "$*" >>'${log}'; [ "$1" = is-enabled ] && echo "\${FAKE_ENABLED:-disabled}"; exit 0`);
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, LC_ALL: 'C'};
  const bash = (args, input = '', extra = {}) => new Promise(resolve => {
    const child = execFile('bash', args, {env: {...env, ...extra}, cwd: root, timeout: 20_000}, (error, stdout, stderr) => resolve({code: error ? error.code : 0, stdout, stderr}));
    child.stdin.end(input);
  });
  const systemctl = () => { try { return readFileSync(log, 'utf8'); } catch { return ''; } };
  return {root, current, bash, systemctl};
}

test('host-lib.sh: wait_cycle accepts a completed cycle that started after the start time, and only that', async t => {
  const f = fakeRoot(t);
  const since = '2026-12-20T10:00:00'; // date -u +%Y-%m-%dT%H:%M:%S, without a zone
  const cycle = (startedAt, status = 'complete') => ({status, startedAt, finishedAt: `${startedAt.slice(0, -1)}.900Z`});
  // as_flow answers from a list of status files, one per call (counted in a file: it runs in a subshell); sleep only counts.
  const run = answers => f.bash(['-c', `. "$1"
    as_flow() { n=$(($(cat "$ANSWERS.n" 2>/dev/null || echo 0) + 1)); echo "$n" >"$ANSWERS.n"; cat "$ANSWERS.$n" 2>/dev/null || cat "$ANSWERS.last"; }
    sleep() { echo slept >>"$ANSWERS.sleeps"; }
    code=0; wait_cycle "$2" demo || code=$?; echo "sleeps $(cat "$ANSWERS.sleeps" 2>/dev/null | wc -l | tr -d ' ') code $code"`, 'wait', join(f.current, 'host-lib.sh'), since], '', {
    ANSWERS: (() => {
      const base = join(f.root, `answers-${Math.random().toString(36).slice(2)}`);
      answers.forEach((answer, i) => writeFileSync(`${base}.${i === answers.length - 1 ? 'last' : i + 1}`, typeof answer === 'string' ? answer : JSON.stringify(answer)));
      return base;
    })(),
  });
  const results = await Promise.all([
    // The engine is already in its next cycle: the completed one counts.
    run([{lastCycle: cycle('2026-12-20T10:01:00Z', 'running'), lastCompletedCycle: cycle('2026-12-20T10:00:05Z')}]),
    run([{lastCycle: cycle('2026-12-20T10:00:00Z'), lastCompletedCycle: null}]),
    run(['not json', {lastCycle: cycle('2026-12-20T10:00:00Z', 'running')}, {lastCompletedCycle: cycle('2026-12-20T10:02:00Z')}]),
    // Cycles of the previous run, failed cycles and unreadable answers never count.
    run([{lastCycle: cycle('2026-12-20T09:59:59Z'), lastCompletedCycle: cycle('2026-12-20T09:59:00Z')}]),
    run([{lastCycle: cycle('2026-12-20T10:05:00Z', 'failed'), lastCompletedCycle: null}]),
    run(['']),
  ]);
  const [running, last, third, old, failed, empty] = results;
  assert.equal(running.stdout, 'first cycle complete at 2026-12-20T10:00:05.900Z (flow demo)\nsleeps 0 code 0\n');
  assert.equal(last.stdout, 'first cycle complete at 2026-12-20T10:00:00.900Z (flow demo)\nsleeps 0 code 0\n');
  assert.equal(third.stdout, 'first cycle complete at 2026-12-20T10:02:00.900Z (flow demo)\nsleeps 2 code 0\n');
  for (const result of [old, failed, empty]) {
    assert.equal(result.stdout, 'no completed cycle within 120 seconds; read: journalctl -u jt-sync-engine@demo.service -n 50\nsleeps 24 code 1\n');
  }
});

test('host-lib.sh: flow names and enablement states', async t => {
  const f = fakeRoot(t);
  const names = ['demo', 'a', '0-flow', 'a'.repeat(32), '', '-demo', 'Demo', 'a'.repeat(33), 'soak', 'shared', 'new', '../etc', 'a/b', 'a.b', 'a b', 'demo\n'];
  const {stdout} = await f.bash(['-c', `. "$1"; shift; for name in "$@"; do if valid_flow "$name"; then echo ok; else echo no; fi; done
    for state in enabled enabled-runtime static disabled masked; do if FAKE_ENABLED=$state unit_enabled x.service; then echo "$state yes"; else echo "$state no"; fi; done`, 'names', join(f.current, 'host-lib.sh'), ...names]);
  const lines = stdout.trim().split('\n');
  assert.deepEqual(lines.slice(0, names.length), ['ok', 'ok', 'ok', 'ok', ...Array(names.length - 4).fill('no')]);
  assert.deepEqual(lines.slice(names.length), ['enabled yes', 'enabled-runtime yes', 'static no', 'disabled no', 'masked no']);
});

test('host-ui-action.sh refuses invalid flows, traversal, unknown actions and fields before any host change', async t => {
  const f = fakeRoot(t);
  const config = JSON.stringify({flow: 'demo'});
  const cases = [
    [{action: 'start', flow: '../etc'}, 'invalid flow name'],
    [{action: 'stop', flow: 'demo/../../x'}, 'invalid flow name'],
    [{action: 'start', flow: 'Demo'}, 'invalid flow name'],
    [{action: 'start', flow: 'soak'}, 'invalid flow name'],
    [{action: 'start', flow: 'shared'}, 'invalid flow name'],
    [{action: 'remove-flow', flow: ''}, 'invalid flow name'],
    [{action: 'start', flow: 'a'.repeat(33)}, 'invalid flow name'],
    [{action: 'delete-flow', flow: 'demo'}, 'unknown action'],
    [{action: 'shell', flow: 'demo'}, 'unknown action'],
    [{action: 'start', flow: 'demo', command: 'id'}, 'unknown field for start'],
    [{action: 'prepare-dry-run', flow: 'demo', label: 'unit', credentialSource: '../shared', configJson: config}, 'credentialSource must be shared or another flow'],
    [{action: 'update-config', flow: 'demo', configJson: JSON.stringify({flow: '../demo'})}, 'configJson names another flow'],
    [{action: 'set-credentials', flow: 'shared', provider: 'jira', email: 'unit@example.invalid', apiToken: '$(id)'}, 'credential values must be one line'],
    [{action: 'reactivate', flow: 'demo', pairId: '1;id'}, 'pairId must be an integer'],
    [{action: 'complete-adoption', flow: 'demo', rule: 'trello-leads'}, 'unknown field for complete-adoption'],
    [{action: 'complete-adoption', flow: '../etc'}, 'invalid flow name'],
    [{action: 'complete-adoption', flow: 'demo'}, `flow demo is not added (no ${f.root}/etc/jt-sync-engine/flows/demo)`],
    ['not json', 'request is not JSON'],
    ['', 'empty request'],
    // A valid request for a flow that is not installed: refused by the library, inside the fake root.
    [{action: 'start', flow: 'demo'}, `flow demo is not added (no ${f.root}/etc/jt-sync-engine/flows/demo)`],
  ];
  const results = await Promise.all(cases.map(([request]) => f.bash([join(f.current, 'host-ui-action.sh')], `${typeof request === 'string' ? request : JSON.stringify(request)}\n`)));
  results.forEach(({code, stdout}, i) => {
    const lines = stdout.trim().split('\n').map(line => JSON.parse(line)), done = lines.at(-1);
    assert.equal(code, 2, JSON.stringify(cases[i][0]));
    assert.equal(done.type, 'done');
    assert.equal(done.ok, false);
    assert.ok(done.message.startsWith('refused: ') && done.message.includes(cases[i][1]), `${done.message} should name: ${cases[i][1]}`);
  });
  assert.equal(f.systemctl(), '', 'no unit was touched');
  assert.deepEqual(readdirSync(join(f.root, 'run')), [], 'no lock or temporary directory was created');
  assert.deepEqual(readdirSync(join(f.root, 'etc/jt-sync-engine')), [], 'no flow, registry or credential file was written');
});

test('host-ui-action.sh refuses to run without root', async t => {
  const f = fakeRoot(t, {uid: 1000});
  const {code, stdout} = await f.bash([join(f.current, 'host-ui-action.sh')], `${JSON.stringify({action: 'start', flow: 'demo'})}\n`);
  assert.equal(code, 2);
  assert.match(JSON.parse(stdout.trim().split('\n').at(-1)).message, /^refused: run as root/);
  assert.equal(f.systemctl(), '');
});

test('host-ui-action.sh complete-adoption succeeds for an unpaused adopted flow (empty fourth state line under set -e)', async t => {
  const f = fakeRoot(t);
  const {DatabaseSync} = await import('node:sqlite');
  const flowDir = join(f.root, 'etc/jt-sync-engine/flows/demo');
  const adoptionDir = join(f.root, 'var/lib/jt-sync-engine/adoption/demo');
  mkdirSync(flowDir, {recursive: true});
  mkdirSync(adoptionDir, {recursive: true});
  writeFileSync(join(flowDir, 'config.json'), '{"flow":"demo"}\n');
  writeFileSync(join(adoptionDir, 'adoption-plan.json'), '{"counts":{"mutualPairs":1,"repairablePairs":0}}\n');
  const db = new DatabaseSync(join(f.root, 'var/lib/jt-sync-engine/demo.sqlite'));
  db.exec(`CREATE TABLE pairs (id INTEGER PRIMARY KEY, flow TEXT, card_id TEXT);
    CREATE TABLE pair_evidence (pair_id INTEGER, established TEXT);
    CREATE TABLE suspended_pairs (pair_id INTEGER, reason TEXT);
    CREATE TABLE held_fields (provider TEXT, record_id TEXT, field TEXT);
    CREATE TABLE flow_state (flow TEXT PRIMARY KEY, paused INTEGER, reason TEXT);
    INSERT INTO pairs VALUES (1, 'demo', 'cccccccccccccccccccccccc');
    INSERT INTO pair_evidence VALUES (1, 'adopted');`);
  db.close();
  // Patch the fake-root copy to run without real sudo/chown/systemd units while keeping ADOPTION_JS and complete_adoption intact.
  const helperPath = join(f.current, 'host-ui-action.sh');
  const libPath = join(f.current, 'host-lib.sh');
  writeFileSync(libPath, readFileSync(libPath, 'utf8') + '\nowner_of() { printf "root:%s\\n" "$APP"; }\ncommand -v sha256sum >/dev/null 2>&1 || sha256sum() { shasum -a 256 "$@"; }\nas_user() { "$@"; }\nwith_host_lock() { :; }\nflow_running() { return 1; }\nadopt_flow() { say "stub adopt_flow $*"; }\n');
  // 1. Unpaused adopted flow (empty fourth state line under set -e).
  let {code, stdout} = await f.bash([helperPath], `${JSON.stringify({action: 'complete-adoption', flow: 'demo', operator: 'alice'})}\n`);
  let lines = stdout.trim().split('\n').map(line => JSON.parse(line));
  let done = lines.at(-1);
  assert.equal(code, 0, stdout);
  assert.equal(done.ok, true);
  assert.match(done.message, /^adoption of flow demo completed \(plan [0-9a-f]{12}\)$/);
  assert.ok(lines.some(l => l.type === 'log' && l.line === 'stub adopt_flow demo apply'));
  // 2. Missing state file (also has empty fourth line) refuses cleanly as "was never adopted".
  rmSync(join(f.root, 'var/lib/jt-sync-engine/demo.sqlite'));
  ({code, stdout} = await f.bash([helperPath], `${JSON.stringify({action: 'complete-adoption', flow: 'demo', operator: 'alice'})}\n`));
  done = stdout.trim().split('\n').map(line => JSON.parse(line)).at(-1);
  assert.equal(code, 2, stdout);
  assert.match(done.message, /was never adopted/);
});
