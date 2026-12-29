// The simulated host of `pnpm ui:dev` and `pnpm ui:smoke`: demo credential files and an action transport in place of
// the production helper. Never imported by the server bundle (apps/ui/test/bundle.test.ts checks its module list).
// Host actions (start, stop, reactivate, update-config) stream the same NDJSON lines as the production helper; a
// simulated reactivate lifts the pair's suspension and held fields in the local state file, a simulated update-config
// writes the validated config.json into the local etc directory.
// VS4 onboarding: prepare-dry-run writes the registry entry, the configuration and a fake plan with its dry-run output,
// activate-flow checks the plan hash and gives the flow a state file with one completed cycle, cancel-draft and
// remove-flow delete.
// VS5: the demo's credential files hold fake values (shared, demo and ops share one account, mobile-app has its own,
// staging has no Trello file). set-credentials and use-shared-credentials write the local files (a shared rotation
// fans out by fingerprint).
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CREDENTIAL_FILES, fingerprintFile, flowCredentialDir, sharedCredentialDir } from '../server/fingerprint.ts';
import { ADOPTION_SUSPENSION, discoverFlows, type FlowSource } from '../server/flows.ts';
import type { ActionTransport } from '../server/jobs.ts';
import { Store } from '../../sync/store.ts';
import { FAKE_CREDENTIALS, FAKE_CREDENTIALS_ALT, fakeEnv, writeFakeAdoption } from './fake-providers.ts';
import { seedFixture, type Seeded } from './seed.ts';

/** seedFixture() plus the demo's fake credential files (mode 600 as the engine requires). */
export function seedDemo(root: string): Seeded {
  const seeded = seedFixture(root), etcDir = seeded.etcDir;
  const writeEnv = (dir: string, provider: 'jira' | 'trello', alt = false) => {
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, CREDENTIAL_FILES[provider]), fakeEnv(provider, alt ? FAKE_CREDENTIALS_ALT : FAKE_CREDENTIALS));
    chmodSync(join(dir, CREDENTIAL_FILES[provider]), 0o600);
  };
  for (const dir of [join(etcDir, 'shared'), join(etcDir, 'flows', 'demo'), join(etcDir, 'flows', 'ops')]) { writeEnv(dir, 'jira'); writeEnv(dir, 'trello'); }
  writeEnv(join(etcDir, 'flows', 'mobile-app'), 'jira', true); writeEnv(join(etcDir, 'flows', 'mobile-app'), 'trello', true);
  writeEnv(join(etcDir, 'flows', 'staging'), 'jira');
  return seeded;
}

/** The simulated action helper; stepMs paces its log lines (700 in ui:dev, 0 in the smoke suite). */
export function simulatedActions(source: FlowSource & {stateDir: string}, stepMs: number): ActionTransport {
  const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
  return async (request, onData) => {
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
      'complete-adoption': ['adoption plan verified', 'flow runs: stopping it for the adoption', 'stopped', 'lifting the flow breaker pause',
        'applying the plan with the flow\'s configured adoption options', 'Footers written', `starting flow ${request.flow} again`, 'first cycle complete'],
      'remove-flow': [`flow ${request.flow} stopped and disabled`, `removed flows/${request.flow} (configuration and credentials)`, 'registry entry removed; state file and backups kept'],
      'set-credentials': [`${request.provider} credentials written`, 'strict check passed'],
      'use-shared-credentials': [`shared ${request.providers?.join(' and ')} credentials checked`]}[request.action];
    for (const step of steps) { await wait(stepMs); log(step); }
    const flowDir = join(source.etcDir, 'flows', request.flow), adoption = join(source.stateDir, 'adoption', request.flow), registryFile = join(source.etcDir, 'approved-flows.json');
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
      const from = request.credentialSource === 'shared' || !request.credentialSource ? sharedCredentialDir(source.etcDir) : flowCredentialDir(source.etcDir, request.credentialSource);
      for (const file of Object.values(CREDENTIAL_FILES)) if (existsSync(join(from, file))) writeFileSync(join(flowDir, file), readFileSync(join(from, file)), {mode: 0o600});
      rmSync(adoption, {recursive: true, force: true});
      const sha = writeFakeAdoption(adoption, {board: {id: c.trello.boardId, name: request.label!, shortLink: c.trello.boardShortLink}, project: {id: c.jira.projectId, key: c.jira.projectKey, name: request.label!}, jiraSite: c.jira.site});
      log(`planSha256 ${sha}`);
    }
    if (request.action === 'activate-flow') {
      const sha = createHash('sha256').update(readFileSync(join(adoption, 'adoption-plan.json'))).digest('hex');
      if (sha !== request.planSha256) return out({type: 'done', ok: false, exitCode: 2, message: 'refused: the adoption plan changed since the dry run you reviewed (simulated)'});
      if (request.configJson) writeFileSync(join(flowDir, 'config.json'), JSON.stringify(JSON.parse(request.configJson), null, 2) + '\n');
      const plan = JSON.parse(readFileSync(join(adoption, 'adoption-plan.json'), 'utf8')) as {counts: {mutualPairs: number; repairablePairs: number; archivedPairs: number}; pairs: {fields: {note?: string}[]}[]};
      const counts = plan.counts, held = plan.pairs.filter(p => p.fields.some(f => f.note?.includes('would be held'))).length;
      const adopt = Math.max(0, counts.mutualPairs + counts.repairablePairs - counts.archivedPairs - held);
      log(`Pairs: ${adopt} adopted, 0 already adopted, ${counts.archivedPairs} stored suspended (archived card), 0 deferred to the next run, 0 skipped, 0 held.`);
      const store = new Store(join(source.stateDir, `${request.flow}.sqlite`));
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
    if (request.action === 'complete-adoption') {
      const file = discoverFlows(source).find(flow => flow.flow === request.flow)?.stateFile;
      if (file) {
        const db = new DatabaseSync(file);
        try {
          const waiting = new Set([...(db.prepare('SELECT p.card_id AS id FROM suspended_pairs s JOIN pairs p ON p.id=s.pair_id WHERE s.reason=?').all(ADOPTION_SUSPENSION) as {id: string}[]),
            ...(db.prepare("SELECT record_id AS id FROM held_fields WHERE provider='trello' AND field='adoption'").all() as {id: string}[])].map(row => row.id)).size;
          const done = Number((db.prepare("SELECT count(*) AS n FROM pair_evidence WHERE established='adopted'").get() as {n: number} | undefined)?.n ?? 0) - waiting;
          db.prepare('DELETE FROM suspended_pairs WHERE reason=?').run(ADOPTION_SUSPENSION);
          db.prepare("DELETE FROM held_fields WHERE provider='trello' AND field='adoption'").run();
          db.prepare("UPDATE flow_state SET paused=0, reason=NULL WHERE flow=? AND reason LIKE 'Flow breaker: %'").run(request.flow);
          log(`Pairs: ${waiting} adopted, ${Math.max(0, done)} already adopted, 0 stored suspended (archived card), 0 deferred to the next run, 0 skipped, 0 held.`);
        } finally { db.close(); }
      }
    }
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
}
