// pnpm verify:hygiene: guards against accidentally committing secrets, personal filesystem paths, or hardcoded real Jira Cloud sites.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const skip = new Set(['pnpm-lock.yaml', 'scripts/check-oss-hygiene.mjs']);

const forbidden = [
  { name: 'atlassian-api-token', pattern: /\bATATT[A-Za-z0-9_-]{20,}\b/ },
  { name: 'private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'local-home-path', pattern: /(?:\/Users\/[A-Za-z0-9._-]+\/|\/home\/[A-Za-z0-9._-]+\/)/ },
  { name: 'non-example-atlassian-site', pattern: /https:\/\/(?!example\.atlassian\.net\b|your-(?:org|site|company)\.atlassian\.net\b|<[^>]+>\.atlassian\.net\b)[a-z0-9-]+\.atlassian\.net\b/i },
];

const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(file => file && !skip.has(file));

let failures = 0;
for (const file of files) {
  let text = '';
  try {
    if (lstatSync(root + file).isFile()) text = readFileSync(root + file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    continue;
  }
  const hits = text.split('\n').flatMap((line, idx) =>
    forbidden.filter(({ pattern }) => pattern.test(line)).map(({ name }) => `${file}:${idx + 1}: ${name}`));
  if (!hits.length) continue;
  failures += hits.length;
  console.error(hits.join('\n'));
}
console.log(`hygiene: ${files.length} files, ${failures} forbidden hits`);
process.exitCode = failures ? 1 : 0;
