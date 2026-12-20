// Unit tests for the pure path classifier and porcelain parser in scripts/verify-changed.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDocsPath, parseArgs, parsePorcelain, selectChecks, skippedChecks } from './verify-changed.mjs';

const DOCS = ['verify:hygiene', 'docs:check'];
const SYNC = [...DOCS, 'typecheck', 'sync:build', 'sync:test', 'check-config'];
const UI = [...DOCS, 'typecheck', 'ui:build', 'ui:test:only', 'ui:smoke:only'];
const SYSTEMD = [...DOCS, 'systemd:test'];
const FULL = [...DOCS, 'typecheck', 'scripts:test', 'systemd:test', 'build', 'sync:test', 'ui:test:only', 'ui:smoke:only', 'check-config'];

test('no changed paths selects no checks', () => {
  assert.deepEqual(selectChecks([]), []);
});

test('docs and Markdown only run hygiene and docs checks', () => {
  const paths = [
    'README.md', 'AGENTS.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'DESIGN.md', 'SECURITY.md', 'LICENSE',
    'docs/architecture.md', 'docs/decisions/adr-001-zero-dependency-sqlite-architecture.md', 'docs/diagram.svg',
    'deploy/systemd/README.md', 'apps/sync/NOTES.md',
    '.github/PULL_REQUEST_TEMPLATE.md', '.github/ISSUE_TEMPLATE/bug_report.yml',
  ];
  for (const path of paths) assert.deepEqual(selectChecks([path]), DOCS, path);
  assert.deepEqual(selectChecks(paths), DOCS);
});

test('docs/config.example.json is code, not docs', () => {
  assert.equal(isDocsPath('docs/config.example.json'), false);
  assert.deepEqual(selectChecks(['docs/config.example.json']), SYNC);
  assert.deepEqual(selectChecks(['docs/cli.md', 'docs/config.example.json']), SYNC);
});

test('engine and content changes skip UI checks', () => {
  assert.deepEqual(selectChecks(['apps/sync/gate.ts']), SYNC);
  assert.deepEqual(selectChecks(['apps/sync/test/gate.test.ts', 'packages/content/markdown.ts', 'README.md']), SYNC);
});

test('UI and asset changes skip engine checks and run the browser smoke suite after the UI build', () => {
  assert.deepEqual(selectChecks(['apps/ui/server/http.ts']), UI);
  assert.deepEqual(selectChecks(['apps/ui/web/src/App.tsx', 'assets/brand/jt-sync/logo.svg']), UI);
  assert.deepEqual(selectChecks(['apps/ui/smoke/harness.ts']), UI);
});

test('systemd scripts, units and their smoke test run only the systemd smoke test', () => {
  for (const path of ['deploy/systemd/install.sh', 'deploy/systemd/host-ui-action.sh', 'deploy/systemd/units/jt-sync-ui.socket', 'deploy/systemd/systemd.test.mjs']) {
    assert.deepEqual(selectChecks([path]), SYSTEMD, path);
  }
  assert.deepEqual(selectChecks(['deploy/systemd/README.md']), DOCS);
  // The smoke test reads the UI's default action socket path.
  assert.deepEqual(selectChecks(['apps/ui/server/jobs.ts']), [...DOCS, 'typecheck', 'systemd:test', 'ui:build', 'ui:test:only', 'ui:smoke:only']);
  assert.deepEqual(selectChecks(['deploy/systemd/install.sh', 'apps/sync/gate.ts']), [...DOCS, 'typecheck', 'systemd:test', 'sync:build', 'sync:test', 'check-config']);
});

test('engine plus UI is the ordered union with builds before their consumers', () => {
  const checks = selectChecks(['apps/ui/server/http.ts', 'apps/sync/gate.ts']);
  assert.deepEqual(checks, [...DOCS, 'typecheck', 'sync:build', 'sync:test', 'ui:build', 'ui:test:only', 'ui:smoke:only', 'check-config']);
  assert.ok(checks.indexOf('ui:build') < checks.indexOf('ui:test:only'));
  assert.ok(checks.indexOf('ui:build') < checks.indexOf('ui:smoke:only'));
  assert.ok(checks.indexOf('sync:build') < checks.indexOf('check-config'));
});

test('shared, tooling, CI, and unknown paths fail safe to the full gate', () => {
  const paths = [
    'package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'scripts/check-docs.mjs', 'Dockerfile',
    'docker-compose.yml', 'docker-compose.caddy.yml', '.github/workflows/ci.yml', '.env.example',
    'deploy/reverse-proxy/Caddyfile.example', 'apps/new-thing/index.ts', 'apps/sync', 'unknown',
  ];
  for (const path of paths) assert.deepEqual(selectChecks([path]), FULL, path);
  assert.deepEqual(selectChecks(['README.md', 'apps/sync/gate.ts', 'apps/ui/server/http.ts', 'package.json']), FULL);
});

test('the browser smoke check (CI ui-smoke job) runs for UI, shared and unknown paths, never for docs or engine only', () => {
  const smoke = paths => selectChecks(paths).includes('ui:smoke:only');
  for (const path of ['apps/ui/web/src/App.tsx', 'apps/ui/server/http.ts', 'apps/ui/smoke/ui.smoke.test.ts', 'assets/brand/jt-sync/logo.svg',
    'package.json', 'pnpm-lock.yaml', 'tsconfig.json', '.github/workflows/ci.yml', 'scripts/verify-changed.mjs', 'unknown'])
    assert.equal(smoke([path]), true, path);
  for (const paths of [['docs/testing.md', 'README.md'], ['apps/sync/gate.ts'], ['packages/content/markdown.ts', 'docs/config.example.json'], ['deploy/systemd/install.sh']])
    assert.equal(smoke(paths), false, paths.join(' '));
});

test('parsePorcelain reads modified, added, untracked, and deleted entries', () => {
  const output = ' M apps/sync/gate.ts\0A  docs/new.md\0?? scripts/tmp.mjs\0 D apps/ui/server/old.ts\0D  README.md\0';
  assert.deepEqual(parsePorcelain(output), ['apps/sync/gate.ts', 'docs/new.md', 'scripts/tmp.mjs', 'apps/ui/server/old.ts', 'README.md']);
  assert.deepEqual(parsePorcelain(''), []);
});

test('parsePorcelain keeps both sides of renames and copies', () => {
  const output = 'R  docs/new name.md\0apps/sync/old.ts\0C  apps/ui/server/copy.ts\0apps/ui/server/http.ts\0 M LICENSE\0';
  const paths = parsePorcelain(output);
  assert.deepEqual(paths, ['docs/new name.md', 'apps/sync/old.ts', 'apps/ui/server/copy.ts', 'apps/ui/server/http.ts', 'LICENSE']);
  // A docs-looking rename destination must not hide an engine source path.
  assert.deepEqual(selectChecks(parsePorcelain('R  docs/moved.md\0apps/sync/gate.ts\0')), SYNC);
});

test('deleting a file is classified by its path', () => {
  assert.deepEqual(selectChecks(parsePorcelain(' D apps/ui/web/src/App.tsx\0')), UI);
  assert.deepEqual(selectChecks(parsePorcelain(' D Dockerfile\0')), FULL);
});

test('skippedChecks names the build halves a subset did not run', () => {
  assert.deepEqual(skippedChecks(FULL), []);
  assert.deepEqual(skippedChecks(selectChecks(['apps/sync/gate.ts', 'apps/ui/server/http.ts'])), ['scripts:test', 'systemd:test']);
  assert.deepEqual(skippedChecks(SYNC), ['scripts:test', 'systemd:test', 'ui:build', 'ui:test:only', 'ui:smoke:only']);
  assert.deepEqual(skippedChecks(UI), ['scripts:test', 'systemd:test', 'sync:build', 'sync:test', 'check-config']);
  assert.deepEqual(skippedChecks(SYSTEMD), ['typecheck', 'scripts:test', 'sync:build', 'sync:test', 'ui:build', 'ui:test:only', 'ui:smoke:only', 'check-config']);
  assert.equal(skippedChecks([]).length, 11);
});

test('parseArgs accepts only no args, --base <ref>, or --base=<ref>', () => {
  assert.deepEqual(parseArgs([]), { base: null });
  assert.deepEqual(parseArgs(['--base', 'main']), { base: 'main' });
  assert.deepEqual(parseArgs(['--base=origin/main']), { base: 'origin/main' });
  const invalid = [['--base'], ['--base='], ['--base', '--flag'], ['--base=-x'], ['--base', ''], ['main'], ['--verbose'], ['--base', 'main', 'extra'], ['--base=main', '--base=dev']];
  for (const argv of invalid) assert.equal(parseArgs(argv), null, argv.join(' '));
});

test('CLI entry guard runs when invoked through a symlink', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-vc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, 'verify-changed.mjs');
  symlinkSync(fileURLToPath(new URL('./verify-changed.mjs', import.meta.url)), link);
  const res = spawnSync(process.execPath, [link, '--bad-flag'], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /usage: verify-changed\.mjs/);
});
