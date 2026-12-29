// pnpm ui:smoke: the built web app in headless Chromium against the real UI server, its strict CSP and the seeded
// synthetic fixture (harness.ts). Suite A sweeps every route at desktop and mobile size in light and dark mode for
// console errors, page errors, CSP violations, HTTP errors, style attributes and horizontal overflow; suite B walks
// four operator journeys.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Locator, type Page } from 'playwright';
import { FAKE_CREDENTIALS, FAKE_CREDENTIALS_ALT } from '../test/fake-providers.ts';
import { startSmokeHost, type SmokeHost } from './harness.ts';

// Suite A (read-only) runs before Suite B (sequential mutations) against one shared SmokeHost for speed.
let host: SmokeHost, browser: Browser;
before(async () => { host = await startSmokeHost(); browser = await chromium.launch(); });
after(async () => { try { await browser?.close(); } finally { await host?.close(); } });

const SIZES = { desktop: { viewport: { width: 1440, height: 900 } }, mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } };

/** A context whose console errors, page errors, CSP violations and HTTP errors land in `problems`. */
async function open(options: BrowserContextOptions = {}): Promise<{ context: BrowserContext; page: Page; problems: string[] }> {
  const context = await browser.newContext({ ...SIZES.desktop, ...options });
  context.setDefaultTimeout(5_000);
  const problems: string[] = [];
  await context.exposeBinding('__smokeCsp', (_source, text: string) => { problems.push(`CSP violation: ${text}`); });
  // Registered before any page script runs, so violations during the first parse count too.
  await context.addInitScript(() => document.addEventListener('securitypolicyviolation', event =>
    (window as unknown as { __smokeCsp(text: string): void }).__smokeCsp(`${event.violatedDirective} ${event.blockedURI || 'inline'} ${event.sourceFile}:${event.lineNumber}`)));
  context.on('console', message => { if (message.type() === 'error') problems.push(`console.error: ${message.text()}`); });
  context.on('weberror', error => problems.push(`pageerror: ${error.error().message}`));
  context.on('response', response => { if (response.status() >= 400) problems.push(`HTTP ${response.status()} ${response.request().method()} ${response.url()}`); });
  return { context, page: await context.newPage(), problems };
}

// Route, its h1, and a locator that appears once the page's data has rendered.
const ROUTES: [string, RegExp, (page: Page) => Locator][] = [
  ['/', /^Sync flows$/, page => page.getByRole('heading', { level: 2, name: 'Demo Board' })],
  ['/flows/demo', /^Demo Board/, page => page.getByRole('tab', { name: /Issues & Holds/ })],
  ['/flows/demo/settings', /^Settings · Demo Board$/, page => page.getByRole('radiogroup', { name: 'Poll interval' })],
  ['/flows/new', /^Add flow$/, page => page.getByRole('listbox', { name: 'Trello board' })],
  ['/credentials', /^Credentials$/, page => page.getByRole('heading', { name: /^Flow accounts/ })],
  ['/alerts', /^Alerts$/, page => page.getByRole('heading', { name: 'Webhook alerts' })],
  ['/setup', /^Setup$/, page => page.getByRole('heading', { name: 'Setup is complete' })]
];

describe('Suite A: layout, console and strict-CSP sweep', { concurrency: true }, () => {
  for (const [size, sizeOptions] of Object.entries(SIZES)) for (const scheme of ['light', 'dark'] as const) {
    test(`${size} ${scheme}`, async () => {
      const { context, page, problems } = await open({ ...sizeOptions, colorScheme: scheme });
      try {
        for (const [route, heading, ready] of ROUTES) {
          const where = `${route} (${size}, ${scheme})`;
          const response = await page.goto(host.base + route);
          // Exact directive values: an added 'unsafe-inline' or host must fail too.
          const csp = Object.fromEntries((response?.headers()['content-security-policy'] ?? '').split(';').map(d => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(' ')]));
          assert.deepEqual([csp['style-src'], csp['script-src']], ["'self'", "'self'"], `strict CSP header on ${where}`);
          await page.getByRole('main').getByRole('heading', { level: 1, name: heading }).waitFor();
          await ready(page).waitFor();
          assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), scheme === 'dark', `theme ${where}`);
          const { scrollWidth, clientWidth, styled } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth, styled: document.querySelectorAll('[style]').length }));
          assert.ok(scrollWidth <= clientWidth, `horizontal overflow on ${where}: ${scrollWidth} > ${clientWidth}`);
          // React sets style={...} through the CSSOM, which CSP allows; DESIGN.md forbids it all the same.
          assert.equal(styled, 0, `style attributes on ${where}`);
          assert.deepEqual(problems, [], where);
        }
      } finally { await context.close(); }
    });
  }
});

describe('Suite B: operator journeys', () => {
  test('flow controls: pause with a reason survives a reload, then resume', async () => {
    const { context, page, problems } = await open();
    try {
      await page.goto(host.base + '/');
      await page.getByRole('link', { name: 'Demo Board', exact: true }).click();
      await page.getByRole('heading', { level: 1, name: /^Demo Board/ }).waitFor();
      await page.getByRole('button', { name: 'Pause writes' }).click();
      const pause = page.getByRole('dialog', { name: 'Pause writes of Demo Board' });
      await pause.getByRole('textbox', { name: 'Reason (optional)' }).fill('Smoke maintenance');
      await pause.getByRole('button', { name: 'Pause writes' }).click();
      const notice = page.getByText(/^Flow paused: Smoke maintenance/);
      await notice.waitFor();
      await page.reload();
      await notice.waitFor();
      await page.getByRole('button', { name: 'Resume writes' }).click();
      await page.getByRole('dialog', { name: 'Resume writes of Demo Board' }).getByRole('button', { name: 'Resume writes' }).click();
      await page.getByRole('button', { name: 'Pause writes' }).waitFor();
      await notice.waitFor({ state: 'detached' });
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });

  test('settings edit: a new poll interval is applied by update-config and persists', async () => {
    const { context, page, problems } = await open();
    try {
      await page.goto(host.base + '/flows/demo/settings');
      const oneMinute = page.getByRole('radiogroup', { name: 'Poll interval' }).getByRole('radio', { name: '1 min' });
      await oneMinute.click();
      await page.getByText('Unsaved changes').waitFor();
      await page.getByRole('button', { name: 'Review & Apply' }).click();
      const review = page.getByRole('dialog', { name: /^Review & apply/ });
      await review.getByRole('heading', { name: 'Changes' }).waitFor();
      await review.getByRole('button', { name: /^Apply/ }).click();
      await review.getByText('Configuration applied.').waitFor();
      await review.getByRole('button', { name: 'Close' }).click();
      await page.reload();
      await oneMinute.waitFor();
      assert.equal(await oneMinute.isChecked(), true);
      await page.getByText('No changes').waitFor();
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });

  // Found by pnpm explore: an update-config that finished after the settings page was left seeded the next visit's
  // draft from the cached configuration, showing the old values as "Unsaved changes" (Review paired them with the
  // refreshed version and offered to revert the just-applied change).
  test('settings revisit: a configuration installed while away is shown, not a stale draft', async () => {
    const { context, page, problems } = await open();
    try {
      await page.goto(host.base + '/flows/demo/settings');
      await page.getByText('No changes').waitFor();
      await page.getByRole('link', { name: 'Demo Board', exact: true }).click();
      await page.getByRole('heading', { level: 1, name: /^Demo Board/ }).waitFor();
      const installed = await (await fetch(`${host.base}/api/v1/flows/demo/config`)).json() as { version: string; config: { pollIntervalMs: number } };
      const accepted = await fetch(`${host.base}/api/v1/flows/demo/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: host.base },
        body: JSON.stringify({ version: installed.version, config: { ...installed.config, pollIntervalMs: 300_000 } }) });
      assert.equal(accepted.status, 202);
      const { jobId } = await accepted.json() as { jobId: string };
      let status = 'running';
      for (const deadline = Date.now() + 5_000; status === 'running' && Date.now() < deadline; await new Promise(done => setTimeout(done, 50)))
        status = (await (await fetch(`${host.base}/api/v1/jobs/${jobId}`)).json() as { status: string }).status;
      assert.equal(status, 'succeeded');
      await page.getByRole('link', { name: 'Settings' }).click();
      await page.getByText('No changes').waitFor();
      const fiveMinutes = page.getByRole('radiogroup', { name: 'Poll interval' }).getByRole('radio', { name: '5 min' });
      assert.equal(await fiveMinutes.isChecked(), true);
      assert.equal(await page.getByText('Unsaved changes').count(), 0);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });

  test('onboarding wizard: unsynced board and project, dry run, continue draft, activate, listed on the overview', async () => {
    const { context, page, problems } = await open();
    try {
      await page.goto(host.base + '/flows/new');
      await page.getByRole('listbox', { name: 'Trello board' }).getByRole('button', { name: /^ACME Relaunch/ }).click();
      await page.getByRole('listbox', { name: 'Jira project' }).getByRole('button', { name: /^ACME ACME Relaunch/ }).click();
      assert.equal(await page.getByRole('textbox', { name: 'Flow name' }).inputValue(), 'acme');
      await page.getByRole('button', { name: 'Propose Mappings' }).click();
      await page.getByRole('button', { name: 'Run Adoption Dry Run' }).click();
      await page.getByText('Pairs to adopt').waitFor();
      await page.getByText('2 cards, 2 issues, 1 attachment line').waitFor();
      // Leave the wizard via SPA navigation and reopen the draft (/flows/new?draft=acme), then go live without a 409.
      await page.getByRole('link', { name: 'All flows', exact: true }).click();
      await page.getByRole('link', { name: 'ACME Relaunch', exact: true }).click();
      await page.getByRole('link', { name: 'Continue setup' }).click();
      await page.getByRole('heading', { level: 1, name: /^Continue setup$/ }).waitFor();
      assert.equal(await page.getByRole('textbox', { name: 'Flow name' }).inputValue(), 'acme');
      await page.getByRole('button', { name: 'Propose Mappings' }).click();
      await page.getByText(/These are the mappings saved with draft/).waitFor();
      await page.getByRole('button', { name: 'Run Adoption Dry Run' }).click();
      await page.getByText('Pairs to adopt').waitFor();
      await page.getByRole('button', { name: 'Continue to Go Live' }).click();
      await page.getByRole('heading', { name: 'What happens when you go live' }).waitFor();
      await page.getByText(/Adopt 2 pairs, keep 1 archived pair suspended, and write 4 link footers/).waitFor();
      await page.getByRole('checkbox', { name: /switched off any previous sync tool/ }).check();
      await page.getByRole('button', { name: 'Adopt & Start Sync' }).click();
      await page.getByRole('heading', { name: 'ACME Relaunch is live' }).waitFor();
      await page.getByRole('button', { name: 'Open flow' }).click();
      await page.getByRole('heading', { level: 1, name: /^ACME Relaunch/ }).waitFor();
      await page.getByRole('link', { name: 'All flows', exact: true }).click();
      await page.getByRole('heading', { level: 2, name: 'ACME Relaunch' }).waitFor();
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });

  test('credentials and alerts: identities without secrets, a loopback webhook saved masked and delivered', async () => {
    const { context, page, problems } = await open();
    const bodies: Promise<{ path: string; body: string }>[] = [];
    page.on('response', response => {
      const path = new URL(response.url()).pathname;
      if (!path.startsWith('/api/')) return;
      bodies.push(response.text().catch(() => '').then(body => ({ path, body })));
    });
    const secrets = [FAKE_CREDENTIALS, FAKE_CREDENTIALS_ALT].flatMap(c => [c.jira.token, c.trello.key, c.trello.token]);
    const hookUrl = `${host.hookUrl}/smoke-secret-path`;
    try {
      await page.goto(host.base + '/credentials');
      await page.getByRole('heading', { name: /^Flow accounts/ }).waitFor();
      await page.getByText('Ada Example').first().waitFor();
      assert.ok(await page.getByText(/^[0-9a-f]{12}$/).count() >= 4, 'fingerprints render');
      const credentialsDom = await page.content();

      await page.getByRole('link', { name: 'Alerts' }).click();
      await page.getByRole('switch', { name: /^Send alerts/ }).click();
      await page.getByRole('textbox', { name: 'Webhook URL' }).fill(hookUrl);
      await page.getByRole('button', { name: 'Save settings' }).click();
      await page.getByText('Settings saved.').waitFor();
      await page.reload();
      const field = page.getByRole('textbox', { name: 'Webhook URL' });
      await field.waitFor();
      assert.equal(await field.inputValue(), '');
      assert.match(await field.getAttribute('placeholder') ?? '', /^Saved: http:\/\/127\.0\.0\.1:\d+\/•••• /);
      await page.getByRole('button', { name: 'Send test alert' }).click();
      await page.getByText('Test alert delivered (HTTP 204).').waitFor();
      assert.equal(host.hookBodies.length, 1);
      assert.equal(JSON.parse(host.hookBodies[0]!).event, 'test');

      const captured = await Promise.all(bodies);
      for (const path of ['/api/v1/credentials', '/api/v1/alerts/config']) {
        assert.ok(captured.some(item => item.path === path && item.body.length > 0), `missing ${path} response`);
      }
      const seen = [credentialsDom, await page.content(), ...captured.map(item => item.body)].join('\n');
      for (const secret of [...secrets, 'smoke-secret-path']) assert.ok(!seen.includes(secret), `leaked ${secret.slice(0, 12)}…`);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
});
