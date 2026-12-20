// Custom Bombadil actions for pnpm explore (spec.ts). They reach the risky state through the app's own links and
// buttons, ask the test-only fixture (apps/ui/test/explore-fixture.ts) to hold one Flow A response, and compare what the
// page shows with the fixture's facts, read from the seeded files rather than through the API under test.
// Evidence lives in sessionStorage, so a reload keeps it; the spec's extractor reads it in every state.
import { registerCustomAction } from '@antithesishq/bombadil/browser';

export const KEY = 'jt-sync-explore';
type Lists = { id: string; name: string; closed: boolean }[];
export interface FlowFacts {
  label: string;
  config: { flow: string; pollIntervalMs: number; intakePerCycle?: number; titleSeparator: string; dryRun?: boolean;
    jira: { projectKey: string; projectId: string }; trello: { boardShortLink: string; boardId: string; lists: Lists };
    status: { statusNames: Record<string, string>; lists: { listId: string; statusIds: string[] }[] }; users?: { displayName: string }[] };
}
export interface Race { kind: 'discovery' | 'action'; a: string; b: string; how: string; hold: string; phase: 'leave' | 'switched' | 'edited'; free: boolean }
export type GuidedHold = { hold: string; flowB: string };
export interface Evidence { passed: string[]; guidedHolds: Record<string, GuidedHold>; rechecks: number; failure: string; race: Race | null; facts: Record<string, FlowFacts> | null; log: string[] }

export const readEvidence = (w: Window): Evidence =>
  ({ passed: [], guidedHolds: {}, rechecks: 0, failure: '', race: null, facts: null, log: [], ...JSON.parse(w.sessionStorage.getItem(KEY) ?? '{}') });

// Flow A (held), Flow B (switched to and edited), and what is held. Discovery: the section whose read applies to the
// draft. Action: a host action of the jobs API (update-config through Review & Apply).
export const DISCOVERY = [['demo', 'ops', 'lists'], ['staging', 'mobile-app', 'people'], ['ops', 'staging', 'lists'], ['mobile-app', 'demo', 'people']] as const;
export const ACTIONS = [['ops', 'demo', 'stop'], ['staging', 'ops', 'start'], ['demo', 'mobile-app', 'update-config']] as const;
const DISCOVER_LABEL = { lists: 'Refresh from Jira & Trello', people: 'Discover / refresh users' };

class Mismatch extends Error {}

/** The flow a job panel's log names: its first line is "<action> <flow> requested by ..." (simulated helper). */
export const jobFlow = (log: string) => /^[a-z-]+ ([a-z0-9-]+|\*)(?: pair \d+)? requested by /.exec(log)?.[1] ?? null;

export const probe = registerCustomAction<[string, number]>('probe', async (document, window, kind, variant) => {
  const evidence = readEvidence(window);
  const save = () => window.sessionStorage.setItem(KEY, JSON.stringify(evidence));
  const note = (line: string) => { evidence.log = [...evidence.log.slice(-40), line]; };
  const sleep = (ms: number) => new Promise(done => window.setTimeout(done, ms));
  async function until<T>(what: string, get: () => T | null | undefined | false, ms = 5000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = get();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(25);
    }
  }
  const all = <E extends Element = HTMLElement>(selector: string) => Array.from(document.querySelectorAll<E>(selector));
  const text = (el: Element | null | undefined) => el?.textContent?.trim() ?? '';
  const button = (label: string, scope = 'main') => all<HTMLButtonElement>(`${scope} button`).find(b => text(b) === label);
  const click = async (what: string, get: () => HTMLElement | undefined | null) => {
    const el = await until(what, () => { const found = get(); return found && !(found as HTMLButtonElement).disabled && found; });
    el.click();
  };
  const fixture = async <T>(path: string, body?: object): Promise<T> => {
    const res = await window.fetch(`/__explore/${path}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    if (!res.ok) throw new Error(`fixture ${path}: HTTP ${res.status}`);
    return res.json() as Promise<T>;
  };
  let armed: string | null = null;
  const arm = async (kind: 'discovery' | 'action', flow: string) => (armed = (await fixture<{ id: string }>('hold', { kind, flow })).id);
  /** One hold at a time: a race starts only after every earlier held response has landed. */
  const quiet = async () => {
    for (const deadline = Date.now() + 12_000; Date.now() < deadline; await sleep(100))
      if ((await fixture<{ state: string }[]>('holds')).every(h => h.state === 'completed')) return;
    throw new Error('an earlier held response never completed');
  };
  const facts = async () => (evidence.facts = await fixture<Record<string, FlowFacts>>('facts'));
  const h1 = () => text(document.querySelector('main h1'));
  const holdState = async (id: string) => (await fixture<{ id: string; state: string; timedOut: boolean; status?: number }[]>('holds')).find(h => h.id === id);
  const waitHold = async (id: string, state: string, ms: number) => {
    for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(50)) if ((await holdState(id))?.state === state) return;
    throw new Error(`fixture hold ${id} never reached ${state}`);
  };

  // ---- Navigation through the app's own links -------------------------------------------------------------------
  const overview = async () => {
    await click('Flows tab', () => document.querySelector<HTMLElement>('nav[aria-label="Sections"] a[href="/"]'));
    await until('overview', () => h1() === 'Sync flows');
  };
  const openFlow = async (flow: string) => {
    if (window.location.pathname !== `/flows/${flow}`) {
      await overview();
      await click(`link to ${flow}`, () => document.querySelector<HTMLElement>(`main a[href="/flows/${flow}"]`));
    }
    const label = evidence.facts![flow]!.label;
    await until(`${flow} detail`, () => h1().startsWith(label));
  };
  const openSettings = async (flow: string, section = 'general') => {
    if (window.location.pathname !== `/flows/${flow}/settings`) {
      await openFlow(flow);
      await click('Settings link', () => document.querySelector<HTMLElement>(`main a[href="/flows/${flow}/settings"]`));
    }
    await until(`${flow} settings`, () => h1() === `Settings·${evidence.facts![flow]!.label}`);
    await click(`${section} tab`, () => document.getElementById(`settings-tab-${section}`));
    await until(`${section} panel`, () => document.getElementById(`settings-tab-${section}`)?.getAttribute('aria-selected') === 'true');
  };
  const field = (title: string) => {
    const label = all<HTMLLabelElement>('main label[for]').find(l => text(l) === title);
    return label ? document.getElementById(label.htmlFor) as HTMLInputElement | null : null;
  };
  const noDialog = () => !document.querySelector('dialog[open]');

  // ---- The oracle: flow page versus fixture facts ------------------------------------------------------------------
  const expect = (what: string, expected: unknown, actual: unknown) => {
    if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Mismatch(`${what}: expected ${JSON.stringify(expected)} but found ${JSON.stringify(actual)}`);
  };
  /** Heading and flow ID of the page at the current URL. */
  const checkIdentity = (flow: string) => {
    const f = evidence.facts![flow]!;
    if (window.location.pathname.endsWith('/settings')) {
      expect('settings heading', `Settings·${f.label}`, h1());
      expect('settings flow ID', flow, text(document.querySelector('main h1 + p .font-mono')));
      if (document.getElementById('settings-tab-general')?.getAttribute('aria-selected') !== 'true') return;
      const identity = Object.fromEntries(all('main dl > div').map(d => [text(d.querySelector('dt')), text(d.querySelector('dd'))]));
      expect('identity card', { flow, jira: `${f.config.jira.projectKey} (${f.config.jira.projectId})`, trello: `${f.config.trello.boardShortLink} (${f.config.trello.boardId})` },
        { flow: identity['Flow'], jira: identity['Jira project'], trello: identity['Trello board'] });
    } else {
      expect('flow heading', f.label, h1().slice(0, f.label.length));
      const runtime = Object.fromEntries(all('main dl dt').map(dt => [text(dt), text(dt.nextElementSibling)]));
      expect('flow ID', flow, runtime['Flow id']);
    }
  };
  const general = () => ({ pollIntervalMs: Number(field('Poll interval')?.value), intakePerCycle: Number(field('Intake per cycle')?.value),
    titleSeparator: field('Title separator')?.value, dryRun: document.querySelector('main [role="switch"]')?.getAttribute('aria-checked') === 'true' });
  /** Every section of the settings draft against the flow's installed config.json, plus the one recorded edit. */
  const checkDraft = async (flow: string, edit?: string) => {
    const c = evidence.facts![flow]!.config;
    await openSettings(flow, 'general');
    expect(`${flow} general settings`, { pollIntervalMs: c.pollIntervalMs, intakePerCycle: c.intakePerCycle, titleSeparator: edit ?? c.titleSeparator, dryRun: !!c.dryRun }, general());
    await openSettings(flow, 'lists');
    const open = c.trello.lists.filter(l => !l.closed);
    expect(`${flow} lists and statuses`, open.map(l => [l.name, (c.status.lists.find(r => r.listId === l.id)?.statusIds ?? []).map(id => c.status.statusNames[id]).sort()]),
      all('main tbody tr').map(row => [text(row.querySelector('td')).replace(/intake$/, ''),
        Array.from(row.querySelectorAll('label input:checked')).map(i => text(i.closest('label'))).sort()]));
    expect(`${flow} live discovery hint`, false, text(document.querySelector('main')).includes('Read live from Jira and Trello'));
    await openSettings(flow, 'people');
    expect(`${flow} people`, (c.users ?? []).map(u => u.displayName), all<HTMLInputElement>('main input[aria-label="Display name"]').map(i => i.value));
    await openSettings(flow, 'general');
    expect(`${flow} title separator after switching sections`, edit ?? c.titleSeparator, field('Title separator')?.value);
  };
  /** The flow's controls settle within 6 s of the job's end: nothing spinning, Start and Stop enabled again. */
  const checkNotStuck = async (flow: string) => {
    const stuck = () => {
      if (document.querySelector('main .animate-spin')) return 'a spinner still running';
      const disabled = window.location.pathname === `/flows/${flow}` && ['Start flow', 'Stop flow'].find(label => button(label)?.disabled);
      return disabled ? `${disabled} still disabled` : '';
    };
    await until(`${flow} controls idle`, () => !stuck(), 6000).catch(() => { throw new Mismatch(`${flow}: expected idle controls 6 s after the job ended but found ${stuck()}`); });
  };

  /** Arms a hold on Flow A and triggers the held read or action there; then switches to Flow B (update-config: after Back). */
  const start = async (race: 'discovery' | 'action', free: boolean) => {
    await quiet();
    await facts();
    if (race === 'discovery') {
      const [a, b, section] = DISCOVERY[variant % DISCOVERY.length]!;
      await openSettings(a, section);
      const hold = await arm('discovery', a);
      await click('discover button', () => button(DISCOVER_LABEL[section]));
      await until('button reading', () => button('Reading…'));
      evidence.race = { kind: race, a, b, how: section, hold, phase: 'switched', free };
    } else {
      const [a, b, how] = ACTIONS[variant % ACTIONS.length]!;
      let hold: string;
      if (how === 'update-config') {
        await openSettings(a, 'general');
        const choice = [30_000, 60_000, 120_000, 300_000].find(ms => ms !== evidence.facts![a]!.config.pollIntervalMs)!;
        await click('poll preset', () => all('main [role="radiogroup"][aria-label="Poll interval"] [role="radio"]')[[30_000, 60_000, 120_000, 300_000].indexOf(choice)]);
        await click('Review & Apply', () => button('Review & Apply', 'body'));
        await until('review changes', () => all('dialog[open] h3').some(h => text(h) === 'Changes'));
        hold = await arm('action', a);
        await click('Apply', () => all<HTMLButtonElement>('dialog[open] button').find(btn => text(btn).startsWith('Apply')));
        await until('update-config running', () => all('dialog[open] h2').some(h => text(h) === 'Apply configuration'));
        await waitHold(hold, 'held', 3000);
        // The dialog is modal while the job runs; the browser's Back button (the next, native action) still leaves the page.
        evidence.race = { kind: race, a, b, how, hold, phase: 'leave', free };
        note(`action ${how}: held ${a}, leaving with Back`);
        return;
      } else {
        const label = how === 'stop' ? 'Stop flow' : 'Start flow';
        await openFlow(a);
        await click(label, () => button(label));
        hold = await arm('action', a);
        await click(`confirm ${label}`, () => all<HTMLButtonElement>('dialog[open] button').find(btn => text(btn) === label));
        await until(`${how} job running`, () => all('main h2').some(h => text(h) === label) && noDialog());
      }
      evidence.race = { kind: race, a, b, how, hold, phase: 'switched', free };
    }
    await waitHold(evidence.race!.hold, 'held', 3000);
    await switchToB();
  };

  /** Opens Flow B's settings through the app's links and focuses the field the next native typing edits. */
  const switchToB = async () => {
    const { b } = evidence.race!;
    await openSettings(b, 'general');
    const input = await until('title separator', () => field('Title separator'));
    input.dataset.exploreEdit = '1';
    input.dataset.exploreExpected = input.value;
    // Only trusted input (Bombadil's typing) changes the expected value; a re-render that writes the field does not.
    input.addEventListener('input', event => {
      if (!event.isTrusted) return;
      input.dataset.exploreExpected = input.value;
      const current = readEvidence(window);
      if (current.race) { current.race.phase = 'edited'; window.sessionStorage.setItem(KEY, JSON.stringify(current)); }
    });
    // The person's own Discard (or the reload offered on a stale draft) drops the edit on purpose: stop tracking it.
    const dropped = (event: MouseEvent) => {
      const control = event.isTrusted && (event.target as Element | null)?.closest('button');
      if (!control || !/^(Discard|Reload the installed configuration)/.test(text(control))) return;
      delete input.dataset.exploreEdit;
      document.removeEventListener('click', dropped, true);
    };
    document.addEventListener('click', dropped, true);
    input.focus();
    input.select();
    evidence.race!.phase = 'switched';
    note(`${evidence.race!.kind} ${evidence.race!.how}: held ${evidence.race!.a}, editing ${b}`);
  };

  /** Releases the held Flow A response, lets it land, then checks Flow B and Flow A against the facts. */
  const finish = async () => {
    const race = evidence.race!;
    const typed = document.querySelector<HTMLInputElement>('[data-explore-edit]')?.dataset.exploreExpected;
    await fixture('release', { hold: race.hold });
    await waitHold(race.hold, 'completed', 8000);
    const released = (await holdState(race.hold))!;
    // One job poll (1.5 s) plus a margin: a stale update would land in this window.
    await sleep(1800);
    await facts();
    const onB = window.location.pathname === `/flows/${race.b}/settings`;
    let checked = false;
    if (!race.free || onB) {
      if (!onB) throw new Mismatch(`expected to stay on /flows/${race.b}/settings but found ${window.location.pathname}`);
      checkIdentity(race.b);
      // The live field, not the node marked before the release: a remount would leave that node detached and unchanged.
      const current = field('Title separator');
      if (typed !== undefined && current?.value !== typed) throw new Mismatch(`${race.b} edited title separator: expected ${JSON.stringify(typed)} but found ${JSON.stringify(current?.value)}`);
      const panels = all('main pre[aria-live]').map(pre => text(pre));
      const foreign = panels.find(log => jobFlow(log) !== null && jobFlow(log) !== race.b);
      if (foreign) throw new Mismatch(`${race.b}: expected only its own jobs but found ${JSON.stringify(foreign.split('\n')[0])}`);
      const busy = () => text(document.body).includes('A job of this flow is running');
      await until(`${race.b} not busy`, () => !busy(), 6000).catch(() => { throw new Mismatch(`${race.b}: expected the busy badge gone 6 s after the release but found it`); });
      if (!race.free) await checkDraft(race.b, typed);
      checked = true;
    }
    if (race.kind === 'action') {
      if (race.how === 'update-config') {
        await openSettings(race.a, 'general');
        await until(`${race.a} reads the installed configuration`, () => text(document.body).includes('No changes'))
          .catch(() => { throw new Mismatch(`${race.a}: expected "No changes" after the applied configuration landed but found "Unsaved changes"`); });
        if (!race.free) await checkDraft(race.a);
        if (!noDialog()) throw new Mismatch(`${race.a}: expected no open dialog but found one`);
      } else await openFlow(race.a);
      await checkNotStuck(race.a);
      checked = true;
    }
    for (const el of all('[data-explore-edit]')) delete el.dataset.exploreEdit;
    note(`${race.kind} ${race.how}: released ${race.a}${released.timedOut ? ' (after timeout)' : ''}, ${race.b} checked`);
    const completedOk = !released.timedOut && typeof released.status === 'number' && released.status < 400;
    if (!race.free && completedOk && race.phase === 'edited') {
      evidence.passed = [...new Set([...evidence.passed, `${race.kind}-race`])];
      evidence.guidedHolds = { ...evidence.guidedHolds, [race.kind]: { hold: race.hold, flowB: race.b } };
    } else if (race.free && checked) evidence.rechecks++;
    evidence.race = null;
  };

  /** Free exploration: the flow page in view (or one picked by the variant) still matches its facts. */
  const recheck = async () => {
    await facts();
    const flows = Object.keys(evidence.facts!);
    let flow = /^\/flows\/([a-z0-9-]{1,32})(\/settings)?$/.exec(window.location.pathname)?.[1];
    if (!flow || !evidence.facts![flow]) {
      flow = flows[variant % flows.length]!;
      await (variant % 2 ? openSettings(flow) : openFlow(flow));
    }
    await until('page loaded', () => h1());
    checkIdentity(flow);
    if (window.location.pathname.endsWith('/settings') && text(document.body).includes('No changes')) await checkDraft(flow);
    evidence.rechecks++;
  };

  try {
    if (kind === 'facts') await facts();
    else if (/^(free-)?(discovery|action)-race$/.test(kind)) await start(kind.includes('discovery') ? 'discovery' : 'action', kind.startsWith('free-'));
    else if (kind === 'switch') {
      if (window.location.pathname === `/flows/${evidence.race!.a}/settings`) throw new Error('Back did not leave the settings page');
      await switchToB();
    }
    else if (kind === 'release') await finish();
    else if (kind === 'recheck') await recheck();
  } catch (error) {
    // A mismatch is a finding. A failed step (a control that never appeared) stays a runner note, and the race ends
    // so the next attempt starts clean: its hold is released and has landed before the probe returns.
    if (error instanceof Mismatch) evidence.failure ||= `${kind}: ${error.message}`;
    else note(`${kind} step failed: ${error instanceof Error ? error.message : String(error)}`);
    if (kind === 'release' || !(error instanceof Mismatch)) {
      for (const hold of new Set([armed, evidence.race?.hold])) {
        if (hold) await fixture('release', { hold }).then(() => waitHold(hold, 'completed', 8000)).catch(() => {});
      }
      evidence.race = null;
    }
  }
  save();
});
