// jt-sync-ui: the web UI server (pnpm start: node dist/ui/server.mjs).
// Supervisor mode (default): the server runs the flow engines itself (supervisor.ts) and keeps everything in one data
// directory, JT_SYNC_DATA_DIR (default ~/.local/share/jt-sync): config/ (instance.json, approved-flows.json, enabled-flows.json,
// shared/, flows/<flow>/) and state/ (<flow>.sqlite, adoption/, backups/, alert files). JT_SYNC_UI_ETC and
// JT_SYNC_UI_STATE override the two halves; JT_SYNC_ENGINE_BUNDLE the engine (default dist/sync/jt-sync.mjs).
// systemd mode (socket activation, or JT_SYNC_RUNTIME_MODE=systemd): fd 3 (jt-sync-ui.socket) or TCP, host actions
// through the root helper socket JT_SYNC_UI_ACTION_SOCKET (default /run/jt-sync-ui-action/action.sock), unit states
// from systemctl (JT_SYNC_UI_SYSTEMCTL_OFF=1 in development), configuration in /etc/jt-sync-engine.
// Mutating requests must come from JT_SYNC_UI_ORIGIN (comma-separated) or instance.publicUrl (localhost is also
// accepted in development). TCP on HOST:PORT (default 127.0.0.1:8787), behind a reverse proxy or built-in Basic Auth.
// No npm runtime dependencies: Node built-ins and pure and Store modules of apps/sync only.
import { existsSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { version } from '../../sync/version.ts';
import { AlertService } from './alerts.ts';
import type { RuntimeMode } from './api-types.ts';
import { assertSafeBind, AuthConfigError, isLoopbackHost, loadAuthConfig } from './auth.ts';
import { createHandler } from './http.ts';
import { InstanceConfigError, loadInstanceConfig } from './instance.ts';
import { DEFAULT_ACTION_SOCKET, JobStore, socketTransport } from './jobs.ts';
import { Supervisor } from './supervisor.ts';

const env = process.env;
const log = (line: string) => console.log(line);
const fatal = (message: string): never => { console.error(`jt-sync-ui: ${message}`); process.exit(1); };
const activated = Number(env.LISTEN_FDS) >= 1 && (!env.LISTEN_PID || Number(env.LISTEN_PID) === process.pid);
if (env.JT_SYNC_RUNTIME_MODE && !['supervisor', 'systemd'].includes(env.JT_SYNC_RUNTIME_MODE)) fatal('JT_SYNC_RUNTIME_MODE must be supervisor or systemd');
const runtimeMode: RuntimeMode = activated || env.JT_SYNC_RUNTIME_MODE === 'systemd' ? 'systemd' : 'supervisor';
const supervised = runtimeMode === 'supervisor';
const host = env.HOST || '127.0.0.1';
const port = Number(env.PORT ?? 8787);
const dataDir = resolve(env.JT_SYNC_DATA_DIR || join(homedir(), '.local', 'share', 'jt-sync'));
const etcDir = supervised ? resolve(env.JT_SYNC_UI_ETC || join(dataDir, 'config')) : env.JT_SYNC_UI_ETC || '/etc/jt-sync-engine';
const stateDir = supervised ? resolve(env.JT_SYNC_UI_STATE || join(dataDir, 'state')) : env.JT_SYNC_UI_STATE || undefined;
const dev = env.NODE_ENV !== 'production' && !activated && isLoopbackHost(host);

let loadedInstance: ReturnType<typeof loadInstanceConfig>;
let auth: ReturnType<typeof loadAuthConfig>;
try {
  if (supervised) for (const dir of [etcDir, stateDir!]) mkdirSync(dir, {recursive: true, mode: 0o700});
  loadedInstance = loadInstanceConfig(etcDir, { env, allowLocalHttp: dev });
  auth = loadAuthConfig(env);
  assertSafeBind({ host, activated, auth, allowInsecureNoAuth: env.JT_SYNC_ALLOW_INSECURE_NO_AUTH === '1' });
} catch (error) {
  if (error instanceof InstanceConfigError || error instanceof AuthConfigError) fatal(error.message);
  if ((error as NodeJS.ErrnoException).code) fatal(`cannot create the data directory (${(error as NodeJS.ErrnoException).code})`);
  throw error;
}

// The engine bundle: next to the server bundle (dist/ui/server.mjs → dist/sync/jt-sync.mjs) or, from source, in dist/.
const engineBundle = env.JT_SYNC_ENGINE_BUNDLE ? resolve(env.JT_SYNC_ENGINE_BUNDLE)
  : [new URL('../sync/jt-sync.mjs', import.meta.url), new URL('../../../dist/sync/jt-sync.mjs', import.meta.url)].map(url => fileURLToPath(url)).find(existsSync)
    ?? fileURLToPath(new URL('../sync/jt-sync.mjs', import.meta.url));
const supervisor = supervised ? new Supervisor({etcDir, stateDir: stateDir!, engine: [engineBundle], log}) : undefined;

const { config: instance, lockedByEnv: instanceLockedByEnv } = loadedInstance;
const source = {
  etcDir,
  stateDir,
  systemctl: !supervised && env.JT_SYNC_UI_SYSTEMCTL_OFF !== '1',
  ...(supervisor ? {unitStates: (units: string[]) => supervisor.unitStates(units)} : {}),
  instance
};
const envOrigins = (env.JT_SYNC_UI_ORIGIN ?? '').split(',').map(origin => origin.trim()).filter(Boolean);
const origins = envOrigins.length ? envOrigins : (instance.publicUrl ? [instance.publicUrl] : []);
// VS5: alert settings and reported keys next to the state files (the service's only writable directory); checked every 60 s.
const alerts = new AlertService({
  dir: stateDir || '/var/lib/jt-sync-engine',
  source,
  allowLocalHttp: dev,
  publicUrl: instance.publicUrl ?? origins[0] ?? null,
  log
});
const stopAlerts = alerts.start();
const server = createServer(createHandler({
  ...source,
  // The release keeps the bundle at ui/server.mjs and the web app at ui/web/.
  webDir: env.JT_SYNC_UI_WEB_DIR || fileURLToPath(new URL('./web/', import.meta.url)),
  startedAt: Date.now(),
  log,
  jobs: new JobStore(supervisor ? supervisor.actionTransport() : socketTransport(env.JT_SYNC_UI_ACTION_SOCKET || DEFAULT_ACTION_SOCKET), log),
  origins,
  allowLocalOrigins: dev,
  auth,
  instanceLockedByEnv,
  alerts,
  runtimeMode
}));
server.keepAliveTimeout = 65_000;
server.on('error', error => fatal(error.message));
if (activated) {
  server.listen({fd: 3}, () => {
    const address = server.address();
    if (typeof address === 'object' && address !== null) {
      try { assertSafeBind({ host: address.address, activated: false, auth, allowInsecureNoAuth: env.JT_SYNC_ALLOW_INSECURE_NO_AUTH === '1' }); }
      catch (error) { server.close(); fatal(error instanceof Error ? error.message : String(error)); }
    }
    log(`jt-sync-ui ${version.commit} listening on the activated socket (fd 3)`);
  });
} else {
  server.listen(port, host, () => {
    const address = server.address();
    log(`jt-sync-ui ${version.commit} listening on http://${host}:${typeof address === 'object' && address ? address.port : port}`);
  });
}
if (supervisor) {
  log(`jt-sync-ui: supervisor mode, configuration in ${etcDir}, state in ${stateDir}`);
  if (!existsSync(engineBundle)) log(`jt-sync-ui: engine bundle ${engineBundle} not found (run pnpm build or set JT_SYNC_ENGINE_BUNDLE); flows cannot start`);
  void supervisor.startEnabled();
  supervisor.startBackups();
  process.on('exit', () => supervisor.killAll());
}
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    stopAlerts();
    const closed = new Promise<void>(done => server.close(() => done()));
    server.closeIdleConnections();
    void (async () => {
      // Flow engines first (SIGTERM, SIGKILL after 15 s), then at most 2 s for open requests.
      try { await supervisor?.stopAll(); } catch (error) { console.error(`jt-sync-ui: stopping flows failed: ${error instanceof Error ? error.message : error}`); }
      await Promise.race([closed, new Promise(done => setTimeout(done, 2000).unref())]);
      process.exit(0);
    })();
  });
}
