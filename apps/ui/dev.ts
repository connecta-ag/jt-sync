// pnpm ui:dev: the UI server on 127.0.0.1:8787 plus the Vite dev server (hot reload) that proxies /api to it.
// Without JT_SYNC_UI_ETC it serves demo data seeded into .local/ui-demo/ (rebuilt on every start).
// Host actions run against the simulated action helper of test/simulated-host.ts (log lines paced at 700 ms).
// Settings discovery, onboarding and whoami always read the simulated Jira and Trello of test/fake-providers.ts: no
// live provider call. Alerts: a local webhook receiver on 127.0.0.1:8788 prints every payload; enter
// http://127.0.0.1:8788/hook on /alerts.
import { mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createServer as createVite } from 'vite';
import { AlertService } from './server/alerts.ts';
import { providerReader } from './server/discovery.ts';
import { createHandler } from './server/http.ts';
import { loadInstanceConfig } from './server/instance.ts';
import { JobStore } from './server/jobs.ts';
import { FAKE_CREDENTIALS, fakeProviders } from './test/fake-providers.ts';
import { TEST_JIRA_SITE } from './test/seed.ts';
import { seedDemo, simulatedActions } from './test/simulated-host.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const env = process.env, apiPort = Number(env.JT_SYNC_UI_API_PORT ?? 8787);
let etcDir = env.JT_SYNC_UI_ETC, stateDir = env.JT_SYNC_UI_STATE;
if (!etcDir) {
  const demo = `${root}.local/ui-demo`;
  rmSync(demo, {recursive: true, force: true});
  ({etcDir, stateDir} = seedDemo(demo));
  console.log(`demo data: ${demo}`);
}
const { config: instance, lockedByEnv: instanceLockedByEnv } = loadInstanceConfig(etcDir!, { env, allowLocalHttp: true });
const source = {etcDir: etcDir!, stateDir, systemctl: false, instance};
const providers = fakeProviders({delayMs: 250});
const alertDir = stateDir ?? `${root}.local/ui-dev-alerts`;
mkdirSync(alertDir, {recursive: true});
const alerts = new AlertService({dir: alertDir, source, allowLocalHttp: true, publicUrl: `http://127.0.0.1:${env.PORT ?? 5173}`, log: console.log});
alerts.start();
const api = createServer(createHandler({...source, webDir: `${root}dist/ui/web`, systemctl: env.JT_SYNC_UI_SYSTEMCTL_OFF !== '1' && process.platform === 'linux',
  startedAt: Date.now(), log: console.log, jobs: new JobStore(simulatedActions({...source, stateDir: stateDir!}, 700), console.log), allowLocalOrigins: true, instanceLockedByEnv,
  discovery: cfg => providerReader(FAKE_CREDENTIALS, providers.fetch, cfg.jira.site || instance.jiraSite || TEST_JIRA_SITE), providerFetch: providers.fetch, alerts}));
await new Promise<void>(done => api.listen(apiPort, '127.0.0.1', done));
// The local alert webhook: prints each payload.
const hook = createServer((req, res) => { let body = ''; req.on('data', chunk => body += chunk).on('end', () => { console.log(`webhook received: ${body}`); res.writeHead(204).end(); }); });
await new Promise<void>(done => hook.listen(Number(env.JT_SYNC_UI_HOOK_PORT ?? 8788), '127.0.0.1', done));
console.log(`alert webhook receiver: http://127.0.0.1:${env.JT_SYNC_UI_HOOK_PORT ?? 8788}/hook`);
const vite = await createVite({configFile: `${root}apps/ui/web/vite.config.ts`, server: {port: Number(env.PORT ?? 5173), host: env.HOST ?? '127.0.0.1'}});
await vite.listen();
vite.printUrls();
