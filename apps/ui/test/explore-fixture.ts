// Test-only host for pnpm explore (scripts/explore.mjs): the smoke harness setup (real createHandler and its strict CSP
// serving the built dist/ui/web/ on 127.0.0.1:0, a fresh seeded temp dir, the simulated providers and action helper)
// plus a response hold at the fixture boundary. Never imported by dist/ui/server.mjs (bundle.test.ts checks the bundle),
// and nothing here changes apps/ui/server/.
// - A probe arms a hold for one flow (POST /__explore/hold). The next discovery read of that flow, or its next start,
//   stop or update-config action, waits until the probe releases it (or maxHoldMs passes, recorded as a timeout).
// - Every API request and every 4xx/5xx answer lands in an NDJSON event log, so the runner can prove the overlap
//   (Flow B requests while the Flow A response was held) independently of the browser trace.
// - GET /__explore/facts reads labels and configurations from the seeded files, not through the API under test.
// - Outbound fetch in this process may reach loopback only: providers are fake and alert webhooks cannot leave the host.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AlertService } from '../server/alerts.ts';
import { providerReader } from '../server/discovery.ts';
import { createHandler } from '../server/http.ts';
import { loadInstanceConfig } from '../server/instance.ts';
import { JobStore, type ActionTransport } from '../server/jobs.ts';
import { FAKE_CREDENTIALS, fakeProviders } from './fake-providers.ts';
import { TEST_JIRA_SITE } from './seed.ts';
import { seedDemo, simulatedActions } from './simulated-host.ts';

export const FIXTURE_ID = 'jt-sync-explore-fixture';
type HoldKind = 'discovery' | 'action';
const HELD_ACTIONS = new Set(['start', 'stop', 'update-config']);

interface Hold {
  id: string; kind: HoldKind; flow: string;
  state: 'armed' | 'held' | 'released' | 'completed';
  request?: string; heldAt?: number; heldMs?: number; timedOut?: boolean; status?: number; during: string[];
  release?: (immediate?: boolean) => void; landed?: Promise<void>;
}
export interface ExploreFixture { base: string; nonce: string; close(): Promise<void> }

// Distinct general settings per seeded flow, so a value of Flow A shown on Flow B is visible (all valid configurations).
const DISTINCT: Record<string, { pollIntervalMs: number; intakePerCycle: number; titleSeparator: string }> = {
  demo: { pollIntervalMs: 30_000, intakePerCycle: 1, titleSeparator: ' ⁃ ' },
  'mobile-app': { pollIntervalMs: 120_000, intakePerCycle: 3, titleSeparator: ' / ' },
  ops: { pollIntervalMs: 60_000, intakePerCycle: 2, titleSeparator: ' | ' },
  staging: { pollIntervalMs: 300_000, intakePerCycle: 2, titleSeparator: ' :: ' }
};
const isLoopback = (url: URL) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
const flowOf = (path: string) => /^\/api\/v1\/flows\/([a-z0-9-]{1,32})(?:\/|$)/.exec(path)?.[1];

/** Refuses any request that would leave the host; installed for the fixture's lifetime. */
function blockExternalFetch(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!isLoopback(url)) throw new Error(`explore fixture: external request refused (${url.origin})`);
    return original(input, init);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

export async function startExploreFixture(options: { webDir: string; eventsFile: string; stepMs?: number; maxHoldMs?: number; minDiscoveryMs?: number }): Promise<ExploreFixture> {
  const { webDir, eventsFile } = options;
  const maxHoldMs = options.maxHoldMs ?? 10_000;
  const minDiscoveryMs = options.minDiscoveryMs ?? 250;
  if (!existsSync(join(webDir, 'index.html'))) throw new Error('run pnpm ui:build first');
  const nonce = randomUUID();
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-explore-'));
  const restoreFetch = blockExternalFetch();
  const holds: Hold[] = [];
  const inFlight = new Set<Promise<void>>();
  const log = (event: Record<string, unknown>) => appendFileSync(eventsFile, JSON.stringify({ t: Date.now(), ...event }) + '\n');
  let server: Server | undefined;
  const close = async () => {
    for (const hold of holds) hold.release?.(true);
    if (server?.listening) await new Promise<void>(done => { server!.closeAllConnections(); server!.close(() => done()); });
    await Promise.allSettled([...inFlight]);
    restoreFetch();
    rmSync(dir, { recursive: true, force: true });
  };

  /** Takes the armed hold that matches, if any: the caller waits for hold.landed before answering. */
  const take = (kind: HoldKind, flow: string, request: string): Hold | undefined => {
    const found = holds.find(h => h.kind === kind && h.flow === flow && h.state === 'armed');
    if (!found) return undefined;
    const heldAt = Date.now();
    Object.assign(found, { state: 'held', request, heldAt });
    log({ type: 'held', hold: found.id, kind, flow, request });
    found.landed = new Promise<void>(done => {
      let delayTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (timedOut: boolean) => {
        clearTimeout(timer);
        clearTimeout(delayTimer);
        if (found.state !== 'held') return;
        const heldMs = Date.now() - heldAt;
        Object.assign(found, { state: 'released', timedOut, heldMs, release: undefined });
        log({ type: 'released', hold: found.id, kind, flow, timedOut, heldMs, during: found.during });
        done();
      };
      const timer = setTimeout(() => finish(true), maxHoldMs);
      found.release = (immediate = false) => {
        if (found.state !== 'held') return;
        const wait = !immediate && kind === 'discovery' ? Math.max(0, minDiscoveryMs - (Date.now() - heldAt)) : 0;
        if (wait <= 0) return finish(false);
        if (!delayTimer) delayTimer = setTimeout(() => finish(false), wait);
      };
    });
    return found;
  };
  const complete = (found: Hold | undefined, status: number) => {
    if (!found || found.state === 'completed') return;
    Object.assign(found, { state: 'completed', status });
    log({ type: 'completed', hold: found.id, kind: found.kind, flow: found.flow, status });
  };

  try {
    const { etcDir, stateDir } = seedDemo(dir);
    for (const [flow, values] of Object.entries(DISTINCT)) {
      const file = join(etcDir, 'flows', flow, 'config.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...values }, null, 2) + '\n');
    }
    const { config: instance, lockedByEnv: instanceLockedByEnv } = loadInstanceConfig(etcDir, { env: {}, allowLocalHttp: true });
    const source = { etcDir, stateDir, systemctl: false, instance };
    const providers = fakeProviders({ delayMs: 0 });
    const quiet = () => {};
    const simulated = simulatedActions(source, options.stepMs ?? 150);
    // update-config, start and stop of a held flow wait before the simulated helper streams its NDJSON steps.
    const transport: ActionTransport = (request, onData) => {
      const task = (async () => {
        const found = HELD_ACTIONS.has(request.action) ? take('action', request.flow, request.action) : undefined;
        await found?.landed;
        let ok = false;
        try { await simulated(request, chunk => { if (/"type":"done","ok":true/.test(chunk)) ok = true; onData(chunk); }); }
        finally { complete(found, ok ? 200 : 500); }
      })();
      inFlight.add(task);
      return task.finally(() => { inFlight.delete(task); });
    };
    const alerts = new AlertService({ dir: stateDir, source, allowLocalHttp: true, publicUrl: 'http://127.0.0.1', log: quiet });
    const handler = createHandler({ ...source, webDir, startedAt: Date.now(), log: quiet, jobs: new JobStore(transport, quiet),
      allowLocalOrigins: true, instanceLockedByEnv, alerts, providerFetch: providers.fetch,
      discovery: cfg => providerReader(FAKE_CREDENTIALS, providers.fetch, cfg.jira.site || instance.jiraSite || TEST_JIRA_SITE) });

    /** Labels from the approved-flows registry and configurations from each flow's config.json on disk. */
    const facts = () => {
      const registry = JSON.parse(readFileSync(join(etcDir, 'approved-flows.json'), 'utf8')) as { flows: { flow: string; label: string }[] };
      return Object.fromEntries(registry.flows.flatMap(({ flow, label }) => {
        const file = join(etcDir, 'flows', flow, 'config.json');
        return existsSync(file) ? [[flow, { label, config: JSON.parse(readFileSync(file, 'utf8')) }]] : [];
      }));
    };
    const reply = (res: ServerResponse, status: number, body: unknown) =>
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
    const control = async (req: IncomingMessage, res: ServerResponse, path: string) => {
      const body = req.method === 'POST' ? JSON.parse(await new Promise<string>(done => { let text = ''; req.on('data', c => text += c).on('end', () => done(text || '{}')); })) : {};
      const view = (h: Hold) => ({ id: h.id, kind: h.kind, flow: h.flow, state: h.state, request: h.request, timedOut: !!h.timedOut, status: h.status, during: h.during });
      if (path === '/__explore/identity') return reply(res, 200, { fixture: FIXTURE_ID, nonce });
      if (path === '/__explore/facts') return reply(res, 200, facts());
      if (path === '/__explore/holds') return reply(res, 200, holds.map(view));
      if (path === '/__explore/hold' && req.method === 'POST' && (body.kind === 'discovery' || body.kind === 'action') && typeof body.flow === 'string') {
        if (holds.some(h => h.state === 'armed' || h.state === 'held')) return reply(res, 409, { error: 'a hold is active' });
        const armed: Hold = { id: randomUUID().slice(0, 8), kind: body.kind, flow: body.flow, state: 'armed', during: [] };
        holds.push(armed);
        log({ type: 'armed', hold: armed.id, kind: armed.kind, flow: armed.flow });
        return reply(res, 200, view(armed));
      }
      if (path === '/__explore/release' && req.method === 'POST') {
        const found = holds.find(h => h.id === body.hold);
        if (!found) return reply(res, 404, { error: 'no such hold' });
        if (found.state === 'armed') { found.state = 'completed'; log({ type: 'disarmed', hold: found.id }); }
        found.release?.();
        return reply(res, 200, view(found));
      }
      return reply(res, 404, { error: 'unknown fixture route' });
    };

    server = createServer((req, res) => {
      const path = (req.url ?? '/').split(/[?#]/)[0]!;
      if (path.startsWith('/__explore/')) {
        void control(req, res, path).catch(error => { if (!res.headersSent) reply(res, 400, { error: String(error) }); });
        return;
      }
      if (!path.startsWith('/api/')) return handler(req, res);
      const request = `${req.method} ${req.url}`, flow = flowOf(path);
      log({ type: 'request', request, flow });
      for (const h of holds) if (h.state === 'held' && flow && flow !== h.flow) h.during.push(request);
      const discovery = flow && req.method === 'GET' && /\/discovery\/[a-z]+$/.test(path);
      const found = discovery ? take('discovery', flow, request) : undefined;
      void (async () => {
        // The error code of a 4xx/5xx answer (the API's JSON error body), for the run summary.
        let code: string | undefined;
        const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
        res.end = ((...args: unknown[]) => {
          if (res.statusCode >= 400 && (typeof args[0] === 'string' || Buffer.isBuffer(args[0]))) {
            try { code = JSON.parse(String(args[0])).error?.code; } catch { /* not JSON */ }
          }
          return end(...args);
        }) as typeof res.end;
        // close also fires when the browser aborted the request (a reload while it was held): that ends the hold.
        res.once('close', () => {
          if (res.writableFinished && res.statusCode >= 400) log({ type: 'http_error', request, status: res.statusCode, code });
          found?.release?.(true);
          complete(found, res.writableFinished ? res.statusCode : 499);
        });
        await found?.landed;
        if (!res.destroyed) handler(req, res);
      })();
    });
    const base = await new Promise<string>(done => server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      done(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`);
    }));
    return { base, nonce, close };
  } catch (error) {
    await close();
    throw error;
  }
}
