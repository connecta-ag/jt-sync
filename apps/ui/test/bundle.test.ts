// Checks the built artifact (pnpm ui:test builds it first): no npm imports, and the bundle serves the seeded fixture on
// Node 24 exactly as the source does. VS2: the bundle also writes pauses through the engine's Store (SQLite only).
// VS3: credentials are read only by settings discovery, over a GET-only transport; the engine's write path (WriteGate,
// provider clients, engine, transport with mutation permits) is not in the bundle at all.
// VS5: whoami checks reuse that GET-only transport; the one POST of the bundle is the alert webhook, which refuses
// Jira and Trello hosts before it sends.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FlowsResponse, HealthResponse, InstanceResponse } from '../server/api-types.ts';
import { seedFixture, TEST_JIRA_SITE } from './seed.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const bundle = join(root, 'dist/ui/server.mjs'), web = join(root, 'dist/ui/web');

test('dist/ui/server.mjs imports only node: built-ins and holds no provider write path', () => {
  assert.ok(existsSync(bundle), 'run pnpm ui:build first');
  const bundled = readFileSync(bundle, 'utf8');
  // VS4: the credential file names appear once, in CREDENTIAL_FILES (VS5: moved to fingerprint.ts; credential sources,
  // the paths of a new flow's configuration and the fingerprints); nothing else in the bundle names a credential file.
  const names = /CREDENTIAL_FILES = \{ jira: "jira\.env", trello: "trello\.env" \}/;
  assert.match(bundled, names);
  const text = bundled.replace(names, '');
  // The bundle's modules in order; esbuild marks each with a "// apps/..." line.
  const sections = text.split(/^(?=\/\/ apps\/\S+$)/m);
  const alerts = sections.filter(part => part.startsWith('// apps/ui/server/alerts.ts')).join('\n'), rest = sections.filter(part => !part.startsWith('// apps/ui/server/alerts.ts')).join('\n');
  for (const pattern of [/\.env["'`]/, /(jira|trello)\.env/, /\bcredentialsFile\b(?!\s*=)[^;]*readFile/, /WriteGate|mutationPermit|assertMutationPermit|scopeRead|\bdispatch\(/,
    /method:\s*["'`](POST|PUT|DELETE|PATCH)["'`]/])
    assert.ok(!pattern.test(rest), `bundle matches ${pattern}`);
  // VS5: the alert module holds the only POST (the webhook delivery), behind the Jira and Trello host refusal.
  assert.equal([...alerts.matchAll(/\bmethod:\s*["'`](POST|PUT|DELETE|PATCH)["'`]/g)].map(m => m[1]).join(), 'POST', 'one webhook POST');
  assert.ok(/\["atlassian\.net", "trello\.com"\]/.test(alerts), 'the Jira and Trello host refusal is bundled');
  const deliver = alerts.slice(alerts.indexOf('async deliver('), alerts.indexOf('method: "POST"'));
  assert.ok(deliver.includes('webhookRefusal(url'), 'every delivery checks the host again before the POST');
  assert.ok(!/api\.trello\.com|atlassian\.net\/rest/.test(alerts.replace(/\["atlassian\.net", "trello\.com"\]/, '')), 'the alert module names no provider endpoint');
  // Credential files are opened in two places: discovery's fileCredentials (the flow being edited or the onboarding
  // credential source) and VS5's readCredentialFile (whoami and fingerprints, values in memory only).
  assert.equal(text.match(/\breadCredentials\(/g)?.length, 4, 'the definition, two reads in fileCredentials, one in readCredentialFile');
  assert.ok(text.includes('Discovery is read-only'), 'the GET-only fetch guard is bundled');
  assert.equal([...text.matchAll(/\bmethod:\s*["'`]GET["'`]/g)].length, 1, 'one provider fetch, GET (discovery and whoami)');
  assertNodeOnlyBundle(text);
  // From apps/sync only the pure modules and the Store (SQLite): no provider client, credentials or engine code.
  const modules = [...text.matchAll(/^\/\/ (apps\/\S+)$/gm)].map(match => match[1]!);
  assert.deepEqual([...new Set(modules.filter(name => name.startsWith('apps/sync/')))].sort(),
    ['apps/sync/config.ts', 'apps/sync/credentials.ts', 'apps/sync/fields/propose.ts', 'apps/sync/intake.ts', 'apps/sync/redact.ts', 'apps/sync/store.ts', 'apps/sync/users.ts', 'apps/sync/version.ts']);
  assert.ok(existsSync(join(web, 'index.html')));
  assert.ok(readdirSync(join(web, 'assets')).some(name => name.endsWith('.js')));
  assert.ok(!/\.env|credentials/i.test(readdirSync(web, {recursive: true}).join('\n')));
});

function assertNodeOnlyBundle(text: string): string[] {
  const imports = [...text.matchAll(/^import\s.*?from\s+["']([^"']+)["']/gm), ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map(match => match[1]!);
  assert.ok(imports.length > 0);
  assert.deepEqual(imports.filter(name => !name.startsWith('node:')), []);
  assert.ok(!/\brequire\(/.test(text), 'no CommonJS require in the ESM bundle');
  assert.ok(!/fast-check|node:test|node:assert|^\/\/ node_modules\//m.test(text), 'no test dependency or npm module is bundled');
  return imports;
}

// The engine bundle is also checked inside apps/sync/build.ts (so pnpm sync:build / pnpm build enforce it even on a fresh tree).
test('dist/sync/jt-sync.mjs imports only node: built-ins and bundles no test tooling', t => {
  const engine = join(root, 'dist/sync/jt-sync.mjs');
  if (!existsSync(engine)) return t.skip('run pnpm sync:build first (sync:build also enforces this)');
  const imports = assertNodeOnlyBundle(readFileSync(engine, 'utf8'));
  assert.ok(imports.includes('node:sqlite'));
});

test('The bundle starts on Node 24 (systemd mode), reports its build and serves flows and the SPA', async t => {
  assert.match(process.version, /^v24\./);
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-ui-bundle-'));
  const seeded = seedFixture(dir);
  // Unreadable for this process: a read of the credential file would fail the requests below.
  const demoJiraEnv = join(seeded.etcDir, 'flows', 'demo', 'jira.env');
  chmodSync(demoJiraEnv, 0o000);
  const child = spawn(process.execPath, [bundle], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: {PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', JT_SYNC_UI_ETC: seeded.etcDir, JT_SYNC_UI_STATE: seeded.stateDir, JT_SYNC_UI_WEB_DIR: web, JT_SYNC_UI_SYSTEMCTL_OFF: '1',
      JT_SYNC_UI_ACTION_SOCKET: join(dir, 'no-helper.sock'), JT_SYNC_RUNTIME_MODE: 'systemd'}
  });
  let stderr = '';
  child.stderr.on('data', chunk => stderr += chunk);
  t.after(() => { child.kill(); chmodSync(demoJiraEnv, 0o600); rmSync(dir, {recursive: true, force: true}); });
  const base = await new Promise<string>((done, fail) => {
    let out = '';
    const timer = setTimeout(() => fail(new Error(`no listen line: ${out} ${stderr}`)), 10_000);
    child.stdout.on('data', chunk => { out += chunk; const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (match) { clearTimeout(timer); done(match[1]!); } });
    child.on('exit', code => { clearTimeout(timer); fail(new Error(`exited ${code}: ${stderr}`)); });
  });
  const health = await (await fetch(`${base}/api/v1/health`)).json() as HealthResponse;
  assert.equal(health.ok, true);
  assert.match(health.commit, /^[0-9a-f]{12}(-dirty)?$/);
  assert.ok(health.builtAt);
  assert.equal(health.flowCount, 4);
  const flows = await (await fetch(`${base}/api/v1/flows`)).json() as FlowsResponse;
  assert.deepEqual(flows.flows.map(flow => [flow.flow, flow.health]), [['demo', 'active'], ['mobile-app', 'paused'], ['ops', 'stale'], ['staging', 'never_started']]);
  const page = await fetch(`${base}/flows/demo`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<div id="root">/);
  // VS2: pause through the Store in the bundle, with the CSRF guard of a local (development) server.
  const headers = {'Content-Type': 'application/json', Origin: base, 'Sec-Fetch-Site': 'same-origin', 'X-Remote-User': 'bundle'};
  const pause = await fetch(`${base}/api/v1/flows/ops/pause`, {method: 'POST', headers, body: JSON.stringify({reason: 'bundle check'})});
  assert.equal(pause.status, 200, await pause.clone().text());
  assert.deepEqual((await pause.json() as {pause: unknown}).pause, [{scope: 'ops', reason: 'bundle check (by bundle)'}]);
  const all = await fetch(`${base}/api/v1/resume-all`, {method: 'POST', headers, body: '{}'});
  assert.equal(all.status, 200);
  const csrf = await fetch(`${base}/api/v1/pause-all`, {method: 'POST', headers: {...headers, Origin: 'https://evil.example'}, body: '{}'});
  assert.equal(csrf.status, 403);
  const job = await fetch(`${base}/api/v1/flows/ops/start`, {method: 'POST', headers, body: '{}'});
  assert.equal(job.status, 202, 'Accepted even though no helper socket exists; the job fails on its own');
  // VS3: the settings API without host paths; discovery behind the origin guard; missing credentials are a fixed text.
  const config = await fetch(`${base}/api/v1/flows/staging/config`);
  assert.equal(config.status, 200);
  assert.ok(!/\/var\/lib|\/etc\/jt-sync|\.env|stateFile|credentialsFile/.test(await config.text()));
  assert.equal((await fetch(`${base}/api/v1/flows/staging/discovery/statuses`, {headers: {'Sec-Fetch-Site': 'cross-site'}})).status, 403);
  const discovery = await fetch(`${base}/api/v1/flows/staging/discovery/statuses`, {headers: {'Sec-Fetch-Site': 'same-origin'}});
  assert.equal(discovery.status, 503);
  assert.ok(!/\/etc|\.env/.test(await discovery.text()));
  // VS4: onboarding without any complete credential source lists nothing and reads no provider.
  const sources = await fetch(`${base}/api/v1/onboarding/sources`, {headers: {'Sec-Fetch-Site': 'same-origin'}});
  assert.equal(sources.status, 200);
  const listed = await sources.json() as Record<string, unknown>;
  assert.deepEqual({...listed, readAt: undefined}, {readAt: undefined, credentialSource: null, credentialSources: [], boards: [], projects: []});
  // VS5: identities without any readable credential file read no provider and name no path; flows carry no fingerprint.
  const credentials = await fetch(`${base}/api/v1/credentials`, {headers: {'Sec-Fetch-Site': 'same-origin'}});
  assert.equal(credentials.status, 200);
  const identities = await credentials.text();
  assert.ok(!/\/etc|\/var\/lib|\.env|never-read/.test(identities), identities);
  assert.equal((await fetch(`${base}/api/v1/credentials`, {headers: {'Sec-Fetch-Site': 'cross-site'}})).status, 403);
  assert.ok(flows.flows.every(flow => flow.trelloTokenFingerprint === null));
  // VS5 alerts: Jira and Trello webhooks refused; the saved URL is masked and the file is mode 600.
  for (const url of [`${TEST_JIRA_SITE}/rest/api/3/issue`, 'https://api.trello.com/1/cards', 'https://evil.trello.com./x'])
    assert.equal((await fetch(`${base}/api/v1/alerts/config`, {method: 'PUT', headers, body: JSON.stringify({webhookUrl: url, enabled: true})})).status, 400, url);
  const saved = await fetch(`${base}/api/v1/alerts/config`, {method: 'PUT', headers, body: JSON.stringify({webhookUrl: 'https://hooks.example.invalid/services/T0/B0/secret-path', enabled: false})});
  assert.equal(saved.status, 200);
  assert.ok(!(await saved.text()).includes('secret-path'));
  assert.equal(statSync(join(seeded.stateDir, 'ui-alerts.json')).mode & 0o777, 0o600);
  assert.equal(stderr, '');
  assert.ok(!existsSync(join(seeded.stateDir, 'staging.sqlite')));
});

test('The bundle refuses non-loopback bind without authentication', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-ui-bind-'));
  const seeded = seedFixture(dir);
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const child = spawn(process.execPath, [bundle], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: {PATH: process.env.PATH, PORT: '0', HOST: '0.0.0.0', JT_SYNC_UI_ETC: seeded.etcDir, JT_SYNC_UI_STATE: seeded.stateDir, JT_SYNC_UI_WEB_DIR: web, JT_SYNC_UI_SYSTEMCTL_OFF: '1',
      JT_SYNC_RUNTIME_MODE: 'systemd'}
  });
  let stderr = '';
  child.stderr.on('data', chunk => stderr += chunk);
  const code = await new Promise<number | null>(resolve => child.on('exit', resolve));
  assert.equal(code, 1);
  assert.match(stderr, /Refusing to listen on non-loopback host "0\.0\.0\.0" without authentication/);
});

test('The bundle in supervisor mode (default): data directory 0700, first-run instance API, clean SIGTERM exit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-ui-supervisor-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const data = join(dir, 'data');
  const child = spawn(process.execPath, [bundle], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: {PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', JT_SYNC_DATA_DIR: data, JT_SYNC_ADMIN_PASSWORD: 'bundle-pass', JT_SYNC_UI_WEB_DIR: web,
      JT_SYNC_ENGINE_BUNDLE: join(dir, 'no-engine.mjs')}
  });
  let stderr = '', out = '';
  child.stderr.on('data', chunk => stderr += chunk);
  t.after(() => child.kill('SIGKILL'));
  const base = await new Promise<string>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`no listen line: ${out} ${stderr}`)), 10_000);
    child.stdout.on('data', chunk => { out += chunk; const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (match) { clearTimeout(timer); done(match[1]!); } });
    child.on('exit', code => { clearTimeout(timer); fail(new Error(`exited ${code}: ${stderr}`)); });
  });
  for (const sub of ['config', 'state']) assert.equal(statSync(join(data, sub)).mode & 0o777, 0o700, sub);
  assert.equal((await fetch(`${base}/api/v1/health`)).status, 200);
  assert.equal((await fetch(`${base}/api/v1/instance`)).status, 401);
  const authorization = `Basic ${Buffer.from('admin:bundle-pass').toString('base64')}`;
  const instance = await (await fetch(`${base}/api/v1/instance`, {headers: {authorization}})).json() as InstanceResponse;
  assert.deepEqual([instance.runtimeMode, instance.setupComplete, instance.jiraSite], ['supervisor', false, null]);
  const put = await fetch(`${base}/api/v1/instance`, {method: 'PUT', headers: {authorization, 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin'},
    body: JSON.stringify({jiraSite: TEST_JIRA_SITE})});
  assert.equal(put.status, 200);
  assert.equal(((await put.json()) as InstanceResponse).jiraSite, TEST_JIRA_SITE);
  assert.equal(statSync(join(data, 'config', 'instance.json')).mode & 0o777, 0o600);
  const flows = await (await fetch(`${base}/api/v1/flows`, {headers: {authorization}})).json() as FlowsResponse;
  assert.deepEqual(flows.flows, []);
  const code = await new Promise<number | null>(resolve => { child.removeAllListeners('exit'); child.on('exit', resolve); child.kill('SIGTERM'); });
  assert.equal(code, 0, stderr);
  assert.match(out, /supervisor mode, configuration in /);
  assert.equal(stderr, '');
});
