// pnpm docs:check: standalone, cross-platform, zero-dependency docs gate for JT Sync.
// Validates YAML frontmatter on docs/, orphan-doc routing from AGENTS.md/README.md,
// internal links & GitHub heading anchors (Markdown + HTML src/href/srcset),
// AGENTS.md hard size budget (+ advisory warnings on docs/), CLAUDE.md pointer,
// and bidirectional environment-variable parity against runtime code.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootResolved = resolve(fileURLToPath(new URL('../', import.meta.url)));
const SUMMARY_MAX = 200;
const AGENTS_HARD_BUDGET = 5_000;
const DOC_WARN_BUDGET = 15_000;
const SYSTEM_ENV_IGNORE = new Set(['LISTEN_FDS', 'LISTEN_PID']);

const errors = [];
const warnings = [];
const toPosix = p => p.split('\\').join('/');
const relPosix = abs => toPosix(relative(rootResolved, abs));
const readText = abs => readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');

function isInsideRoot(abs) {
  const rel = relative(rootResolved, abs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function parseFrontmatter(text) {
  if (!text.startsWith('---\n')) return null;
  const end = text.indexOf('\n---\n', 4);
  if (end === -1) return null;
  const fm = {};
  for (const line of text.slice(4, end).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) continue;
    let val = match[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    fm[match[1]] = val;
  }
  return fm;
}

function gitMarkdownFiles() {
  const out = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.md'],
    { cwd: rootResolved, encoding: 'utf8' },
  );
  return [...new Set(out.split('\0').filter(Boolean).map(toPosix))]
    .filter(f => existsSync(resolve(rootResolved, f)))
    .sort();
}

function batchGitIgnored(relPaths) {
  if (!relPaths.length) return new Set();
  try {
    const out = execFileSync('git', ['check-ignore', '--stdin', '-z'], {
      cwd: rootResolved,
      input: relPaths.join('\0') + '\0',
      encoding: 'utf8',
    });
    return new Set(out.split('\0').filter(Boolean).map(toPosix));
  } catch (err) {
    // Exit code 1 means none of the paths are ignored.
    if (err && typeof err === 'object' && err.status === 1) return new Set();
    const stdout = err && typeof err === 'object' && typeof err.stdout === 'string' ? err.stdout : '';
    return new Set(stdout.split('\0').filter(Boolean).map(toPosix));
  }
}

function slugifyHeading(raw) {
  const cleaned = raw
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(^|[\s(])([*_]{1,3})([^\s*_](?:.*?[^\s*_])?)\2(?=[\s).,;:!?]|$)/g, '$1$3');
  return cleaned
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\- ]/gu, '')
    .trim()
    .replaceAll(' ', '-');
}

function headingAnchors(text) {
  const found = new Set([
    ...[...text.matchAll(/<a\s+[^>]*(?:id|name)="([^"]+)"/gi)].map(m => m[1]),
  ]);
  const counts = new Map();
  const lines = text.split('\n');
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const open = line.match(/^[ \t]*(`{3,}|~{3,})/);
    if (fence) {
      if (new RegExp(`^[ \\t]*${fence[0]}{${fence.length},}[ \\t]*$`).test(line)) fence = null;
      continue;
    }
    if (open) { fence = open[1]; continue; }
    let raw = null;
    const atx = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (atx) raw = atx[1];
    else if (line.trim() && i + 1 < lines.length && /^[ \t]*(?:={3,}|-{3,})[ \t]*$/.test(lines[i + 1]) && !line.trim().startsWith('---')) {
      raw = line.trim();
    }
    if (!raw) continue;
    const base = slugifyHeading(raw);
    if (!base) continue;
    const count = counts.get(base) ?? 0;
    found.add(count ? `${base}-${count}` : base);
    counts.set(base, count + 1);
  }
  return found;
}

function extractTargets(content) {
  const results = [];
  const lines = content.split('\n');
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineNo = i + 1;
    const open = rawLine.match(/^[ \t]*(`{3,}|~{3,})/);
    if (fence) {
      if (new RegExp(`^[ \\t]*${fence[0]}{${fence.length},}[ \\t]*$`).test(rawLine)) fence = null;
      continue;
    }
    if (open) { fence = open[1]; continue; }
    const line = rawLine.replace(/`[^`]*`/g, '');

    // Inline Markdown links/images: [text](<path>) or [text](path "optional title")
    for (const m of line.matchAll(/\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g)) {
      results.push({ lineNo, target: m[1] ?? m[2] });
    }
    // Reference-style definitions: [id]: <path> or [id]: path
    const refDef = line.match(/^[ \t]{0,3}\[[^\]]+\]:\s*(?:<([^>\n]+)>|([^\s]+))/);
    if (refDef) results.push({ lineNo, target: refDef[1] ?? refDef[2] });

    // HTML src / href / srcset attributes (e.g. README logos and badges)
    for (const m of line.matchAll(/\b(?:src|href|srcset)="([^"]+)"/gi)) {
      const val = m[1].trim();
      if (m[0].toLowerCase().startsWith('srcset=')) {
        for (const candidate of val.split(',')) {
          const url = candidate.trim().split(/\s+/)[0];
          if (url) results.push({ lineNo, target: url });
        }
      } else {
        results.push({ lineNo, target: val });
      }
    }
  }
  return results;
}

function safeDecode(str, file, lineNo) {
  try { return decodeURIComponent(str); }
  catch { errors.push(`${file}:${lineNo}: malformed percent-encoding in '${str}'`); return null; }
}

// 1. Discover all tracked Markdown files
const allMdFiles = gitMarkdownFiles();
const docsMdFiles = allMdFiles.filter(f => f.startsWith('docs/'));

// 2. Validate YAML frontmatter & advisory size budget on docs/**/*.md
for (const file of docsMdFiles) {
  const abs = resolve(rootResolved, file);
  const content = readText(abs);
  const fm = parseFrontmatter(content);
  if (!fm) {
    errors.push(`${file}: missing YAML frontmatter (title, summary)`);
  } else {
    if (!fm.title) errors.push(`${file}: frontmatter missing non-empty 'title'`);
    if (!fm.summary) errors.push(`${file}: frontmatter missing non-empty 'summary'`);
    else if (fm.summary.length > SUMMARY_MAX) {
      errors.push(`${file}: frontmatter summary is ${fm.summary.length} chars (max ${SUMMARY_MAX})`);
    }
    if (file.startsWith('docs/decisions/')) {
      const name = posix.basename(file);
      if (!/^adr-\d{3}-[a-z0-9-]+\.md$/.test(name)) {
        errors.push(`${file}: ADR filename must match adr-NNN-slug.md`);
      }
      if (!fm.date || !/^\d{4}-\d{2}-\d{2}$/.test(fm.date)) {
        errors.push(`${file}: ADR frontmatter must declare 'date: YYYY-MM-DD'`);
      }
    }
  }
  const bytes = Buffer.byteLength(content);
  if (bytes > DOC_WARN_BUDGET) {
    warnings.push(`${file}: ${bytes} bytes exceeds ${DOC_WARN_BUDGET}-byte advisory budget; consider splitting by task`);
  }
}

// 3. Hard budget on AGENTS.md + cross-platform CLAUDE.md pointer
const agentsAbs = resolve(rootResolved, 'AGENTS.md');
if (!existsSync(agentsAbs)) {
  errors.push('AGENTS.md: missing agent entry document');
} else {
  const bytes = Buffer.byteLength(readText(agentsAbs));
  if (bytes > AGENTS_HARD_BUDGET) {
    errors.push(`AGENTS.md: ${bytes} bytes exceeds ${AGENTS_HARD_BUDGET}-byte hard budget; move detail into docs/`);
  }
}

const claudeAbs = resolve(rootResolved, 'CLAUDE.md');
if (!existsSync(claudeAbs)) {
  errors.push('CLAUDE.md: missing pointer file containing @AGENTS.md');
} else {
  const st = lstatSync(claudeAbs);
  if (!st.isFile() || readText(claudeAbs).trim() !== '@AGENTS.md') {
    errors.push('CLAUDE.md: must be a regular file containing @AGENTS.md (not a symlink, for Windows compatibility)');
  }
}

// 4. Internal links, #anchors, and orphan-doc routing
const anchorCache = new Map();
const getAnchors = abs => {
  if (!anchorCache.has(abs)) anchorCache.set(abs, headingAnchors(readText(abs)));
  return anchorCache.get(abs);
};

const routedDocs = new Set();
const ignoreCandidates = [];
let checkedLinks = 0;

for (const file of allMdFiles) {
  const absFile = resolve(rootResolved, file);
  const content = readText(absFile);
  for (const { lineNo, target } of extractTargets(content)) {
    if (!target || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) continue;
    if (target.startsWith('/')) {
      errors.push(`${file}:${lineNo}: absolute local link not allowed: ${target}`);
      continue;
    }
    checkedLinks++;
    const hashIdx = target.indexOf('#');
    const rawPath = hashIdx === -1 ? target : target.slice(0, hashIdx);
    const rawFrag = hashIdx === -1 ? '' : target.slice(hashIdx + 1);
    const decodedPath = rawPath ? safeDecode(rawPath, file, lineNo) : '';
    if (decodedPath === null) continue;
    const destAbs = decodedPath ? resolve(dirname(absFile), decodedPath) : absFile;
    if (!isInsideRoot(destAbs)) {
      errors.push(`${file}:${lineNo}: link escapes repository: ${target}`);
      continue;
    }
    if (!existsSync(destAbs)) {
      errors.push(`${file}:${lineNo}: broken link: ${target}`);
      continue;
    }
    const destRel = relPosix(destAbs);
    if (destRel) ignoreCandidates.push({ file, lineNo, target, destRel });
    if ((file === 'AGENTS.md' || file === 'README.md') && destRel.startsWith('docs/') && destRel.endsWith('.md')) {
      routedDocs.add(destRel);
    }
    if (rawFrag && destAbs.endsWith('.md')) {
      const frag = safeDecode(rawFrag, file, lineNo);
      if (frag !== null && !getAnchors(destAbs).has(frag)) {
        errors.push(`${file}:${lineNo}: missing heading anchor '#${frag}' in ${decodedPath || file}`);
      }
    }
  }
}

const ignoredSet = batchGitIgnored([...new Set(ignoreCandidates.map(c => c.destRel))]);
for (const { file, lineNo, target, destRel } of ignoreCandidates) {
  if (ignoredSet.has(destRel)) {
    errors.push(`${file}:${lineNo}: link targets git-ignored path: ${target}`);
  }
}

for (const docFile of docsMdFiles) {
  if (!routedDocs.has(docFile)) {
    errors.push(`${docFile}: orphan document (must be linked from AGENTS.md or README.md)`);
  }
}

// 5. Bidirectional environment-variable parity
function collectRuntimeTs(dirRel) {
  const out = [];
  const walk = relDir => {
    const abs = resolve(rootResolved, relDir);
    if (!existsSync(abs)) return;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const next = posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'test' || entry.name === 'e2e' || next === 'apps/ui/web/src') continue;
        walk(next);
      } else if (entry.isFile() && entry.name.endsWith('.ts') && entry.name !== 'build.ts') {
        out.push(next);
      }
    }
  };
  walk(dirRel);
  return out;
}

const prodEnv = new Set();
const devOnlyEnv = new Set();
const DEV_ONLY_FILES = new Set(['apps/ui/dev.ts', 'apps/ui/web/vite.config.ts']);

for (const src of collectRuntimeTs('apps')) {
  const text = readText(resolve(rootResolved, src));
  const bucket = DEV_ONLY_FILES.has(src) ? devOnlyEnv : prodEnv;
  for (const m of text.matchAll(/\b(?:process\.env|env)\.([A-Z][A-Z0-9_]+)\b/g)) {
    if (!SYSTEM_ENV_IGNORE.has(m[1])) bucket.add(m[1]);
  }
  if (src === 'apps/ui/server/instance.ts') {
    for (const m of text.matchAll(/['"](JT_SYNC_[A-Z0-9_]+)['"]/g)) prodEnv.add(m[1]);
  }
}
for (const cfg of ['.env.example', 'docker-compose.yml', 'docker-compose.caddy.yml']) {
  const abs = resolve(rootResolved, cfg);
  if (!existsSync(abs)) continue;
  for (const m of readText(abs).matchAll(/\b(JT_SYNC_[A-Z0-9_]+)\b/g)) prodEnv.add(m[1]);
}

const configDoc = readText(resolve(rootResolved, 'docs/configuration.md'));
const contribDoc = readText(resolve(rootResolved, 'CONTRIBUTING.md'));

for (const name of [...prodEnv].sort()) {
  if (!configDoc.includes(`\`${name}\``)) {
    errors.push(`docs/configuration.md: undocumented runtime env variable '${name}'`);
  }
}
for (const name of [...devOnlyEnv].sort()) {
  if (prodEnv.has(name)) continue;
  if (!configDoc.includes(`\`${name}\``) && !contribDoc.includes(`\`${name}\``)) {
    errors.push(`CONTRIBUTING.md: undocumented dev env variable '${name}'`);
  }
}
// Reverse check: catch stale JT_SYNC_* variables documented in configuration.md
const allKnownEnv = new Set([...prodEnv, ...devOnlyEnv]);
for (const m of configDoc.matchAll(/`(JT_SYNC_[A-Z0-9_]+)`/g)) {
  if (!allKnownEnv.has(m[1])) {
    errors.push(`docs/configuration.md: documents '${m[1]}', which is not read by runtime code or Compose`);
  }
}

for (const w of warnings) console.warn(`warn: ${w}`);
if (errors.length) {
  console.error(errors.join('\n'));
  console.error(`docs: ${allMdFiles.length} md file(s), ${docsMdFiles.length} governed doc(s), ${checkedLinks} link(s), ${allKnownEnv.size} env var(s), ${errors.length} error(s)`);
  process.exit(1);
}
console.log(`docs: ${allMdFiles.length} md file(s), ${docsMdFiles.length} governed doc(s), ${checkedLinks} link(s), ${allKnownEnv.size} env var(s), 0 error(s)`);
