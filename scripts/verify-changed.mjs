// pnpm verify:changed: fast author gate. Runs only the checks the changed paths can affect.
// Compares the working tree with HEAD (or with --base <ref>), fails safe to the full gate on any
// shared, tooling, or unknown path, and prints a receipt. CI and merges still run the full gate.
import { execFileSync, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ORDER = ['verify:hygiene', 'docs:check', 'typecheck', 'scripts:test', 'systemd:test', 'build', 'sync:build', 'sync:test', 'ui:build', 'ui:test:only', 'ui:smoke:only', 'check-config'];
const DOCS = ['verify:hygiene', 'docs:check'];
const SYNC = [...DOCS, 'typecheck', 'sync:build', 'sync:test', 'check-config'];
const UI = [...DOCS, 'typecheck', 'ui:build', 'ui:test:only', 'ui:smoke:only'];
const SYSTEMD = [...DOCS, 'systemd:test'];
const FULL = [...DOCS, 'typecheck', 'scripts:test', 'systemd:test', 'build', 'sync:test', 'ui:test:only', 'ui:smoke:only', 'check-config'];
const PARTS = [...DOCS, 'typecheck', 'scripts:test', 'systemd:test', 'sync:build', 'sync:test', 'ui:build', 'ui:test:only', 'ui:smoke:only', 'check-config'];
const DOC_FILES = new Set(['LICENSE', '.github/PULL_REQUEST_TEMPLATE.md']);

// Docs-only paths never need code checks. docs/config.example.json is code: check-config validates it.
export function isDocsPath(path) {
  if (path === 'docs/config.example.json') return false;
  return path.endsWith('.md') || DOC_FILES.has(path) || path.startsWith('docs/') || path.startsWith('.github/ISSUE_TEMPLATE/');
}

function checksFor(path) {
  if (isDocsPath(path)) return DOCS;
  if (/^(apps\/sync|packages\/content)\//.test(path) || path === 'docs/config.example.json') return SYNC;
  if (path.startsWith('deploy/systemd/')) return SYSTEMD;
  // The systemd smoke test compares the action socket unit with the UI's default socket path.
  if (path === 'apps/ui/server/jobs.ts') return [...UI, 'systemd:test'];
  if (/^(apps\/ui|assets)\//.test(path)) return UI;
  return FULL; // package.json, lockfile, tsconfig, scripts/, Docker, .github/, other deploy/ files, and anything unknown
}

// Pure: the ordered checks for a list of repo-relative paths. No paths means nothing to run.
export function selectChecks(paths) {
  const selected = new Set();
  for (const path of paths) {
    const checks = checksFor(path);
    if (checks === FULL) return FULL;
    checks.forEach(check => selected.add(check));
  }
  return ORDER.filter(check => selected.has(check));
}

// Full-gate parts a selection does not run; 'build' covers sync:build and ui:build.
export function skippedChecks(checks) {
  const ran = new Set(checks.flatMap(check => (check === 'build' ? ['sync:build', 'ui:build'] : [check])));
  return PARTS.filter(check => !ran.has(check));
}

// Accepts [], ['--base', ref], or ['--base=<ref>']. Returns { base } (null means HEAD), or null when invalid.
export function parseArgs(argv) {
  if (argv.length === 0) return { base: null };
  const ref = argv.length === 2 && argv[0] === '--base' ? argv[1]
    : argv.length === 1 && argv[0].startsWith('--base=') ? argv[0].slice('--base='.length) : '';
  return ref && !ref.startsWith('-') ? { base: ref } : null;
}

// `git status --porcelain=v1 -z`: "XY path\0", renames and copies add "origPath\0". Both paths count.
export function parsePorcelain(output) {
  const paths = [];
  const fields = output.split('\0');
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    paths.push(fields[i].slice(3));
    if (/[RC]/.test(fields[i].slice(0, 2)) && fields[i + 1]) paths.push(fields[++i]);
  }
  return paths;
}

function main(argv) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const args = parseArgs(argv);
  if (!args) {
    console.error('usage: verify-changed.mjs [--base <ref>]');
    return 2;
  }
  const { base } = args;

  const status = git('status', '--porcelain=v1', '-z', '--untracked-files=all');
  const paths = base === null ? parsePorcelain(status) : [
    ...git('diff', '--name-only', '--no-renames', '-z', base, '--').split('\0'),
    ...git('ls-files', '-z', '--others', '--exclude-standard').split('\0'),
  ].filter(Boolean);
  const changed = [...new Set(paths)];
  const checks = selectChecks(changed);
  const skipped = skippedChecks(checks);
  const revision = `${git('rev-parse', '--short', 'HEAD').trim()} (${status ? 'dirty' : 'clean'})`;

  console.log(`verify:changed: ${revision} vs ${base ?? 'HEAD'}, ${changed.length} changed file(s)`);
  console.log(`  selected: ${checks.join(', ') || 'none'}`);
  console.log(`  skipped:  ${skipped.join(', ') || 'none'}`);
  if (checks.length === 0) {
    console.log(`verify:changed: nothing changed vs ${base ?? 'HEAD'}${base === null ? ' (pass --base <ref> to check committed changes)' : ''}`);
    return 0;
  }

  const started = Date.now();
  for (const check of checks) {
    const [cmd, args] = check === 'check-config'
      ? ['node', ['dist/sync/jt-sync.mjs', 'check-config', '--config', 'docs/config.example.json']]
      : ['pnpm', ['run', '--silent', check]];
    const result = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
    if (result.status !== 0) {
      console.error(`verify:changed: FAILED at ${check}`);
      return 1;
    }
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`verify:changed: ${checks.length} check(s) passed in ${seconds}s`);
  if (skipped.length) console.log('verify:changed: Full gate required before merge (see docs/testing.md)');
  return 0;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = main(process.argv.slice(2));
}
