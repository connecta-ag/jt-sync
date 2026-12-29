import assert from 'node:assert/strict';
import test from 'node:test';
import { bodyAdf, bodyMarkdown, cardBody, descriptionHandler, descriptionHold, issueBody, mediaEquivalent, sameBlocks } from '../fields/description.ts';
import { threeWay } from '../field-sync.ts';
import { Engine } from '../engine.ts';
import { JiraClient } from '../clients/jira.ts';
import { TrelloClient } from '../clients/trello.ts';
import { cardId, fixture, issueId, json } from './fixture.ts';
import { appendAdf, appendMarkdown, type Adf, type Link } from '../footer.ts';

const issue: Link = {provider: 'jira', id: '123', url: 'https://example.atlassian.net/browse/DEMO-1'};
const card: Link = {provider: 'trello', id: 'aaaaaaaaaaaaaaaaaaaaaaaa', url: 'https://trello.com/c/abcdefgh'};
const rich = '## Rich heading\n\nSome **bold** text with a [link](https://example.com/page) and `inline code`.\n\n- First item\n  - Nested item\n- Second item\n';
const table: Adf = {type: 'doc', version: 1, content: [{type: 'table', attrs: {layout: 'default'}, content: [
  {type: 'tableRow', content: [{type: 'tableHeader', content: [{type: 'paragraph', content: [{type: 'text', text: 'Name'}]}]}, {type: 'tableHeader', content: [{type: 'paragraph', content: [{type: 'text', text: 'Value'}]}]}]},
  {type: 'tableRow', content: [{type: 'tableCell', content: [{type: 'paragraph', content: [{type: 'text', text: 'alpha'}]}]}, {type: 'tableCell', content: [{type: 'paragraph', content: [{type: 'text', text: '1'}]}]}]}]}]};

test('The body excludes the footer on both sides, and a footer change is no body change', () => {
  const withFooter = cardBody(appendMarkdown(rich, issue)), moved = cardBody(appendMarkdown(rich, {...issue, url: 'https://example.atlassian.net/browse/DEMO-2'}));
  assert.ok(sameBlocks(withFooter.blocks, cardBody(rich).blocks));
  assert.ok(sameBlocks(withFooter.blocks, moved.blocks));
  const adf = appendAdf(bodyAdf(withFooter.blocks), card);
  assert.ok(sameBlocks(issueBody(adf).blocks, withFooter.blocks));
  assert.ok(sameBlocks(issueBody(appendAdf(adf, {...card, url: 'https://trello.com/c/other'})).blocks, withFooter.blocks));
  assert.deepEqual(cardBody(appendMarkdown('', issue)).blocks, []);
  assert.deepEqual(issueBody(appendAdf(null, card)).blocks, []);
});

test('Canonical comparison ignores re-serialisation, and the rich content survives both directions', () => {
  assert.ok(sameBlocks(cardBody('* one\n* two\n\n\n').blocks, cardBody('- one\n- two').blocks));
  const blocks = cardBody(rich).blocks;
  assert.equal(cardBody(rich).loss.length, 0);
  assert.ok(sameBlocks(issueBody(bodyAdf(blocks)).blocks, blocks));
  assert.ok(sameBlocks(cardBody(bodyMarkdown(issueBody(bodyAdf(blocks)).blocks)).blocks, blocks));
});

test('A Jira table reaches the card as readable rows and is reported as a loss', () => {
  const body = issueBody(table);
  assert.equal(body.loss[0].node, 'table');
  assert.equal(bodyMarkdown(body.blocks), 'Name | Value\nalpha | 1');
  assert.deepEqual(cardBody(bodyMarkdown(body.blocks)).loss, [], 'Pipes in card text are no loss');
  assert.ok(sameBlocks(cardBody(bodyMarkdown(body.blocks)).blocks, body.blocks));
});

test('Hold rule: a write over a side with converter loss is held, the other direction continues', () => {
  const t = cardBody('edited on the card'), j = issueBody(table), base = issueBody(table).blocks;
  const toJira = threeWay(base, {value: t.blocks, updatedAt: '2026-11-13T12:00:00Z'}, {value: j.blocks, updatedAt: '2026-11-13T11:00:00Z'}, sameBlocks);
  assert.match(descriptionHold(toJira, t, j)!, /Jira content the converter cannot carry/);
  const toTrello = threeWay(t.blocks, {value: t.blocks, updatedAt: '2026-11-13T12:00:00Z'}, {value: j.blocks, updatedAt: '2026-11-13T13:00:00Z'}, sameBlocks);
  assert.equal(toTrello.kind === 'write' && toTrello.target, 'trello');
  assert.equal(descriptionHold(toTrello, t, j), undefined);
});

test('Plain text never becomes a Jira mention', () => {
  assert.doesNotMatch(JSON.stringify(bodyAdf(cardBody('@Human please check [@Other](https://example.com)').blocks)), /"mention"/);
});

const t = (text: string, marks?: {type: string; attrs?: Record<string, unknown>}[]) => ({type: 'text', text, ...(marks ? {marks} : {})});
const doc = (...content: Adf['content']): Adf => ({type: 'doc', version: 1, content});
test('Loss classes: formatting without content is dropped silently and never holds', () => {
  const body = issueBody(doc(
    {type: 'paragraph', attrs: {localId: 'p1'}, marks: [{type: 'alignment', attrs: {align: 'center'}}], content: [
      t('red', [{type: 'textColor', attrs: {color: '#ff0000'}}]), t(' under', [{type: 'underline'}]), {type: 'hardBreak', attrs: {text: '\n'}},
      t('x', [{type: 'subsup', attrs: {type: 'sup'}}]), t(' bg', [{type: 'backgroundColor', attrs: {color: '#eee'}}]), t(' old', [{type: 'strike'}]),
      {type: 'emoji', attrs: {shortName: ':smile:', id: '1f604', text: '😄'}}]},
    {type: 'bulletList', attrs: {localId: 'l1'}, content: [{type: 'listItem', attrs: {localId: 'i1'}, content: [{type: 'paragraph', content: [t('item')]}]}]}));
  assert.deepEqual(body.loss, []);
  assert.equal(bodyMarkdown(body.blocks), 'red under\nx bg old😄\n\n- item');
});
test('Loss classes: structure and unknown content holds', () => {
  const structure: Adf['content'] = [
    {type: 'paragraph', content: [{type: 'mention', attrs: {id: 'a', text: '@Person'}}]},
    {type: 'paragraph', content: [{type: 'status', attrs: {text: 'DONE', color: 'green'}}]},
    {type: 'paragraph', content: [{type: 'date', attrs: {timestamp: '1700000000000'}}]},
    {type: 'paragraph', content: [{type: 'emoji', attrs: {shortName: ':custom:', id: 'x'}}]},
    {type: 'panel', attrs: {panelType: 'info'}, content: [{type: 'paragraph', content: [t('note')]}]},
    {type: 'expand', attrs: {title: 'More'}, content: [{type: 'paragraph', content: [t('hidden')]}]},
    {type: 'mediaSingle', content: [{type: 'media', attrs: {id: 'm', type: 'file', collection: 'c'}}]},
    {type: 'taskList', attrs: {localId: 't'}, content: [{type: 'taskItem', attrs: {localId: 'ti', state: 'TODO'}, content: [t('task')]}]},
    {type: 'inlineCard', attrs: {}}, {type: 'somethingNew'}
  ];
  for (const node of structure) assert.ok(issueBody(doc(node)).loss.length > 0, node.type + ' ' + JSON.stringify(node.content?.[0]?.type ?? ''));
});
test('Trello text the writer reproduces is no loss; text it would change still holds', () => {
  assert.deepEqual(cardBody('| a | b |\n|---|---|\n| 1 | 2 |\n\n> quoted\n\n~~gone~~ and a|b').loss, []);
  assert.ok(cardBody('*a **b* c**').loss.length > 0);
});

// Whole-block images: a card image line of a card attachment and a Jira image block at the same place.
const attachment = (n: number) => `https://trello.com/1/cards/${'a'.repeat(24)}/attachments/${String(n).padStart(24, 'b')}/download/image${n}.webp`;
const image = (n = 1) => `![image${n}.webp](${attachment(n)})`;
const media = (id = 'm1'): Adf['content'][number] => ({type: 'mediaSingle', attrs: {layout: 'center'}, content: [{type: 'media', attrs: {id, type: 'file', collection: 'c'}}]});
const para = (text: string): Adf['content'][number] => ({type: 'paragraph', content: [t(text)]});
const empty: Adf['content'][number] = {type: 'paragraph', content: []};
const equivalent = (desc: string, adf: Adf) => mediaEquivalent(cardBody(desc), issueBody(adf));

test('Media: a card image line and a Jira image block at the same position are equivalent', () => {
  const card = cardBody(`Before\n\n${image()}\n\nAfter`), jira = issueBody(doc(para('Before'), media(), para('After')));
  assert.deepEqual([card.media, jira.media], [[1], [1]]);
  assert.ok(!sameBlocks(card.blocks, jira.blocks), 'sameBlocks stays strict');
  assert.ok(mediaEquivalent(card, jira));
  assert.ok(equivalent(`${image(1)}\n\n${image(2)}`, doc(media('m1'), media('m2'))), 'Two images');
  const preview = `https://trello.com/1/cards/${'a'.repeat(24)}/attachments/${'b'.repeat(24)}/previews/${'c'.repeat(24)}/download/photo.webp`;
  assert.ok(equivalent(`Before\n\n![photo.webp](${preview})`, doc(para('Before'), media())), 'Preview address');
  assert.ok(!equivalent(`Before\n\n![photo.webp](${preview.replace('/previews/', '/other/')})`, doc(para('Before'), media())), 'No other path');
  const spaced = issueBody(doc(empty, para('Intro'), empty, media('m1'), empty, media('m2'), para('End')));
  assert.deepEqual(spaced.media, [1, 2], 'Empty paragraphs emit no block');
  assert.ok(mediaEquivalent(cardBody(`Intro\n\n${image(1)}\n\n${image(2)}\n\nEnd`), spaced));
});

test('Media: anything else is not equivalent', () => {
  const panel: Adf['content'][number] = {type: 'panel', attrs: {panelType: 'info'}, content: [media()]};
  const tableNode: Adf['content'][number] = {type: 'table', content: [{type: 'tableRow', content: [{type: 'tableCell', content: [media()]}]}]};
  const caption: Adf['content'][number] = {type: 'mediaSingle', content: [{type: 'media', attrs: {id: 'm', type: 'file', collection: 'c'}}, {type: 'caption', content: [t('cap')]}]};
  const group: Adf['content'][number] = {type: 'mediaGroup', content: [{type: 'media', attrs: {id: 'm', type: 'file', collection: 'c'}}]};
  const mention: Adf['content'][number] = {type: 'paragraph', content: [{type: 'mention', attrs: {id: 'a', text: '@Person'}}]};
  const cases: [string, string, Adf][] = [
    ['text differs', `Before changed\n\n${image()}`, doc(para('Before'), media())],
    ['image only on the card', `Before\n\n${image()}`, doc(para('Before'), para('Other'))],
    ['image only in Jira', 'Before\n\nOther', doc(para('Before'), media())],
    ['reordered blocks', `${image()}\n\nBefore`, doc(para('Before'), media())],
    ['image inside a text paragraph', `Text ${image()}`, doc(media())],
    ['caption', image(), doc(caption)],
    ['mediaGroup', image(), doc(group)],
    ['inside a panel', image(), doc(panel)],
    ['inside a table', image(), doc(tableNode)],
    ['literal [media omitted] text', image(), doc(para('[media omitted]'))],
    ['external image address', '![image.webp](https://example.com/image.webp)', doc(media())],
    ['empty alt text', `![](${attachment(1)})`, doc(media())],
    ['another Jira structure loss', `${image()}\n\n@Person`, doc(media(), mention)]
  ];
  for (const [name, desc, adf] of cases) assert.equal(equivalent(desc, adf), false, name);
  assert.ok(equivalent(`${image()}\n\n@Person`, doc(media(), para('@Person'))), 'Only the mention made the last case differ');
});

test('Media: an edit is written only when each side keeps its own images; otherwise it is held', () => {
  const card = cardBody(`Before\n\n${image()}`), jira = issueBody(doc(para('Before edited'), media()));
  assert.equal(descriptionHold({kind: 'write', target: 'trello', value: jira.blocks}, card, jira), undefined, 'Spliced write to the card');
  assert.equal(descriptionHold({kind: 'write', target: 'jira', value: card.blocks}, card, jira), undefined, 'Spliced write to Jira');
  const noImage = issueBody(doc(para('Before edited')));
  assert.match(descriptionHold({kind: 'write', target: 'trello', value: noImage.blocks}, card, noImage)!, /card image the Jira description cannot carry/);
  assert.equal(descriptionHold({kind: 'write', target: 'trello', value: cardBody(`Before edited\n\n${image()}`).blocks}, card, noImage), undefined, 'A value that keeps the image is written');
  const plain = cardBody('Before');
  assert.match(descriptionHold({kind: 'write', target: 'jira', value: plain.blocks}, plain, jira)!, /Jira content the converter cannot carry/);
  assert.equal(descriptionHold({kind: 'write', target: 'trello', value: jira.blocks}, plain, jira), undefined, 'A card without an image still receives Jira text');
});

test('Media: a held equivalent pair clears with no write, keeps a dual baseline and writes later edits around the images', async t => {
  const f = fixture(t, async (input, init) => {
    const u = new URL(String(input)), method = init?.method ?? 'GET';
    if (method === 'GET' && u.pathname.endsWith('/search/jql')) return json({issues: [state.issue], isLast: true});
    if (method === 'GET' && /\/boards\/[^/]+\/cards$/.test(u.pathname)) return json([state.card]);
    if (method === 'GET' && /\/cards\/[^/]+$/.test(u.pathname)) return json(state.card);
    if (method === 'GET' && /\/issue\/[^/]+$/.test(u.pathname)) return json(state.issue);
    if (method === 'PUT' && /\/issue\/[^/]+$/.test(u.pathname)) { state.issue.fields.description = JSON.parse(String(init!.body)).fields.description; return new Response(null, {status: 204}); }
    if (method === 'PUT' && /\/cards\/[^/]+$/.test(u.pathname)) { state.card.desc = JSON.parse(String(init!.body)).desc; return json(state.card); }
    throw new Error(`Unexpected stub route ${method} ${u.pathname}`);
  });
  const tLink: Link = {provider: 'trello', id: cardId, url: 'https://trello.com/c/short1'}, jLink: Link = {provider: 'jira', id: issueId, url: 'https://example.atlassian.net/browse/DEMO-1'};
  const cardDesc = (text: string) => appendMarkdown(`${text}\n\n${image()}\n\nAfter`, jLink), issueDesc = (text: string) => appendAdf(doc(empty, para(text), media(), para('After')), tLink);
  const state = {
    card: {id: cardId, idBoard: f.config.trello.boardId, idList: f.config.status.lists[0].listId, name: 'DEMO-1 ⁃ Title', desc: cardDesc('Before'), closed: false, shortLink: 'short1', url: tLink.url, dateLastActivity: '2026-11-13T12:00:00Z'},
    issue: {id: issueId, key: 'DEMO-1', fields: {project: {id: f.config.jira.projectId}, security: null, summary: 'Title', description: issueDesc('Before'), created: '2026-11-13T11:00:00Z', updated: '2026-11-13T12:00:00Z', status: {id: '10100', name: 'Backlog'}}}
  };
  f.store.enable(f.config.flow, '2026-11-13T10:00:00Z');
  const pair = f.store.completeIntent(f.store.prepareIntent(f.config.flow, 'trello', cardId, 'jira', {title: 'Title', origin: tLink}), cardId, issueId, 'DEMO-1', tLink.url, 'Title');
  const tBlocks = cardBody(state.card.desc).blocks, jBlocks = issueBody(state.issue.fields.description).blocks;
  f.store.setBaseline(pair.id, 'description', jBlocks);
  f.store.hold('jira', issueId, 'description', 'Held: writing would replace Jira content the converter cannot carry (mediaSingle: Unsupported block rendered as readable text)');
  let sets = 0;
  const setBaseline = f.store.setBaseline.bind(f.store);
  f.store.setBaseline = (...args: Parameters<typeof setBaseline>) => { sets++; setBaseline(...args); };
  const runtime: any = {gate: f.gate, jira: new JiraClient(f.config, f.jira, f.gate), trello: new TrelloClient(f.config, f.trello, f.gate), missing: {}};
  const cycle = () => { const engine = new Engine(f.config, f.store, runtime, {sync: false}); engine.register(descriptionHandler); return engine.cycle(); };

  await cycle();
  assert.equal(f.store.holdReason('jira', issueId, 'description'), undefined, 'Cycle 1 clears the hold');
  assert.equal(f.store.holdReason('trello', cardId, 'description'), undefined);
  assert.deepEqual(f.store.baseline(pair.id, 'description'), {value: tBlocks, jiraValue: jBlocks, heldReason: null}, 'One baseline per side');
  assert.equal(sets, 1);
  for (let n = 2; n <= 3; n++) await cycle();
  assert.equal(sets, 1, 'Cycles 2 and 3 leave the baseline rows unchanged');
  assert.equal(f.writes().length, 0);

  state.card.desc = cardDesc('Before edited on the card'); state.card.dateLastActivity = '2026-11-13T12:05:00Z';
  for (let n = 1; n <= 3; n++) await cycle();
  assert.equal(f.writes().length, 1);
  assert.deepEqual(state.issue.fields.description.content.find(node => node.type === 'mediaSingle'), media(), 'Jira keeps its image node');
  state.issue.fields.description = issueDesc('Before edited in Jira'); state.issue.fields.updated = '2026-11-13T12:10:00Z';
  for (let n = 1; n <= 3; n++) await cycle();
  assert.equal(f.writes().length, 2);
  assert.ok(state.card.desc.startsWith(`Before edited in Jira\n\n${image()}\n\nAfter`), 'The card keeps its image line');
  assert.equal(f.store.holdReason('jira', issueId, 'description'), undefined);
  assert.equal(f.store.holdReason('trello', cardId, 'description'), undefined);
  assert.equal(f.store.pauseReason(f.config.flow), undefined, 'The flow never pauses');
  assert.deepEqual(f.store.baseline(pair.id, 'description'), {value: cardBody(state.card.desc).blocks, jiraValue: issueBody(state.issue.fields.description).blocks, heldReason: null});
});

// Engine-level harness for spliced writes: one pair, a stored baseline, stubbed providers that keep what is written.
const tLink: Link = {provider: 'trello', id: cardId, url: 'https://trello.com/c/short1'}, jLink: Link = {provider: 'jira', id: issueId, url: 'https://example.atlassian.net/browse/DEMO-1'};
function mediaPair(ctx: Parameters<typeof fixture>[0], body: {card: string; issue: Adf}, base: {trello: unknown; jira: unknown}, newer: 'trello' | 'jira' = 'trello') {
  const state = {
    card: {id: cardId, idBoard: '', idList: '', name: 'DEMO-1 ⁃ Title', desc: appendMarkdown(body.card, jLink), closed: false, shortLink: 'short1', url: tLink.url, dateLastActivity: newer === 'trello' ? '2026-11-13T12:30:00Z' : '2026-11-13T12:00:00Z'},
    issue: {id: issueId, key: 'DEMO-1', fields: {project: {id: ''}, security: null, summary: 'Title', description: appendAdf(body.issue, tLink), created: '2026-11-13T11:00:00Z', updated: newer === 'jira' ? '2026-11-13T12:30:00Z' : '2026-11-13T12:00:00Z', status: {id: '10100', name: 'Backlog'}}}
  };
  const f = fixture(ctx, async (input, init) => {
    const u = new URL(String(input)), method = init?.method ?? 'GET';
    if (method === 'GET' && u.pathname.endsWith('/search/jql')) return json({issues: [state.issue], isLast: true});
    if (method === 'GET' && /\/boards\/[^/]+\/cards$/.test(u.pathname)) return json([state.card]);
    if (method === 'GET' && /\/cards\/[^/]+$/.test(u.pathname)) return json(state.card);
    if (method === 'GET' && /\/issue\/[^/]+$/.test(u.pathname)) return json(state.issue);
    if (method === 'PUT' && /\/issue\/[^/]+$/.test(u.pathname)) { state.issue.fields.description = JSON.parse(String(init!.body)).fields.description; return new Response(null, {status: 204}); }
    if (method === 'PUT' && /\/cards\/[^/]+$/.test(u.pathname)) { state.card.desc = JSON.parse(String(init!.body)).desc; return json(state.card); }
    throw new Error(`Unexpected stub route ${method} ${u.pathname}`);
  });
  state.card.idBoard = f.config.trello.boardId; state.card.idList = f.config.status.lists[0].listId; state.issue.fields.project.id = f.config.jira.projectId;
  f.store.enable(f.config.flow, '2026-11-13T10:00:00Z');
  const pair = f.store.completeIntent(f.store.prepareIntent(f.config.flow, 'trello', cardId, 'jira', {title: 'Title', origin: tLink}), cardId, issueId, 'DEMO-1', tLink.url, 'Title');
  f.store.setBaseline(pair.id, 'description', base.trello, null, base.jira);
  const runtime: any = {gate: f.gate, jira: new JiraClient(f.config, f.jira, f.gate), trello: new TrelloClient(f.config, f.trello, f.gate), missing: {}};
  const cycle = () => { const engine = new Engine(f.config, f.store, runtime, {sync: false}); engine.register(descriptionHandler); return engine.cycle(); };
  const quiet = () => {
    assert.equal(f.store.holdReason('jira', issueId, 'description'), undefined);
    assert.equal(f.store.holdReason('trello', cardId, 'description'), undefined);
    assert.equal(f.store.pauseReason(f.config.flow), undefined, 'The flow never pauses');
    assert.deepEqual(f.store.baseline(pair.id, 'description'), {value: cardBody(state.card.desc).blocks, jiraValue: issueBody(state.issue.fields.description).blocks, heldReason: null}, 'One baseline per side');
  };
  return {f, state, pair, cycle, quiet};
}
const bodyOf = (desc: string) => desc.slice(0, desc.indexOf('\n\n---\n\n'));
const adfWrites = (f: ReturnType<typeof fixture>) => f.writes().filter(w => w.method === 'PUT' && /\/issue\//.test(w.path)).map(w => (w.body as {fields: {description: Adf}}).fields.description);
const cardWrites = (f: ReturnType<typeof fixture>) => f.writes().filter(w => w.method === 'PUT' && /\/cards\//.test(w.path)).map(w => (w.body as {desc: string}).desc);

test('Media splice: a card edit reaches Jira with the original image node, then three quiet cycles', async ctx => {
  const raw = {type: 'mediaSingle', attrs: {layout: 'wide', width: 640}, content: [{type: 'media', attrs: {id: 'f00d-1', type: 'file', collection: 'contentId-123', width: 1200, height: 800, alt: 'shot'}}]} as Adf['content'][number];
  const before = issueBody(doc(para('Before'), raw, para('After'))).blocks;
  const p = mediaPair(ctx, {card: `Before edited\n\n${image()}\n\nAfter`, issue: doc(para('Before'), raw, para('After'))}, {trello: cardBody(`Before\n\n${image()}\n\nAfter`).blocks, jira: before});
  for (let n = 1; n <= 3; n++) { await p.cycle(); assert.equal(p.f.writes().length, 1, `cycle ${n}`); }
  const [written] = adfWrites(p.f);
  assert.deepEqual(written.content[1], raw, 'The raw mediaSingle node, attrs and ids unchanged');
  assert.deepEqual(written.content.slice(0, 1), [para('Before edited')]);
  assert.deepEqual(written.content[2], para('After'));
  p.quiet();
});

test('Media splice: an issue edit reaches the card with the original image line, then three quiet cycles', async ctx => {
  const line = `![Screen shot (1).webp](${attachment(1)})`;
  const p = mediaPair(ctx, {card: `Before\n\n${line}\n\nAfter`, issue: doc(para('Before *edited*'), media(), para('After'))}, {trello: cardBody(`Before\n\n${line}\n\nAfter`).blocks, jira: issueBody(doc(para('Before'), media(), para('After'))).blocks}, 'jira');
  for (let n = 1; n <= 3; n++) { await p.cycle(); assert.equal(p.f.writes().length, 1, `cycle ${n}`); }
  const [desc] = cardWrites(p.f);
  assert.equal(bodyOf(desc), `Before \\*edited\\*\n\n${line}\n\nAfter`, 'The raw image line byte for byte');
  p.quiet();
});

test('Media splice: two images with text between them, edited in either direction', async ctx => {
  const card = (b: string) => `Intro\n\n${image(1)}\n\n${b}\n\n${image(2)}\n\nEnd`, issue = (b: string) => doc(para('Intro'), media('m1'), para(b), media('m2'), para('End'));
  await ctx.test('card to Jira', async sub => {
    const p = mediaPair(sub, {card: card('Middle edited'), issue: issue('Middle')}, {trello: cardBody(card('Middle')).blocks, jira: issueBody(issue('Middle')).blocks});
    for (let n = 1; n <= 3; n++) await p.cycle();
    assert.equal(p.f.writes().length, 1);
    assert.deepEqual(adfWrites(p.f)[0].content.slice(0, 5), issue('Middle edited').content);
    p.quiet();
  });
  await ctx.test('Jira to card', async sub => {
    const p = mediaPair(sub, {card: card('Middle'), issue: issue('Middle edited')}, {trello: cardBody(card('Middle')).blocks, jira: issueBody(issue('Middle')).blocks}, 'jira');
    for (let n = 1; n <= 3; n++) await p.cycle();
    assert.equal(p.f.writes().length, 1);
    assert.equal(bodyOf(cardWrites(p.f)[0]), card('Middle edited'));
    p.quiet();
  });
});

test('Media splice: text moved around the images keeps the images in their order', async ctx => {
  await ctx.test('card text moved before the first image', async sub => {
    const p = mediaPair(sub, {card: `Moved\n\n${image(1)}\n\nIntro\n\n${image(2)}`, issue: doc(para('Intro'), media('m1'), para('Moved'), media('m2'))},
      {trello: cardBody(`Intro\n\n${image(1)}\n\nMoved\n\n${image(2)}`).blocks, jira: issueBody(doc(para('Intro'), media('m1'), para('Moved'), media('m2'))).blocks});
    for (let n = 1; n <= 3; n++) await p.cycle();
    assert.equal(p.f.writes().length, 1);
    assert.deepEqual(adfWrites(p.f)[0].content.slice(0, 4), [para('Moved'), media('m1'), para('Intro'), media('m2')]);
    p.quiet();
  });
  await ctx.test('issue text moved after the last image', async sub => {
    const p = mediaPair(sub, {card: `Intro\n\n${image(1)}\n\nMiddle\n\n${image(2)}`, issue: doc(media('m1'), media('m2'), para('Intro'), para('Middle'))},
      {trello: cardBody(`Intro\n\n${image(1)}\n\nMiddle\n\n${image(2)}`).blocks, jira: issueBody(doc(para('Intro'), media('m1'), para('Middle'), media('m2'))).blocks}, 'jira');
    for (let n = 1; n <= 3; n++) await p.cycle();
    assert.equal(p.f.writes().length, 1);
    assert.equal(bodyOf(cardWrites(p.f)[0]), `${image(1)}\n\n${image(2)}\n\nIntro\n\nMiddle`);
    p.quiet();
  });
});

test('Media splice: differing image counts or other Jira structure are held as before, with no write', async ctx => {
  const mention: Adf['content'][number] = {type: 'paragraph', content: [{type: 'mention', attrs: {id: 'a', text: '@Person'}}]};
  const cases: {name: string; card: string; issue: Adf; base: [string, Adf]; newer: 'trello' | 'jira'; target: 'jira' | 'trello'; reason: RegExp}[] = [
    {name: 'image added on the card', card: `Text\n\n${image(1)}\n\n${image(2)}`, issue: doc(para('Text'), media()), base: [`Text\n\n${image(1)}`, doc(para('Text'), media())], newer: 'trello', target: 'jira', reason: /Jira content the converter cannot carry \(mediaSingle/},
    {name: 'image removed on the card', card: 'Text', issue: doc(para('Text'), media()), base: [`Text\n\n${image(1)}`, doc(para('Text'), media())], newer: 'trello', target: 'jira', reason: /Jira content the converter cannot carry \(mediaSingle/},
    {name: 'image added in Jira', card: `Text\n\n${image(1)}`, issue: doc(para('Text'), media('m1'), media('m2')), base: [`Text\n\n${image(1)}`, doc(para('Text'), media('m1'))], newer: 'jira', target: 'trello', reason: /card image the Jira description cannot carry/},
    {name: 'image removed in Jira', card: `Text\n\n${image(1)}`, issue: doc(para('Text edited')), base: [`Text\n\n${image(1)}`, doc(para('Text'), media())], newer: 'jira', target: 'trello', reason: /card image the Jira description cannot carry/},
    {name: 'a mention next to the image', card: `Text edited\n\n${image(1)}\n\n@Person`, issue: doc(para('Text'), media(), mention), base: [`Text\n\n${image(1)}\n\n@Person`, doc(para('Text'), media(), mention)], newer: 'trello', target: 'jira', reason: /Jira content the converter cannot carry \(mediaSingle/},
    {name: 'a table next to the image', card: `Text edited\n\n${image(1)}\n\nName | Value\nalpha | 1`, issue: doc(para('Text'), media(), table.content[0]), base: [`Text\n\n${image(1)}\n\nName | Value\nalpha | 1`, doc(para('Text'), media(), table.content[0])], newer: 'trello', target: 'jira', reason: /Jira content the converter cannot carry/}
  ];
  for (const item of cases) await ctx.test(item.name, async sub => {
    const p = mediaPair(sub, {card: item.card, issue: item.issue}, {trello: cardBody(item.base[0]).blocks, jira: issueBody(item.base[1]).blocks}, item.newer);
    for (let n = 1; n <= 3; n++) await p.cycle();
    assert.equal(p.f.writes().length, 0);
    assert.match(p.f.store.holdReason(item.target, item.target === 'jira' ? issueId : cardId, 'description')!, item.reason);
  });
});

// The live shape: [A, B, image, C, D, image] on both sides, C written with a link on the card and as a bare address in Jira.
const live = {
  cardEdited: `Alpha\n\nBravo\n\n${image(1)}\n\nSee [the guide](https://example.com/guide).\n\nDelta\n\n${image(2)}`,
  issue: doc(para('Alpha'), para('Bravo'), media('m1'), para('See https://example.com/guide.'), para('Delta'), media('m2'))
};
test('Media splice: the live held shape adopted with Trello leading is written once to Jira keeping both images', async ctx => {
  const t = cardBody(live.cardEdited), j = issueBody(live.issue);
  assert.deepEqual([t.media, j.media], [[2, 5], [2, 5]]);
  assert.ok(!mediaEquivalent(t, j));
  const p = mediaPair(ctx, {card: live.cardEdited, issue: live.issue}, {trello: j.blocks, jira: j.blocks}, 'jira');
  p.f.store.hold('jira', issueId, 'description', 'Held: writing would replace Jira content the converter cannot carry (mediaSingle: Unsupported block rendered as readable text)');
  for (let n = 1; n <= 3; n++) { await p.cycle(); assert.equal(p.f.writes().length, 1, `cycle ${n}`); }
  const content = adfWrites(p.f)[0].content;
  assert.deepEqual([content[2], content[5]], [media('m1'), media('m2')]);
  assert.ok(sameBlocks(issueBody(p.state.issue.fields.description).blocks.filter((_, i) => i !== 2 && i !== 5), t.blocks.filter((_, i) => i !== 2 && i !== 5)));
  assert.equal(p.f.requests.filter(r => r.method === 'PUT').length, 1);
  p.quiet();
});

// E-mail links: a strict mailto link is a link on both sides; any other mailto target stays as before.
const zwnj = '\u200c', mailLink = (text: string, address: string, title?: string) => t(text, [{type: 'link', attrs: {href: `mailto:${address}`, ...(title === undefined ? {} : {title})}}]);
const mailSpan = (address: string, text = address) => ({text, marks: [], href: `mailto:${address}`});
test('Mail links: the two live shapes come out block-equal with no loss and round trip', () => {
  const a = 'Alice.Smith@example.org', b = 'Bob.Jones@example.org';
  const shapes: [string, Adf][] = [
    [`Alice Smith\n[${a}](mailto:${a} "${zwnj}")`, doc({type: 'paragraph', content: [t('Alice Smith'), {type: 'hardBreak'}, mailLink(a, a)]})],
    [`From: Jones, Bob <[${b}](mailto:${b} "${zwnj}")>\nSent: today`, doc({type: 'paragraph', content: [t('From: Jones, Bob <'), mailLink(b, b, zwnj), t('>'), {type: 'hardBreak'}, t('Sent: today')]})]
  ];
  for (const [desc, adf] of shapes) {
    const card = cardBody(desc), jira = issueBody(adf);
    assert.deepEqual([card.loss, jira.loss], [[], []]);
    assert.ok(sameBlocks(card.blocks, jira.blocks), desc);
    const address = desc.includes(a) ? a : b, block = card.blocks[0];
    assert.ok(block.type === 'paragraph' && block.content.some(span => span.text === address && span.href === `mailto:${address}` && !span.marks.length));
    assert.ok(sameBlocks(issueBody(bodyAdf(card.blocks)).blocks, card.blocks), 'card -> Jira -> blocks');
    assert.ok(sameBlocks(cardBody(bodyMarkdown(jira.blocks)).blocks, jira.blocks), 'issue -> Markdown -> blocks');
  }
  assert.equal(bodyMarkdown(cardBody(shapes[0][0]).blocks), `Alice Smith\n[${a}](mailto:${a})`);
  assert.deepEqual(bodyAdf(cardBody(shapes[0][0]).blocks).content[0].content!.at(-1), mailLink(a, a));
});
test('Mail links: other link text round-trips as a link; refused targets stay as before', () => {
  const linked = cardBody('[write to us](mailto:info@example.org)');
  assert.deepEqual(linked.blocks, [{type: 'paragraph', content: [mailSpan('info@example.org', 'write to us')]}]);
  assert.equal(bodyMarkdown(linked.blocks), '[write to us](mailto:info@example.org)');
  assert.ok(sameBlocks(issueBody(bodyAdf(linked.blocks)).blocks, linked.blocks));
  assert.ok(sameBlocks(issueBody(doc({type: 'paragraph', content: [mailLink('write to us', 'info@example.org')]})).blocks, linked.blocks));
  const self = cardBody('[mailto:a@example.org](mailto:a@example.org)');
  assert.equal(bodyMarkdown(self.blocks), '[mailto:a@example.org](mailto:a@example.org)', 'A mail link named by its address is not made plain');
  for (const href of ['mailto:a@example.org?subject=Hi', 'mailto:a@example.org?cc=b@example.org', 'mailto:a@example.org,b@example.org', 'mailto:a@example.org;b@example.org', 'mailto:',
    'mailto:a%40b@example.org', 'mailto:a\u0001b@example.org', 'MAILTO:a@example.org', 'javascript:alert(1)', `mailto:${'a'.repeat(250)}@example.org`, `mailto:a@${'b'.repeat(250)}.org`]) {
    const card = cardBody(`[x](${href})`);
    assert.deepEqual(card.blocks, [{type: 'paragraph', content: [{text: 'x', marks: []}]}], href);
    assert.equal(card.loss[0]?.reason, 'Unsafe link rendered as text', href);
    assert.match(issueBody(doc({type: 'paragraph', content: [t('x', [{type: 'link', attrs: {href}}])]})).loss[0]?.reason ?? '', /Unsupported or unsafe mark omitted/, href);
  }
  assert.deepEqual(cardBody('[x](mailto:a b@example.org)').blocks, [{type: 'paragraph', content: [{text: '[x](mailto:a b@example.org)', marks: []}]}]);
  assert.deepEqual(cardBody(`[x](mailto:a@example.org?subject=Hi "${zwnj}")`).blocks, [{type: 'paragraph', content: [{text: `[x](mailto:a@example.org?subject=Hi "${zwnj}")`, marks: []}]}]);
  assert.ok(JSON.stringify(cardBody('[x](mailto:a@example.org "Mail us")').blocks).includes('Mail us'));
  assert.ok(issueBody(doc({type: 'paragraph', content: [mailLink('x', 'a@example.org', 'Mail us')]})).loss.length > 0);
  assert.equal(bodyMarkdown(cardBody('[https://example.com/](https://example.com/) and https://example.com/a').blocks), 'https://example.com/ and https://example.com/a');
  assert.equal(bodyMarkdown(issueBody(doc({type: 'paragraph', content: [{type: 'inlineCard', attrs: {url: 'https://example.com/x'}}]})).blocks), 'https://example.com/x');
  assert.ok(issueBody(doc({type: 'paragraph', content: [{type: 'inlineCard', attrs: {url: 'mailto:a@example.org'}}]})).loss.length > 0, 'A smart link to a mail address is not a link');
});

test('Mail links: stored old-form baselines settle with at most one corrective write', async ctx => {
  const address = 'a@example.org', literal = `Mail [${address}](mailto:${address} "${zwnj}")`;
  const tLink: Link = {provider: 'trello', id: cardId, url: 'https://trello.com/c/short1'}, jLink: Link = {provider: 'jira', id: issueId, url: 'https://example.atlassian.net/browse/DEMO-1'};
  const linkedIssue = doc({type: 'paragraph', content: [t('Mail '), mailLink(address, address)]});
  const old = (text: string) => [{type: 'paragraph' as const, content: [{text, marks: [] as never[]}]}];
  const cases = [
    {name: 'equal', card: `Mail [${address}](mailto:${address})`, issue: linkedIssue, base: old(`Mail ${address}`), writes: 0},
    {name: 'literal', card: literal, issue: doc(para(literal)), base: old(literal), writes: 1},
    {name: 'held', card: literal, issue: linkedIssue, base: old(literal), writes: 0, held: 'Held: writing would replace Jira content the converter cannot carry (link: Unsupported or unsafe mark omitted)'}
  ];
  for (const item of cases) await ctx.test(item.name, async sub => {
    const state = {
      card: {id: cardId, idBoard: '', idList: '', name: 'DEMO-1 ⁃ Title', desc: appendMarkdown(item.card, jLink), closed: false, shortLink: 'short1', url: tLink.url, dateLastActivity: '2026-11-13T12:00:00Z'},
      issue: {id: issueId, key: 'DEMO-1', fields: {project: {id: ''}, security: null, summary: 'Title', description: appendAdf(item.issue, tLink), created: '2026-11-13T11:00:00Z', updated: '2026-11-13T12:00:00Z', status: {id: '10100', name: 'Backlog'}}}
    };
    const f = fixture(sub, async (input, init) => {
      const u = new URL(String(input)), method = init?.method ?? 'GET';
      if (method === 'GET' && u.pathname.endsWith('/search/jql')) return json({issues: [state.issue], isLast: true});
      if (method === 'GET' && /\/boards\/[^/]+\/cards$/.test(u.pathname)) return json([state.card]);
      if (method === 'GET' && /\/cards\/[^/]+$/.test(u.pathname)) return json(state.card);
      if (method === 'GET' && /\/issue\/[^/]+$/.test(u.pathname)) return json(state.issue);
      if (method === 'PUT' && /\/issue\/[^/]+$/.test(u.pathname)) { state.issue.fields.description = JSON.parse(String(init!.body)).fields.description; return new Response(null, {status: 204}); }
      throw new Error(`Unexpected stub route ${method} ${u.pathname}`);
    });
    state.card.idBoard = f.config.trello.boardId; state.card.idList = f.config.status.lists[0].listId; state.issue.fields.project.id = f.config.jira.projectId;
    f.store.enable(f.config.flow, '2026-11-13T10:00:00Z');
    const pair = f.store.completeIntent(f.store.prepareIntent(f.config.flow, 'trello', cardId, 'jira', {title: 'Title', origin: tLink}), cardId, issueId, 'DEMO-1', tLink.url, 'Title');
    f.store.setBaseline(pair.id, 'description', item.base);
    if (item.held) f.store.hold('jira', issueId, 'description', item.held);
    const runtime: any = {gate: f.gate, jira: new JiraClient(f.config, f.jira, f.gate), trello: new TrelloClient(f.config, f.trello, f.gate), missing: {}};
    const cycle = () => { const engine = new Engine(f.config, f.store, runtime, {sync: false}); engine.register(descriptionHandler); return engine.cycle(); };
    for (let n = 1; n <= 3; n++) await cycle();
    assert.equal(f.writes().length, item.writes);
    if (item.writes) assert.deepEqual(state.issue.fields.description.content[0].content?.at(-1), mailLink(address, address), 'Jira now carries the link');
    assert.equal(f.store.holdReason('jira', issueId, 'description'), undefined);
    assert.equal(f.store.holdReason('trello', cardId, 'description'), undefined);
    assert.equal(f.store.pauseReason(f.config.flow), undefined);
    const blocks = cardBody(state.card.desc).blocks;
    assert.ok(sameBlocks(blocks, issueBody(state.issue.fields.description).blocks));
    assert.deepEqual(f.store.baseline(pair.id, 'description')?.value, blocks, 'The baseline is the new form');
    assert.equal(f.store.baseline(pair.id, 'description')?.heldReason, null);
  });
});
