// Seeded property laws for the engine's highest-stakes invariants: footers, ADF and Markdown canonicalization,
// three-way decisions and the write gate. Fixed seed and bounded runs keep them deterministic and fast; a failing
// counterexample becomes a named regression test next to the property (docs/testing.md).
import assert from 'node:assert/strict';
import test from 'node:test';
import * as fc from 'fast-check';
import { cardFooters, foreignCardFooters, rawCardBody } from '../adopt-footer.ts';
import { threeWay, syncField, type FieldSide } from '../field-sync.ts';
import { bodyAdf, bodyMarkdown, cardBody, descriptionHold, issueBody, sameBlocks } from '../fields/description.ts';
import { adfBody, appendAdf, appendMarkdown, canonicalUrl, cardFooterText, FooterError, inFence, markdownBody, markerCount, parseAdf, parseMarkdown, type Adf, type AdfNode, type FooterOptions, type Link } from '../footer.ts';
import { GateRefusal, PausedRefusal, WriteGate, writesPerCycle, type WriteOperation } from '../gate.ts';
import { cardId, fixture, issueId, json } from './fixture.ts';

const seed = 20261220;
const runs = (numRuns: number) => ({seed, numRuns});

const site = 'https://example.atlassian.net';
const opts: FooterOptions = {jiraSite: site, marker: 'jt-sync-v1', acceptedMarkers: ['acme-sync-v0'], issueTypeName: 'Task'};
const olderOpts: FooterOptions = {jiraSite: site, marker: 'acme-sync-v0', issueTypeName: 'Task'};

// ---- Generators ---------------------------------------------------------------------------------
// Letters, digits, Unicode (accents, CJK, emoji with joiners, no-break space) and Markdown punctuation.
const letter = fc.constantFrom('a', 'k', 'Z', '7', 'é', 'ß', '中', '🙂', '👩‍💻', 'Ω');
const glyph = fc.oneof({weight: 6, arbitrary: letter}, {weight: 2, arbitrary: fc.constant(' ')},
  {weight: 2, arbitrary: fc.constantFrom('*', '_', '`', '[', ']', '(', ')', '#', '|', '>', '!', '~', '\\', '&', '<', '.', '-', '+', ':', '"', '\u00a0')});
const word = fc.string({unit: letter, minLength: 1, maxLength: 8});
const rawLine = fc.string({unit: glyph, maxLength: 24});
const issueKey = fc.tuple(fc.stringMatching(/^[A-Z][A-Z0-9]{0,4}$/), fc.integer({min: 1, max: 99999})).map(([key, n]) => `${key}-${n}`);
const issueLink = fc.tuple(issueKey, fc.integer({min: 1, max: 999999})).map(([key, id]): Link => ({provider: 'jira', id: String(id), url: `${site}/browse/${key}`}));
const cardLink = fc.stringMatching(/^[A-Za-z0-9]{8}$/).map((short): Link => ({provider: 'trello', id: 'a'.repeat(24), url: `https://trello.com/c/${short}`}));

/** Arbitrary Markdown text: free lines with special characters, links, headings, lists and closed code fences. */
const markdownText = fc.array(fc.oneof(
  {weight: 4, arbitrary: rawLine},
  {weight: 1, arbitrary: fc.tuple(word, word).map(([label, path]) => `See [${label}](https://example.com/${encodeURIComponent(path)}) now`)},
  {weight: 1, arbitrary: word.map(text => `## ${text}`)},
  {weight: 1, arbitrary: fc.array(fc.oneof(word, rawLine), {minLength: 1, maxLength: 3}).map(items => items.map(item => `- ${item}`).join('\n'))},
  {weight: 1, arbitrary: word.map(text => '```\n' + text + '\n```')},
  {weight: 1, arbitrary: issueKey.map(key => `\n${cardFooterText(`${site}/browse/${key}`)}\n`)}, // An unowned footer, as Unito writes it.
  {weight: 1, arbitrary: fc.constant('')},
), {maxLength: 6}).map(lines => lines.join('\n'));

/** Markdown in the supported subset: the engine's converter reports no loss for it. */
const inlineMd = fc.oneof(
  {weight: 4, arbitrary: word},
  {weight: 1, arbitrary: word.map(w => `**${w}**`)},
  {weight: 1, arbitrary: word.map(w => `*${w}*`)},
  {weight: 1, arbitrary: word.map(w => `\`${w}\``)},
  {weight: 1, arbitrary: fc.tuple(word, word).map(([label, path]) => `[${label}](https://example.com/${encodeURIComponent(path)})`)},
  {weight: 1, arbitrary: word.map(path => `https://example.com/${encodeURIComponent(path)}`)},
  {weight: 1, arbitrary: fc.constantFrom('.', ',', '!', '?', ':', '(x)', '1 + 1')},
);
const sentence = fc.array(inlineMd, {minLength: 1, maxLength: 4}).map(parts => parts.join(' '));
const supportedBlock = fc.oneof(
  {weight: 4, arbitrary: sentence},
  {weight: 1, arbitrary: fc.tuple(fc.integer({min: 1, max: 3}), sentence).map(([level, text]) => `${'#'.repeat(level)} ${text}`)},
  {weight: 1, arbitrary: fc.array(sentence, {minLength: 1, maxLength: 3}).map(items => items.map(item => `- ${item}`).join('\n'))},
  {weight: 1, arbitrary: fc.array(sentence, {minLength: 1, maxLength: 3}).map(items => items.map((item, i) => `${i + 1}. ${item}`).join('\n'))},
  {weight: 1, arbitrary: fc.tuple(fc.constantFrom('', 'ts', 'sh'), word).map(([language, code]) => '```' + language + '\n' + code + '\n```')},
  {weight: 1, arbitrary: fc.constant('---')},
);
const supportedMarkdown = fc.array(supportedBlock, {minLength: 1, maxLength: 4}).map(blocks => blocks.join('\n\n'));

const text = (value: string): AdfNode => ({type: 'text', text: value});
const paragraph = (...content: AdfNode[]): AdfNode => ({type: 'paragraph', content});
/** ADF the converter carries completely. */
const plainAdfNode = fc.oneof(
  {weight: 3, arbitrary: word.map(w => paragraph(text(w)))},
  {weight: 1, arbitrary: word.map(w => ({type: 'heading', attrs: {level: 2}, content: [text(w)]}))},
  {weight: 1, arbitrary: fc.array(word, {minLength: 1, maxLength: 3}).map(items => ({type: 'bulletList', content: items.map(item => ({type: 'listItem', content: [paragraph(text(item))]}))}))},
  {weight: 1, arbitrary: word.map(w => ({type: 'codeBlock', content: [text(w)]}))},
);
const plainAdf = fc.array(plainAdfNode, {maxLength: 5}).map((content): Adf => ({type: 'doc', version: 1, content}));
/** Rich Jira structure Markdown cannot carry. */
const richAdfNode = fc.oneof(
  word.map(w => ({type: 'table', attrs: {layout: 'default'}, content: [{type: 'tableRow', content: [{type: 'tableCell', content: [paragraph(text(w))]}, {type: 'tableCell', content: [paragraph(text('1'))]}]}]})),
  fc.constant({type: 'mediaSingle', attrs: {layout: 'center'}, content: [{type: 'media', attrs: {id: 'media-1', type: 'file', collection: 'unit'}}]}),
  word.map(w => ({type: 'panel', attrs: {panelType: 'info'}, content: [paragraph(text(w))]})),
  word.map(w => paragraph(text(`${w} `), {type: 'mention', attrs: {id: 'account-1', text: '@Unit Person'}})),
  word.map(w => paragraph(text(`${w} `), {type: 'status', attrs: {text: 'DONE', color: 'green'}})),
  word.map(w => ({type: 'expand', attrs: {title: 'More'}, content: [paragraph(text(w))]})),
  word.map(w => ({type: 'blockquote', content: [paragraph(text(w))]})),
  word.map(w => ({type: 'taskList', attrs: {localId: 'list'}, content: [{type: 'taskItem', attrs: {localId: 'task', state: 'TODO'}, content: [text(w)]}]})),
);
/** The rich node types above, also when nested in a paragraph. */
const richTypes = new Set(['table', 'mediaSingle', 'panel', 'expand', 'blockquote', 'taskList']);
const isRich = (node: AdfNode): boolean => richTypes.has(node.type) || (node.content ?? []).some(isRich) || ['mention', 'status'].includes(node.type);
const richAdf = fc.tuple(plainAdf, richAdfNode, fc.nat()).map(([doc, rich, at]): Adf => {
  const content = [...doc.content];
  content.splice(at % (content.length + 1), 0, rich as AdfNode);
  return {...doc, content};
});

/** Hosts a footer must never name: other sites, http, other ports, look-alike suffixes. */
const foreignSite = fc.oneof(
  fc.constantFrom('https://your-company.atlassian.net', 'http://example.atlassian.net', 'https://example.atlassian.net:8443', 'https://example.atlassian.net.attacker.test', 'https://jira.example.org'),
  fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/).filter(name => name !== 'example').map(name => `https://${name}.atlassian.net`),
);

// ---- 1. Footer and foreign-site laws ------------------------------------------------------------
test('Footer law: appendMarkdown round-trips the owned link and keeps the body', async () => {
  await fc.assert(fc.property(markdownText, issueLink, (body, link) => {
    fc.pre(!inFence(body + '\n', body.length + 1)); // A body ending in an open fence is refused; another law covers that.
    const out = appendMarkdown(body, link, undefined, opts);
    const owned = parseMarkdown(out, opts).filter(parsed => parsed.owned);
    assert.deepEqual(owned, [{provider: 'jira', url: canonicalUrl(link.url, opts), owned: true, id: link.id}]);
    assert.equal(markerCount(out, opts), 1);
    assert.equal(markdownBody(out, opts).trimEnd(), body.trimEnd());
  }), runs(200));
});

test('Footer law: a body ending in an open code fence is refused, never footered inside the fence', async () => {
  await fc.assert(fc.property(markdownText, fc.constantFrom('```', '~~~', '````ts'), issueLink, (body, fence, link) => {
    assert.throws(() => appendMarkdown(`${body}\n${fence}\nopen code`, link, undefined, opts), FooterError);
  }), runs(100));
});

test('Footer law: re-applying the footer is idempotent and rewrites an accepted older marker in place', async () => {
  await fc.assert(fc.property(markdownText, issueLink, issueLink, (body, link, other) => {
    fc.pre(!inFence(body + '\n', body.length + 1));
    const once = appendMarkdown(body, link, undefined, opts);
    assert.equal(appendMarkdown(once, link, undefined, opts), once);
    const moved = appendMarkdown(once, other, undefined, opts);
    assert.equal(moved, appendMarkdown(body, other, undefined, opts));
    assert.equal(markerCount(moved, opts), 1);
    const older = appendMarkdown(body, link, undefined, olderOpts);
    assert.equal(appendMarkdown(older, link, undefined, opts), once);
  }), runs(100));
  await fc.assert(fc.property(fc.option(plainAdf), cardLink, cardLink, (doc, link, other) => {
    const once = appendAdf(doc, link, undefined, opts);
    assert.deepEqual(appendAdf(once, link, undefined, opts), once);
    assert.deepEqual(appendAdf(once, other, undefined, opts), appendAdf(doc, other, undefined, opts));
    assert.deepEqual(appendAdf(appendAdf(doc, link, undefined, olderOpts), link, undefined, opts), once);
    assert.equal(parseAdf(once, opts).filter(parsed => parsed.owned).length, 1);
    assert.deepEqual(adfBody(once, opts).content, doc?.content ?? []);
  }), runs(100));
});

test('Foreign-site law: links to another Jira site, http, or a non-Trello host are always refused', async () => {
  await fc.assert(fc.property(foreignSite, issueKey, markdownText, (foreign, key, body) => {
    fc.pre(!inFence(body + '\n', body.length + 1));
    const link: Link = {provider: 'jira', id: '1', url: `${foreign}/browse/${key}`};
    assert.throws(() => canonicalUrl(link.url, opts), FooterError);
    assert.throws(() => appendMarkdown(body, link, undefined, opts), FooterError);
    if (foreign.startsWith('http:')) assert.throws(() => canonicalUrl(link.url), FooterError);
  }), runs(150));
  await fc.assert(fc.property(fc.constantFrom('https://trello.example', 'http://trello.com', 'https://trello.com.attacker.test', site), fc.option(plainAdf), (host, doc) => {
    assert.throws(() => appendAdf(doc, {provider: 'trello', id: 'a'.repeat(24), url: `${host}/c/AbCd1234`}, undefined, opts), FooterError);
  }), runs(50));
});

test('Foreign-site law: an owned marker on a foreign site is never silently dropped', async () => {
  await fc.assert(fc.property(markdownText, foreignSite, issueKey, fc.boolean(), (body, foreign, key, last) => {
    fc.pre(!inFence(body + '\n', body.length + 1));
    const line = cardFooterText(`${foreign}/browse/${key}#jt-sync-v1:jira:123`, opts);
    const desc = last ? `${body}\n\n---\n\n${line}\n` : `${line}\n\n${body || 'after'}\n`;
    // Every reader either refuses or keeps the foreign line verbatim.
    const kept = (read: () => string) => { try { assert.ok(read().includes(line)); } catch (error) { if (!(error instanceof FooterError)) throw error; } };
    kept(() => appendMarkdown(desc, {provider: 'jira', id: '9', url: `${site}/browse/DEMO-9`}, undefined, opts));
    kept(() => markdownBody(desc, opts));
    const raw = rawCardBody(desc, opts);
    assert.ok('reason' in raw || raw.body.includes(line));
    // An https footer on another site is contradictory evidence, whatever loss the rest of the body has.
    if (foreign.startsWith('https:')) {
      assert.equal(foreignCardFooters(desc, opts).length, 1);
      assert.ok('reason' in raw);
    }
    assert.equal(parseMarkdown(desc, opts).filter(parsed => parsed.owned).length, 0);
  }), runs(100));
});

test('Foreign-site regression: a later loss line does not hide a footer', () => {
  const line = cardFooterText('https://your-org.atlassian.net/browse/A-1#jt-sync-v1:jira:123', opts);
  // The loss "-" also occurs in the footer URL; after a rule its reported line was two lines late, on the footer;
  // inside a list item it was relative to the item (line 1); an inline loss on the next line of the same paragraph
  // inherited the footer's starting line.
  const descs = [`${line}\n\nSee [a](https://example.com/a) now\n-\n`, `Body\n\n---\n\nnow\n-\n\n${line}\n`, `${line}\n\n- &copy;\n`, `${line}\n\n- foo\n  -\n`, `---\n${line}\n&copy;\n`];
  for (const desc of descs) {
    assert.equal(foreignCardFooters(desc, opts).length, 1, desc);
    assert.ok('reason' in rawCardBody(desc, opts), desc);
  }
  // A legacy or an owned footer above a list-item loss or an inline loss on the next line is still read as a footer.
  for (const footer of [cardFooterText(`${site}/browse/DEMO-7`, opts), cardFooterText(`${site}/browse/DEMO-8#jt-sync-v1:jira:8`, opts)]) {
    for (const desc of [`${footer}\n\n- &copy;\n`, `${footer}\n\n- foo\n  -\n`, `---\n${footer}\n&copy;\n`]) {
      assert.equal(cardFooters(desc, opts).length, 1, desc);
    }
    // A multi-line inline loss that spans an indented continuation line (including CRLF) still marks that line as loss.
    const multiLineLoss = `See *a *b\r\n  ${footer}\r\n`;
    assert.equal(cardFooters(multiLineLoss, opts).length, 0);
  }
});

// ---- 2. ADF and Markdown canonicalization laws --------------------------------------------------
test('Canonical law: supported Markdown to ADF and back stabilizes after one pass (no ping-pong)', async () => {
  await fc.assert(fc.property(supportedMarkdown, markdown => {
    const card = cardBody(markdown);
    fc.pre(card.loss.length === 0);
    const adf = bodyAdf(card.blocks), jira = issueBody(adf);
    assert.deepEqual(jira.loss, []);
    assert.ok(sameBlocks(jira.blocks, card.blocks), 'Markdown to ADF keeps the content');
    const md = bodyMarkdown(jira.blocks), back = cardBody(md);
    assert.deepEqual(back.loss, []);
    assert.ok(sameBlocks(back.blocks, card.blocks), 'ADF to Markdown keeps the content');
    // A second pass changes nothing: both serialisations are fixed points.
    assert.equal(bodyMarkdown(back.blocks), md);
    assert.deepEqual(bodyAdf(back.blocks), bodyAdf(jira.blocks));
    // With the footers on, the next cycle sees equal sides and only stores the baseline.
    const trelloSide = cardBody(appendMarkdown(md, {provider: 'jira', id: '1', url: `${site}/browse/DEMO-1`}, undefined, opts), opts);
    const jiraSide = issueBody(appendAdf(adf, {provider: 'trello', id: 'a'.repeat(24), url: 'https://trello.com/c/AbCd1234'}, undefined, opts), opts);
    const decision = threeWay(card.blocks, {value: trelloSide.blocks, updatedAt: '2026-01-02T00:00:00Z'}, {value: jiraSide.blocks, updatedAt: '2026-01-01T00:00:00Z'}, sameBlocks);
    assert.equal(decision.kind, 'store');
  }), runs(60));
});

test('Canonical law: rich ADF structure is always reported as loss, and a write over it is held', async () => {
  await fc.assert(fc.property(richAdf, supportedMarkdown, (doc, edit) => {
    assert.deepEqual(issueBody({...doc, content: doc.content.filter(node => !isRich(node))}).loss, []);
    const jira = issueBody(doc), trello = cardBody(edit);
    fc.pre(trello.loss.length === 0 && !sameBlocks(trello.blocks, jira.blocks));
    assert.ok(jira.loss.length > 0, 'rich structure is reported');
    // Trello changed since the baseline: the plan writes Jira, the richer side, and must hold.
    const toJira = threeWay(jira.blocks, {value: trello.blocks, updatedAt: '2026-01-02T00:00:00Z'}, {value: jira.blocks, updatedAt: '2026-01-01T00:00:00Z'}, sameBlocks);
    assert.deepEqual([toJira.kind, toJira.kind === 'write' && toJira.target], ['write', 'jira']);
    assert.match(descriptionHold(toJira, trello, jira) ?? '', /^Held: writing would replace Jira content/);
    // Jira changed: the readable projection goes to the card, whose Markdown carries everything; never held.
    const toTrello = threeWay(trello.blocks, {value: trello.blocks, updatedAt: '2026-01-02T00:00:00Z'}, {value: jira.blocks, updatedAt: '2026-01-01T00:00:00Z'}, sameBlocks);
    assert.equal(toTrello.kind === 'write' && toTrello.target, 'trello');
    assert.equal(descriptionHold(toTrello, trello, jira), undefined);
  }), runs(80));
});

// ---- 3. Three-way decision, write gate and circuit breaker laws ---------------------------------
const value = fc.constantFrom('a', 'b', 'c', 'd');
const time = fc.integer({min: 0, max: 4}).map(n => `2026-01-0${n + 1}T00:00:00Z`);
const side = fc.record({value, updatedAt: time}) as fc.Arbitrary<FieldSide<string>>;

test('Three-way law: equal sides never write; a write never overwrites the only changed side', async () => {
  await fc.assert(fc.property(value, value, side, side, fc.constantFrom('both', 'trelloToJira', 'jiraToTrello') as fc.Arbitrary<'both' | 'trelloToJira' | 'jiraToTrello'>, (base, jiraBase, trello, jira, direction) => {
    const decision = threeWay(base, trello, jira, undefined, jiraBase, direction);
    const tc = trello.value !== base, jc = jira.value !== jiraBase;
    if (trello.value === jira.value) return assert.deepEqual(decision, {kind: 'store', value: trello.value});
    if (decision.kind !== 'write') return assert.ok(!(direction === 'trelloToJira' ? tc : direction === 'jiraToTrello' ? jc : tc || jc));
    const source = decision.target === 'jira' ? trello : jira;
    assert.equal(decision.value, source.value, 'the written value is the other side, never a third value');
    assert.ok(decision.target === 'jira' ? tc : jc, 'only a changed side is copied');
    if (direction !== 'both') assert.equal(decision.target, direction === 'trelloToJira' ? 'jira' : 'trello', 'one-way never writes its source');
    if (tc && jc && direction === 'both') assert.equal(decision.target, Date.parse(trello.updatedAt) >= Date.parse(jira.updatedAt) ? 'jira' : 'trello');
  }), runs(200));
});

test('Three-way law: a concurrent edit seen at read-back stores nothing, so the next cycle decides again', async () => {
  await fc.assert(fc.asyncProperty(value, side, side, value, async (base, trello, jira, observed) => {
    const writes: string[] = [], stored: string[] = [];
    await syncField({baseline: base, trello, jira, write: async (_target, next) => { writes.push(next); return true; }, readBack: async () => observed, store: next => { stored.push(next); }});
    assert.ok(writes.length <= 1);
    if (trello.value === jira.value) assert.deepEqual(writes, []);
    else if (trello.value !== base || jira.value !== base) assert.equal(writes.length, 1);
    if (writes.length) assert.deepEqual(stored, observed === writes[0] ? [observed] : [], 'a differing read-back is never stored as the baseline');
  }), runs(200));
});

/** A gate whose fake providers answer from a mutable world: the record's board or project, and its current value. */
function gateWorld(t: Parameters<typeof fixture>[0]) {
  const world = {board: '', project: '', name: 'current'};
  const f = fixture(t, async input => {
    const url = new URL(String(input));
    if (url.pathname.startsWith('/rest/')) return json({id: issueId, fields: {project: {id: world.project}, security: null, summary: world.name, labels: [], duedate: null}});
    return json({id: cardId, idBoard: world.board, closed: false, name: world.name, desc: world.name, due: null, idList: '0000000000000000000000a1'});
  });
  world.board = f.config.trello.boardId; world.project = f.config.jira.projectId;
  const pair = f.store.addPair(f.config.flow, cardId, issueId).id;
  /** A fresh window: new cycle, no pause, the loop-breaker history out of range. */
  const reset = () => {
    f.advance(600_001); f.config.dryRun = false; f.store.resume(f.config.flow); f.store.setCursor(f.config.flow, 'cappedCycles', 0);
    world.board = f.config.trello.boardId; world.project = f.config.jira.projectId; world.name = 'current';
    return new WriteGate(f.config, f.store, {jira: f.jira, trello: f.trello}, {now: f.now});
  };
  return {f, world, pair, reset};
}
const pairOps = fc.constantFrom<(v: string) => WriteOperation>(
  v => ({provider: 'trello', action: 'name', cardId, value: v}),
  v => ({provider: 'trello', action: 'desc', cardId, value: v}),
  v => ({provider: 'jira', action: 'summary', issueId, value: v}),
);
const createOps: ((container: string) => WriteOperation)[] = [
  project => ({provider: 'jira', action: 'create', projectId: project, summary: 'unit'}),
  board => ({provider: 'trello', action: 'create', boardId: board, listId: '0000000000000000000000a1', name: 'unit'}),
];

test('Gate law: dry run and pause send no mutation; the allowlist refuses before any write', async t => {
  const {f, world, pair, reset} = gateWorld(t);
  await fc.assert(fc.asyncProperty(fc.array(pairOps, {minLength: 1, maxLength: 6}), fc.constantFrom('dry-run', 'paused', 'foreign'), fc.stringMatching(/^[0-9]{5,8}$/).filter(id => id !== f.config.jira.projectId), async (ops, mode, foreign) => {
    const gate = reset(), before = f.writes().length, requests = f.requests.length;
    if (mode === 'dry-run') f.config.dryRun = true;
    if (mode === 'paused') f.store.pause(f.config.flow, 'property pause');
    if (mode === 'foreign') { world.board = foreign.padStart(24, 'f'); world.project = foreign; }
    for (const op of ops) {
      const attempt = gate.execute(op('next'), {pair, expected: 'current'});
      if (mode === 'dry-run') assert.deepEqual(await attempt, {sent: false, reason: 'dry-run'});
      else await assert.rejects(attempt, mode === 'paused' ? PausedRefusal : /Allowlist refused write/);
    }
    // Creates name their container: a foreign one is refused before any request at all.
    if (mode === 'foreign') {
      const beforeCreate = f.requests.length;
      for (const create of createOps) await assert.rejects(gate.execute(create(foreign)), /Allowlist refused write/);
      assert.equal(f.requests.length, beforeCreate, 'a foreign create sends no request at all');
    }
    assert.equal(f.writes().length, before, 'no mutation was sent');
    if (mode === 'foreign') assert.ok(f.requests.slice(requests).every(request => request.method === 'GET'));
  }), runs(60));
});

test('Gate law: a target changed since the plan is refused, never overwritten', async t => {
  const {f, world, pair, reset} = gateWorld(t);
  await fc.assert(fc.asyncProperty(pairOps, value, value, async (op, planned, current) => {
    const gate = reset(), before = f.writes().length;
    world.name = current;
    const attempt = gate.execute(op('next'), {pair, expected: planned});
    if (planned === current) assert.equal((await attempt).sent, true);
    else await assert.rejects(attempt, /Stale plan/);
    assert.equal(f.writes().length - before, planned === current ? 1 : 0);
  }), runs(100));
});

test('Circuit-breaker law: at most ten writes per pair field in ten minutes, then the flow pauses', async t => {
  const {f, pair, reset} = gateWorld(t);
  let tripped = 0;
  const wait = fc.oneof({weight: 3, arbitrary: fc.constant(0)}, {weight: 1, arbitrary: fc.integer({min: 1, max: 300_000})});
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(pairOps, wait), {minLength: 1, maxLength: 24, size: 'max'}), async steps => {
    const gate = reset(), first = (f.store.recentWrites(1)[0]?.id ?? 0) + 1;
    let refused = false;
    for (const [op, ms] of steps) {
      f.advance(ms);
      await gate.beginCycle();
      try {
        const result = await gate.execute(op('next'), {pair, expected: 'current'});
        assert.ok(result.sent && !refused, 'nothing is sent once the breaker paused the flow');
      } catch (error) {
        assert.ok(error instanceof GateRefusal);
        assert.match(f.store.pauseReason(f.config.flow) ?? '', /Loop breaker|Writes paused/);
        refused = true;
      }
    }
    tripped += Number(refused);
    // The write log is the breaker's own evidence: any ten minutes hold at most ten sent writes per pair field.
    const sent = f.store.recentWrites(100).filter(row => row.id >= first && row.outcome === 'applied');
    for (const end of sent) assert.ok(sent.filter(row => row.field === end.field && row.time > end.time - 600_000 && row.time <= end.time).length <= 10);
  }), runs(30));
  assert.ok(tripped > 0, 'the generated sequences reach the breaker');
});

test('Circuit-breaker law: one cycle sends at most the soft limit; the rest is deferred, not sent', async t => {
  const {f, reset} = gateWorld(t);
  await fc.assert(fc.asyncProperty(fc.integer({min: writesPerCycle - 3, max: writesPerCycle + 12}), async attempts => {
    const gate = reset(), before = f.writes().length;
    let deferred = 0;
    for (let n = 0; n < attempts; n++) {
      const result = await gate.execute({provider: 'jira', action: 'create', projectId: f.config.jira.projectId, summary: `unit ${n}`});
      if (!result.sent) { assert.equal(result.reason, 'deferred'); deferred++; }
    }
    assert.equal(f.writes().length - before, Math.min(attempts, writesPerCycle));
    assert.equal(deferred, Math.max(0, attempts - writesPerCycle));
    assert.equal(f.store.pauseReason(f.config.flow), undefined);
  }), runs(6));
});
