// pnpm sync:build: one self-contained ESM file with every command; node:sqlite and the other built-ins stay external.
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
// esbuild already ships in the tree as a dependency of tsx; no new package.
const esbuild = createRequire(realpathSync(`${root}node_modules/tsx/package.json`))('esbuild') as {build(options: Record<string, unknown>): Promise<unknown>};
const git = (...args: string[]) => execFileSync('git', args, {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
let commit = 'unknown'; // no git checkout, or no commit yet
try { commit = git('rev-parse', '--short=12', 'HEAD') + (git('status', '--porcelain') ? '-dirty' : ''); } catch {}
const builtAt = new Date().toISOString();
const outfile = `${root}dist/sync/jt-sync.mjs`;
mkdirSync(`${root}dist/sync`, {recursive: true});
await esbuild.build({
  entryPoints: [`${root}apps/sync/cli.ts`], outfile, bundle: true, platform: 'node', format: 'esm', target: 'node24',
  external: ['node:*'], legalComments: 'none', logLevel: 'warning',
  define: {__JT_SYNC_COMMIT__: JSON.stringify(commit), __JT_SYNC_BUILT_AT__: JSON.stringify(builtAt)}
});
console.log(`Built ${outfile} (${commit}, ${builtAt})`);
