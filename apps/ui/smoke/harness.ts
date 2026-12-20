// Test-only host for pnpm ui:smoke: the real createHandler (with its CSP) serving the built dist/ui/web/ on
// 127.0.0.1:0, against a fresh seeded temp dir, the simulated providers and action helper (no delays) and a loopback
// alert webhook receiver. Never imported by dist/ui/server.mjs.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlertService } from '../server/alerts.ts';
import { providerReader } from '../server/discovery.ts';
import { createHandler } from '../server/http.ts';
import { loadInstanceConfig } from '../server/instance.ts';
import { JobStore } from '../server/jobs.ts';
import { FAKE_CREDENTIALS, fakeProviders } from '../test/fake-providers.ts';
import { TEST_JIRA_SITE } from '../test/seed.ts';
import { seedDemo, simulatedActions } from '../test/simulated-host.ts';

export interface SmokeHost { base: string; hookUrl: string; hookBodies: string[]; close(): Promise<void> }

const listen = (server: Server) => new Promise<string>(done => server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  done(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`);
}));
const shut = (server: Server | undefined) => new Promise<void>(done => {
  if (!server?.listening) return done();
  server.closeAllConnections();
  server.close(() => done());
});

export async function startSmokeHost(): Promise<SmokeHost> {
  const webDir = fileURLToPath(new URL('../../../dist/ui/web', import.meta.url));
  assert.ok(existsSync(join(webDir, 'index.html')), 'run pnpm ui:build first');
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-ui-smoke-'));
  let app: Server | undefined, hook: Server | undefined;
  const close = async () => { await Promise.all([shut(app), shut(hook)]); rmSync(dir, { recursive: true, force: true }); };
  try {
    const { etcDir, stateDir } = seedDemo(dir);
    const { config: instance, lockedByEnv: instanceLockedByEnv } = loadInstanceConfig(etcDir, { env: {}, allowLocalHttp: true });
    const source = { etcDir, stateDir, systemctl: false, instance };
    const providers = fakeProviders({ delayMs: 0 });
    const quiet = () => {};
    const alerts = new AlertService({ dir: stateDir, source, allowLocalHttp: true, publicUrl: 'http://127.0.0.1', log: quiet });
    app = createServer(createHandler({ ...source, webDir, startedAt: Date.now(), log: quiet, jobs: new JobStore(simulatedActions(source, 0), quiet),
      allowLocalOrigins: true, instanceLockedByEnv, alerts, providerFetch: providers.fetch,
      discovery: cfg => providerReader(FAKE_CREDENTIALS, providers.fetch, cfg.jira.site || instance.jiraSite || TEST_JIRA_SITE) }));
    const hookBodies: string[] = [];
    hook = createServer((req, res) => { let body = ''; req.on('data', chunk => body += chunk).on('end', () => { hookBodies.push(body); res.writeHead(204).end(); }); });
    const [base, hookBase] = await Promise.all([listen(app), listen(hook)]);
    const health = await fetch(`${base}/api/v1/health`);
    assert.equal(health.status, 200, 'health check before launching the browser');
    assert.equal((await health.json() as { ok: boolean }).ok, true);
    return { base, hookUrl: `${hookBase}/hook`, hookBodies, close };
  } catch (error) {
    await close();
    throw error;
  }
}
