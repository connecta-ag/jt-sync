// Any Jira Cloud site, a configurable footer ownership marker with older markers still owned, and the issue type
// wording of the card footer. Every site, id and marker here is made up.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadAdoptConfig, loadConfig, validateConfig, validJiraSite } from '../config.ts';
import { CredentialsError, readCredentials } from '../credentials.ts';
import { appendAdf, appendMarkdown, canonicalUrl, FooterError, footerOptions, markdownBody, markerCount, parseAdf, parseMarkdown, type FooterOptions, type Link } from '../footer.ts';
import { cardFooters, ownsCard, rawCardBody } from '../adopt-footer.ts';
import { multipleFooters } from '../copies.ts';
import { Http } from '../http.ts';
import { Store } from '../store.ts';
import { demoConfig, demoEntry, json } from './fixture.ts';

const site = 'https://your-org.atlassian.net';
const issue: Link = {provider: 'jira', id: '123', url: `${site}/browse/ACME-1`};
const card: Link = {provider: 'trello', id: 'aaaaaaaaaaaaaaaaaaaaaaaa', url: 'https://trello.com/c/abcdefgh'};
const opts: FooterOptions = {jiraSite: site};

test('Jira site: only an https origin without credentials, path, query or fragment', () => {
  for (const good of ['https://your-org.atlassian.net', 'https://your-org.atlassian.net/', 'https://jira.example.com', 'https://jira.example.com:8443']) assert.equal(validJiraSite(good), true, good);
  for (const bad of [undefined, '', 'your-org.atlassian.net', 'http://your-org.atlassian.net', 'ftp://your-org.atlassian.net', 'https://', 'https:///x',
    'https://your-org.atlassian.net/jira', 'https://your-org.atlassian.net?x=1', 'https://your-org.atlassian.net?', 'https://your-org.atlassian.net#top',
    'https://user:secret@your-org.atlassian.net', 'https://user@your-org.atlassian.net', ' https://your-org.atlassian.net', 'https://your-org.atlassian.net\n']) {
    assert.equal(validJiraSite(bad), false, JSON.stringify(bad));
  }
});

test('Jira site: loadConfig and loadAdoptConfig normalize it; validateConfig refuses any other form', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-site-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const config = demoConfig(false, [demoEntry]);
  const file = join(dir, 'config.json');
  const siteEntry = {...demoEntry, jiraSite: site};
  writeFileSync(file, JSON.stringify({...config, jira: {...config.jira, site: 'https://Your-Org.atlassian.net/'}}));
  assert.equal(loadConfig(file, false, [siteEntry]).jira.site, site);
  assert.equal(loadAdoptConfig(file).jira.site, site);
  validateConfig({...config, jira: {...config.jira, site}}, [siteEntry]);
  for (const bad of [`${site}/`, 'https://Your-Org.atlassian.net', `${site}/wiki`, 'http://your-org.atlassian.net']) {
    assert.throws(() => validateConfig({...config, jira: {...config.jira, site: bad}}, [siteEntry]), /Invalid configuration/, bad);
    writeFileSync(file, JSON.stringify({...config, jira: {...config.jira, site: bad}}));
    if (bad.includes('/wiki') || bad.startsWith('http:')) assert.throws(() => loadConfig(file, false, [siteEntry]), /Invalid configuration/, bad);
  }
  assert.equal(footerOptions(config).jiraSite, 'https://example.atlassian.net');
});

test('Jira site: the transport sends to the configured origin only and refuses a missing or unsafe site', async () => {
  const urls: string[] = [];
  let time = 0;
  const clock = {now: () => time, sleep: async (ms: number) => { time += ms; }};
  const http = new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: `${site}/`, ...clock, fetch: async input => { urls.push(String(input)); return json({ok: true}); }});
  await http.read('/rest/api/3/myself');
  assert.deepEqual(urls, [`${site}/rest/api/3/myself`]);
  for (const route of ['//evil.example/rest/api/3/myself', 'https://evil.example/rest/api/3/myself', '/rest/api/3/../../wiki', '/1/members/me', 'rest/api/3/x']) {
    await assert.rejects(http.read(route), /request failed/, route);
  }
  assert.equal(urls.length, 1, 'No refused route reached the network');
  for (const bad of [undefined, 'http://your-org.atlassian.net', `${site}/jira`, 'https://user:pw@your-org.atlassian.net', 'not a url']) {
    assert.throws(() => new Http('jira', {email: 'unit', token: 'unit'}, {jiraSite: bad}), /valid Jira site/, String(bad));
  }
  // Trello ignores the Jira site.
  const trello = new Http('trello', {key: 'k', token: 't'}, {jiraSite: site, ...clock, fetch: async input => { urls.push(new URL(String(input)).origin); return json({}); }});
  await trello.read('/1/members/me');
  assert.equal(urls.at(-1), 'https://api.trello.com');
});

test('Jira site: footers link and recognize only the configured site', () => {
  assert.equal(canonicalUrl(`${site}/browse/ACME-1`, opts), `${site}/browse/ACME-1`);
  for (const other of ['https://example.atlassian.net/browse/ACME-1', 'https://evil.example/browse/ACME-1', `${site.replace('https', 'http')}/browse/ACME-1`]) {
    assert.throws(() => canonicalUrl(other, opts), FooterError, other);
  }
  const desc = appendMarkdown('Body', issue, undefined, opts);
  assert.deepEqual(parseMarkdown(desc, opts), [{provider: 'jira', id: '123', url: issue.url, owned: true}]);
  // The same footer naming another site is not a Jira link of this flow: no owned footer, and writing one to it is refused.
  const foreign = desc.replace(site, 'https://evil.example');
  assert.deepEqual(parseMarkdown(foreign, opts), []);
  assert.throws(() => markdownBody(foreign, opts), /damaged/, 'An owned marker on a foreign link is never silently dropped');
  assert.throws(() => appendMarkdown('Body', {...issue, url: 'https://evil.example/browse/ACME-1'}, undefined, opts), FooterError);
  // Generic parsing (no site) still reads any https Jira link, never Trello's own host.
  assert.equal(parseMarkdown(foreign)[0]?.url, 'https://evil.example/browse/ACME-1');
  assert.throws(() => canonicalUrl('https://trello.com/browse/ACME-1'), FooterError);
  // The adoption reader follows the same rule.
  assert.equal(cardFooters(desc, opts).length, 1);
  assert.equal(cardFooters(foreign, opts).length, 0);
});

test('Footer marker: the configured marker is written; accepted older markers stay owned and are rewritten in place', () => {
  const current: FooterOptions = {...opts, marker: 'acme-sync-v2', acceptedMarkers: ['old-jt-sync-v1']};
  const desc = appendMarkdown('Body', issue, undefined, current);
  assert.match(desc, /#acme-sync-v2:jira:123\)/);
  assert.doesNotMatch(desc, /#jt-sync-v1:/);
  // A footer written under the older marker is owned: replaced, never duplicated.
  const old = appendMarkdown('Body', issue, undefined, {...opts, marker: 'old-jt-sync-v1'});
  assert.match(old, /#old-jt-sync-v1:jira:123\)/);
  assert.deepEqual(parseMarkdown(old, current), [{provider: 'jira', id: '123', url: issue.url, owned: true}]);
  assert.equal(markdownBody(old, current).trimEnd(), 'Body');
  assert.equal(appendMarkdown(old, issue, undefined, current), desc, 'The old footer becomes the new one');
  const raw = rawCardBody(old, current);
  assert.equal('footer' in raw && raw.footer === 'engine' && ownsCard(old, issue, current), true);
  // Without the accepted marker it is somebody else's text: not owned, the engine would add its own footer below.
  assert.equal(parseMarkdown(old, {...opts, marker: 'acme-sync-v2'})[0]?.owned, false);
  assert.equal(parseMarkdown(appendMarkdown(old, issue, undefined, {...opts, marker: 'acme-sync-v2'}), {...opts, marker: 'acme-sync-v2'}).length, 2);
  // The default marker is jt-sync-v1, and the longer marker that ends in it is a different one.
  assert.match(appendMarkdown('', issue, undefined, opts), /#jt-sync-v1:jira:123\)/);
  assert.equal(markerCount('see old-jt-sync-v1:jira:1', {}), 0);
  assert.equal(markerCount('see old-jt-sync-v1:jira:1 and jt-sync-v1:jira:2', {acceptedMarkers: ['old-jt-sync-v1']}), 2);
  // ADF the same.
  const adfOld = appendAdf(null, card, undefined, {...opts, marker: 'old-jt-sync-v1'});
  assert.equal(parseAdf(adfOld, current)[0]?.owned, true);
  const adfNew = appendAdf(adfOld, card, undefined, current);
  assert.equal(adfNew.content.length, 2, 'Rule and footer, replaced in place');
  assert.match(JSON.stringify(adfNew), /#acme-sync-v2:trello:a{24}"/);
  // A copy holding both markers is ambiguous.
  assert.equal(multipleFooters('trello', {desc: old + '\n\n' + 'jt-sync-v1:jira:9'}, {...current, acceptedMarkers: ['old-jt-sync-v1', 'jt-sync-v1']}), true);
  assert.equal(multipleFooters('trello', {desc: old}, current), false);
});

test('Footer marker: the configuration accepts only safe marker names', () => {
  const config = demoConfig(false, [demoEntry]);
  validateConfig({...config, footer: {marker: 'old-jt-sync-v1', acceptedMarkers: ['jt-sync-v1']}}, [demoEntry]);
  validateConfig({...config, footer: {}}, [demoEntry]);
  for (const footer of [{marker: 'ab'}, {marker: 'jira'}, {marker: 'trello'}, {marker: 'Upper-v1'}, {marker: '-lead'}, {marker: 'a'.repeat(33)}, {marker: 'with:colon'}, {marker: 'x#y'}, {marker: 7},
    {acceptedMarkers: 'jt-sync-v1'}, {acceptedMarkers: ['jira']}, {acceptedMarkers: ['ok-marker', 'ok-marker']}, {acceptedMarkers: ['bad marker']}, {acceptedMarkers: Array.from({length: 9}, (_, n) => `marker-${n}`)}, {other: 1}, null, []]) {
    assert.throws(() => validateConfig({...config, footer} as never, [demoEntry]), /Invalid configuration/, JSON.stringify(footer));
  }
  assert.deepEqual(footerOptions({...config, footer: {marker: 'acme-sync-v2', acceptedMarkers: ['jt-sync-v1']}}),
    {jiraSite: 'https://example.atlassian.net', marker: 'acme-sync-v2', acceptedMarkers: ['jt-sync-v1'], issueTypeName: 'Task'});
});

test('Security & boundary checks: registry binds jiraSite, standalone validates ids, foreign footers held, unescaped [ rejected', () => {
  const config = demoConfig(false, [demoEntry]);
  assert.throws(() => validateConfig({...config, jira: {...config.jira, site: 'https://other.example'}}, [demoEntry]), /not an approved flow/);
  // Standalone mode still refuses null/invalid board and project ids even when allowlist matches.
  assert.throws(() => validateConfig({...config, trello: {...config.trello, boardId: null as never}, allowlist: {boardIds: [null as never], projectIds: [config.jira.projectId]}}, undefined), /Invalid configuration/);
  assert.throws(() => validateConfig({...config, jira: {...config.jira, projectId: null as never}, allowlist: {boardIds: [config.trello.boardId], projectIds: [null as never]}}, undefined), /Invalid configuration/);
  // Foreign-site footer is contradictory evidence in rawCardBody (never silently treated as absent).
  const foreignCard = 'Body\n\n┆Card is synchronized with this [Jira Task](https://other.example/browse/ACME-1)';
  const raw = rawCardBody(foreignCard, opts);
  assert.ok('reason' in raw && /another Jira site/.test(raw.reason));
  // Unescaped opening bracket inside issue-type label cannot swallow a partial Markdown link.
  const partial = `┆Card is synchronized with this [Jira [foo](https://evil.example) Task](${site}/browse/ACME-1)`;
  assert.deepEqual(parseMarkdown(partial, opts), []);
});

test('Issue type: the card footer names the configured issue type and any [Jira ...] wording is read', () => {
  for (const name of ['Story', 'Bug', 'Sub-task', 'Task [Ops]']) {
    const fo = {...opts, issueTypeName: name};
    const desc = appendMarkdown('Body', issue, undefined, fo);
    assert.ok(desc.includes(`[Jira ${name.replace(/([[\]])/g, '\\$1')}](`), name);
    assert.deepEqual(parseMarkdown(desc, opts), [{provider: 'jira', id: '123', url: issue.url, owned: true}], name);
    assert.equal(markdownBody(desc, opts).trimEnd(), 'Body', name);
    // Another issue type in the configuration rewrites the wording in place.
    assert.equal(appendMarkdown(desc, issue, undefined, {...opts, issueTypeName: 'Task'}), appendMarkdown('Body', issue, undefined, opts));
  }
  assert.equal(footerOptions({...demoConfig(false, [demoEntry]), jira: {...demoConfig(false, [demoEntry]).jira, issueType: {id: '10001', name: 'Story'}}}).issueTypeName, 'Story');
  // A legacy footer with another issue type (no ownership marker) is found by the adoption reader and is not owned.
  const legacy = `Body\n\n┆Card is synchronized with this [Jira Bug](${site}/browse/ACME-7)`;
  assert.deepEqual(cardFooters(legacy, opts).map(f => [f.target, f.owned, f.last]), [['ACME-7', false, true]]);
  assert.deepEqual(rawCardBody(legacy, opts), {body: 'Body', footer: 'unito-last'});
  assert.deepEqual(parseMarkdown(legacy, opts), [{provider: 'jira', url: `${site}/browse/ACME-7`, owned: false}]);
});

test('Status view links each issue on the configured site, or not at all without one', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-status-site-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, {recursive: true, force: true}); });
  store.acquireLock();
  store.importPair('demo-flow', 'a'.repeat(24), '123', 'ACME-1', 'https://trello.com/c/abcdefgh', 'unit test');
  const urls = (value: unknown) => (value as {pairs: {jiraUrl: string | null}[]}).pairs.map(pair => pair.jiraUrl);
  assert.deepEqual(urls(store.status('demo-flow', `${site}/`)), [`${site}/browse/ACME-1`]);
  assert.deepEqual(urls(store.status('demo-flow')), [null]);
});

test('Credentials reader refuses symbolic links even when the target is mode 0600', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jt-sync-cred-link-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const real = join(dir, 'real.env'), link = join(dir, 'link.env');
  writeFileSync(real, 'JIRA_EMAIL=bot@example.com\nJIRA_API_TOKEN=secret\n', {mode: 0o600});
  chmodSync(real, 0o600);
  symlinkSync(real, link);
  assert.deepEqual(readCredentials(real, ['JIRA_EMAIL', 'JIRA_API_TOKEN'] as const), {JIRA_EMAIL: 'bot@example.com', JIRA_API_TOKEN: 'secret'});
  assert.throws(() => readCredentials(link, ['JIRA_EMAIL', 'JIRA_API_TOKEN'] as const), CredentialsError);
});
