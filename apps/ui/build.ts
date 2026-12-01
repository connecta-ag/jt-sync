// pnpm ui:build: the web app to dist/ui/web/ (Vite) and the server to dist/ui/server.mjs (esbuild, ESM, node:* external).
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('../../', import.meta.url));
// esbuild already ships in the tree as a dependency of tsx, as in apps/sync/build.ts; no new package.
const esbuild = createRequire(realpathSync(`${root}node_modules/tsx/package.json`))('esbuild') as {build(options: Record<string, unknown>): Promise<unknown>};
const git = (...args: string[]) => execFileSync('git', args, {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
let commit = 'unknown'; // no git checkout, or no commit yet
try { commit = git('rev-parse', '--short=12', 'HEAD') + (git('status', '--porcelain') ? '-dirty' : ''); } catch {}
const builtAt = new Date().toISOString();

await build({configFile: `${root}apps/ui/web/vite.config.ts`, logLevel: 'warn'});
mkdirSync(`${root}dist/ui`, {recursive: true});
const outfile = `${root}dist/ui/server.mjs`;
await esbuild.build({
  entryPoints: [`${root}apps/ui/server/main.ts`], outfile, bundle: true, platform: 'node', format: 'esm', target: 'node24',
  external: ['node:*'], legalComments: 'none', logLevel: 'warning',
  define: {__JT_SYNC_COMMIT__: JSON.stringify(commit), __JT_SYNC_BUILT_AT__: JSON.stringify(builtAt)}
});
console.log(`Built ${root}dist/ui/web/ and ${outfile} (${commit}, ${builtAt})`);
