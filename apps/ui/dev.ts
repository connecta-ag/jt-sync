// pnpm ui:dev: the UI server on 127.0.0.1:8787 plus the Vite dev server (hot reload) that proxies /api to it.
// Without JT_SYNC_UI_ETC it serves demo data seeded into .local/ui-demo/ (rebuilt on every start).
// Host actions (start, stop, reactivate, update-config) run against a simulated action helper: it streams the same
// NDJSON lines as the production helper; a simulated reactivate lifts the pair's suspension and held fields in the
// local state file, a simulated update-config writes the validated config.json into the local etc directory.
// VS4 onboarding: the demo has shared credentials (fake values) and an unsynced board and project (ACME Relaunch);
// prepare-dry-run writes the registry entry, the configuration and a fake plan with its dry-run output, activate-flow
// checks the plan hash and gives the flow a state file with one completed cycle, cancel-draft and remove-flow delete.
// Settings discovery always reads the simulated Jira and Trello of test/fake-providers.ts: no live provider call.
// VS5: the demo's credential files hold fake values (shared, demo and ops share one account, mobile-app has its own,
// staging has no Trello file); whoami runs against the fake providers. set-credentials and use-shared-credentials write
// the local files (a shared rotation fans out by fingerprint). Alerts: a local webhook receiver on 127.0.0.1:8788 prints
// every payload; enter http://127.0.0.1:8788/hook on /alerts.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createServer as createVite } from 'vite';
import { AlertService } from './server/alerts.ts';
import { providerReader } from './server/discovery.ts';
import { CREDENTIAL_FILES, fingerprintFile, flowCredentialDir, sharedCredentialDir } from './server/fingerprint.ts';
import { discoverFlows } from './server/flows.ts';
import { createHandler } from './server/http.ts';
import { loadInstanceConfig } from './server/instance.ts';
import { JobStore, type ActionTransport } from './server/jobs.ts';
import { Store } from '../sync/store.ts';
import { FAKE_CREDENTIALS, FAKE_CREDENTIALS_ALT, fakeEnv, fakeProviders, writeFakeAdoption } from './test/fake-providers.ts';
import { seedFixture, TEST_JIRA_SITE } from './test/seed.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const env = process.env, apiPort = Number(env.JT_SYNC_UI_API_PORT ?? 8787);
let etcDir = env.JT_SYNC_UI_ETC, stateDir = env.JT_SYNC_UI_STATE;
if (!etcDir) {
  const demo = `${root}.local/ui-demo`;
  rmSync(demo, {recursive: true, force: true});
  ({etcDir, stateDir} = seedFixture(demo));
  // Mode 600 as the engine requires; fake values only.
  const writeEnv = (dir: string, provider: 'jira' | 'trello', alt = false) => { mkdirSync(dir, {recursive: true}); writeFileSync(join(dir, CREDENTIAL_FILES[provider]), fakeEnv(provider, alt ? FAKE_CREDENTIALS_ALT : FAKE_CREDENTIALS)); chmodSync(join(dir, CREDENTIAL_FILES[provider]), 0o600); };
  for (const dir of [join(etcDir, 'shared'), join(etcDir, 'flows', 'demo'), join(etcDir, 'flows', 'ops')]) { writeEnv(dir, 'jira'); writeEnv(dir, 'trello'); }
  writeEnv(join(etcDir, 'flows', 'mobile-app'), 'jira', true); writeEnv(join(etcDir, 'flows', 'mobile-app'), 'trello', true);
  writeEnv(join(etcDir, 'flows', 'staging'), 'jira');
  console.log(`demo data: ${demo}`);
}
const { config: instance, lockedByEnv: instanceLockedByEnv } = loadInstanceConfig(etcDir!, { env, allowLocalHttp: true });
const source = {etcDir: etcDir!, stateDir, systemctl: false, instance};
const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
const simulated: ActionTransport = async (request, onData) => {
  const out = (value: object) => onData(JSON.stringify(value) + '\n');
  const log = (line: string) => out({type: 'log', line});
  log(`${request.action} ${request.flow}${request.pairId ? ` pair ${request.pairId}` : ''} requested by ${request.operator} (simulated helper)`);
  log('host lock held');
  const steps = {start: ['units enabled and started', 'waiting for a completed cycle', 'first cycle complete'], stop: ['stopping backup timer, backup service and engine', 'stopped'],
    reactivate: ['flow runs: stopping it for the reactivation', 'stopped', `reactivate --pair ${request.pairId}`, 'starting flow again', 'first cycle complete'],
    'update-config': ['installed configuration backed up', 'flow runs: stopping it to install the configuration', 'installing the configuration (checked with the installed release)',
      'configuration valid', `configuration changed: flows/${request.flow}/config.json`, 'starting flow with the new configuration', 'first cycle complete'],
    'prepare-dry-run': [`registry entry for flow ${request.flow} approved by ${request.operator}`, `credentials of ${request.credentialSource} copied to flows/${request.flow}`,
      'installing the stopped configuration', 'adoption plan: GET requests only', 'adoption dry run: GET requests only, no state file'],
    'activate-flow': ['adoption plan verified', 'applying the verified plan', 'Footers written', `starting flow ${request.flow}`, 'first cycle complete'],
    'cancel-draft': [`flow ${request.flow} stopped and disabled`, `removed flows/${request.flow} (configuration and credentials)`, 'adoption files deleted', 'registry entry removed'],
    'remove-flow': [`flow ${request.flow} stopped and disabled`, `removed flows/${request.flow} (configuration and credentials)`, 'registry entry removed; state file and backups kept'],
    'set-credentials': [`${request.provider} credentials written`, 'strict check passed'],
    'use-shared-credentials': [`shared ${request.providers?.join(' and ')} credentials checked`]}[request.action];
  for (const step of steps) { await wait(700); log(step); }
  const flowDir = join(source.etcDir, 'flows', request.flow), adoption = join(stateDir!, 'adoption', request.flow), registryFile = join(source.etcDir, 'approved-flows.json');
  const registry = () => existsSync(registryFile) ? JSON.parse(readFileSync(registryFile, 'utf8')) as {version: 1; flows: Record<string, unknown>[]} : {version: 1 as const, flows: []};
  const unregister = () => { const r = registry(); writeFileSync(registryFile, JSON.stringify({...r, flows: r.flows.filter(e => e.flow !== request.flow)}, null, 2)); };
  if (request.action === 'prepare-dry-run') {
    const c = JSON.parse(request.configJson!);
    const r = registry();
    r.flows = [...r.flows.filter(e => e.flow !== request.flow), {flow: request.flow, label: request.label, boardId: c.trello.boardId, boardShortLink: c.trello.boardShortLink,
      jiraSite: c.jira.site, projectId: c.jira.projectId, projectKey: c.jira.projectKey, issueType: c.jira.issueType, approvedBy: request.operator, approvedAt: new Date().toISOString()}];
    writeFileSync(registryFile, JSON.stringify(r, null, 2));
    mkdirSync(flowDir, {recursive: true});
    writeFileSync(join(flowDir, 'config.json'), JSON.stringify(c, null, 2) + '\n');
    rmSync(adoption, {recursive: true, force: true});
    const sha = writeFakeAdoption(adoption, {board: {id: c.trello.boardId, name: request.label!, shortLink: c.trello.boardShortLink}, project: {id: c.jira.projectId, key: c.jira.projectKey, name: request.label!}, jiraSite: c.jira.site});
    log(`planSha256 ${sha}`);
  }
  if (request.action === 'activate-flow') {
    const sha = createHash('sha256').update(readFileSync(join(adoption, 'adoption-plan.json'))).digest('hex');
    if (sha !== request.planSha256) return out({type: 'done', ok: false, exitCode: 2, message: 'refused: the adoption plan changed since the dry run you reviewed (simulated)'});
    if (request.configJson) writeFileSync(join(flowDir, 'config.json'), JSON.stringify(JSON.parse(request.configJson), null, 2) + '\n');
    const store = new Store(join(stateDir!, `${request.flow}.sqlite`));
    const now = new Date();
    store.setCursor(request.flow, 'enabledAt', now.toISOString());
    store.setCursor(request.flow, 'completedCycles', 1);
    store.setCursor(request.flow, 'lastCycle', {id: 'first', startedAt: now.toISOString(), finishedAt: now.toISOString(), status: 'complete'});
    store.close();
  }
  const credentialDir = (flow: string) => flow === 'shared' ? sharedCredentialDir(source.etcDir) : flowCredentialDir(source.etcDir, flow);
  if (request.action === 'set-credentials') {
    const provider = request.provider!, text = provider === 'jira' ? `JIRA_EMAIL=${request.email}\nJIRA_API_TOKEN=${request.apiToken}\n` : `TRELLO_API_KEY=${request.apiKey}\nTRELLO_API_TOKEN=${request.apiToken}\n`;
    const write = (flow: string) => { mkdirSync(credentialDir(flow), {recursive: true}); writeFileSync(join(credentialDir(flow), CREDENTIAL_FILES[provider]), text, {mode: 0o600}); log(`${flow}: ${provider} credentials updated (${fingerprintFile(credentialDir(flow), provider)})`); };
    const before = fingerprintFile(credentialDir('shared'), provider);
    const affected = request.flow === 'shared' && before ? discoverFlows(source).map(f => f.flow).filter(flow => fingerprintFile(credentialDir(flow), provider) === before) : [];
    write(request.flow);
    for (const flow of affected) { write(flow); log(`${flow}: restarted (simulated)`); }
  }
  if (request.action === 'use-shared-credentials') for (const provider of request.providers ?? []) {
    writeFileSync(join(credentialDir(request.flow), CREDENTIAL_FILES[provider]), readFileSync(join(credentialDir('shared'), CREDENTIAL_FILES[provider])), {mode: 0o600});
    log(`${request.flow}: shared ${provider} credentials copied`);
  }
  if (request.action === 'cancel-draft') { rmSync(flowDir, {recursive: true, force: true}); rmSync(adoption, {recursive: true, force: true}); unregister(); }
  if (request.action === 'remove-flow') { rmSync(flowDir, {recursive: true, force: true}); unregister(); }
  if (request.action === 'update-config') writeFileSync(join(source.etcDir, 'flows', request.flow, 'config.json'), JSON.stringify(JSON.parse(request.configJson!), null, 2) + '\n');
  if (request.action === 'reactivate') {
    const file = discoverFlows(source).find(flow => flow.flow === request.flow)?.stateFile;
    if (file) {
      const db = new DatabaseSync(file);
      try { db.prepare('UPDATE baselines SET held_reason=NULL WHERE pair_id=?').run(request.pairId!); db.prepare('DELETE FROM suspended_pairs WHERE pair_id=?').run(request.pairId!); }
      finally { db.close(); }
    }
  }
  out({type: 'done', ok: true, exitCode: 0, message: `${request.action} of ${request.flow} done (simulated)`});
};
const providers = fakeProviders({delayMs: 250});
const alertDir = stateDir ?? `${root}.local/ui-dev-alerts`;
mkdirSync(alertDir, {recursive: true});
const alerts = new AlertService({dir: alertDir, source, allowLocalHttp: true, publicUrl: `http://127.0.0.1:${env.PORT ?? 5173}`, log: console.log});
alerts.start();
const api = createServer(createHandler({...source, webDir: `${root}dist/ui/web`, systemctl: env.JT_SYNC_UI_SYSTEMCTL_OFF !== '1' && process.platform === 'linux',
  startedAt: Date.now(), log: console.log, jobs: new JobStore(simulated, console.log), allowLocalOrigins: true, instanceLockedByEnv,
  discovery: cfg => providerReader(FAKE_CREDENTIALS, providers.fetch, cfg.jira.site || instance.jiraSite || TEST_JIRA_SITE), providerFetch: providers.fetch, alerts}));
await new Promise<void>(done => api.listen(apiPort, '127.0.0.1', done));
// The local alert webhook: prints each payload.
const hook = createServer((req, res) => { let body = ''; req.on('data', chunk => body += chunk).on('end', () => { console.log(`webhook received: ${body}`); res.writeHead(204).end(); }); });
await new Promise<void>(done => hook.listen(Number(env.JT_SYNC_UI_HOOK_PORT ?? 8788), '127.0.0.1', done));
console.log(`alert webhook receiver: http://127.0.0.1:${env.JT_SYNC_UI_HOOK_PORT ?? 8788}/hook`);
const vite = await createVite({configFile: `${root}apps/ui/web/vite.config.ts`, server: {port: Number(env.PORT ?? 5173), host: env.HOST ?? '127.0.0.1'}});
await vite.listen();
vite.printUrls();
