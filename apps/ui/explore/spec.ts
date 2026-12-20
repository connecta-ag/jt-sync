// Bombadil specification for pnpm explore (scripts/explore.mjs; docs/testing.md "Advisory exploration").
// Promise under test: editing a flow's settings or switching flows while a discovery read or a host action
// (start, stop, update-config) of another flow is in flight never overwrites the current edits, never shows Flow A's
// state on Flow B, and never leaves a dialog or control stuck.
// Guided first: one discovery race and one action race (probes.ts), each with a generated edit typed into Flow B while
// the fixture holds Flow A's response. Then free exploration with native clicks, typing, history, Escape and
// scrolling, with repeated checks and further races mixed in.
import { always, eventually, now } from '@antithesishq/bombadil';
import { actions, extract, weighted } from '@antithesishq/bombadil/browser';
import { back, clicks, forward, inputs, reload, scroll, waitOnce } from '@antithesishq/bombadil/browser/defaults/actions';
import { ACTIONS, DISCOVERY, jobFlow, probe, readEvidence } from './probes.ts';
export { noConsoleErrors, noHttpErrorCodes, noUncaughtExceptions, noUnhandledPromiseRejections } from '@antithesishq/bombadil/browser/defaults/properties';

const page = extract(({ document, window }) => {
  const evidence = readEvidence(window);
  const route = /^\/flows\/([a-z0-9-]{1,32})(\/settings)?\/?$/.exec(window.location.pathname);
  const flow = route && route[1] !== 'new' ? route[1]! : null;
  const label = flow ? evidence.facts?.[flow]?.label ?? null : null;
  const heading = document.querySelector('main h1')?.textContent?.trim() ?? '';
  const edits = Array.from(document.querySelectorAll<HTMLInputElement>('[data-explore-edit]'));
  return {
    path: window.location.pathname,
    flow, label, settings: !!route?.[2], heading,
    ready: !!evidence.facts, passed: evidence.passed, guidedHolds: evidence.guidedHolds, rechecks: evidence.rechecks, failure: evidence.failure, log: evidence.log.slice(-12),
    race: evidence.race ? `${evidence.race.kind}:${evidence.race.how}:${evidence.race.phase}` : null,
    edits: edits.map(input => ({ expected: input.dataset.exploreExpected ?? null, actual: input.value })),
    jobs: Array.from(document.querySelectorAll('main pre[aria-live]')).map(pre => jobFlow(pre.textContent?.trim() ?? '')),
    dialogs: document.querySelectorAll('dialog[open]').length,
    spinning: !!document.querySelector('main .animate-spin'),
    focusedInput: document.activeElement instanceof HTMLInputElement && document.activeElement.dataset.exploreEdit === '1',
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
  };
});
const state = () => page.current;
const guidedDone = () => ['discovery-race', 'action-race'].every(kind => state().passed.includes(kind));

// A probe's comparison with the fixture's facts failed (expected versus actual in the message).
export const semanticChecks = always(() => !state().failure);
// The page at /flows/:flow shows that flow's label once its heading has rendered (never Flow A's on Flow B).
export const headingMatchesRoute = always(() => {
  const { flow, label, settings, heading } = state();
  if (!flow || !label || !heading) return true;
  return settings ? heading === `Settings·${label}` : heading.startsWith(label);
});
// A flow page shows only that flow's jobs (a job panel's log names its flow).
export const jobsBelongToFlow = always(() => !state().flow || state().jobs.every(flow => flow === null || flow === state().flow));
// A value typed into a field stays there until the person types again or discards it; nothing else changes it.
export const editsSurvive = always(() => state().edits.every(edit => edit.expected === edit.actual));
// One modal at a time (each dialog of the app opens alone).
export const oneDialogAtATime = always(() => state().dialogs <= 1);
// Something in flight (a discovery read or a running job) settles; the fixture releases any hold within 10 s.
export const inFlightSettles = always(now(() => state().spinning).implies(eventually(() => !state().spinning).within(20, 'seconds')));
export const noHorizontalOverflow = always(() => state().overflow <= 0);

const variants = (kind: string, count: number) => Array.from({ length: count }, (_, i) => probe(kind, i));
export const guided = actions(() => {
  const { passed, race, focusedInput, dialogs } = state();
  if (!state().ready) return [probe('facts', 0)];
  if (race?.endsWith(':leave')) return state().settings ? ['Back'] : [probe('switch', 0)];
  if (race?.endsWith(':switched')) return focusedInput ? [{ TypeText: { text: { Regexp: '[a-z0-9 ._-]{1,8}' } } }] : [probe('release', 0)];
  if (race?.endsWith(':edited')) return [probe('release', 0)];
  if (dialogs) return [{ PressKey: { code: 27 } }];
  if (!passed.includes('discovery-race')) return variants('discovery-race', DISCOVERY.length);
  if (!passed.includes('action-race')) return variants('action-race', ACTIONS.length);
  return [];
}).when(() => !guidedDone());

// Clicks stay on this origin: external Jira and Trello links would leave the fixture.
const internal = clicks.filter(action => typeof action !== 'object' || !('Click' in action) || !/^https?:/.test(action.Click.fingerprint.href ?? ''));
const escape = actions(() => [{ PressKey: { code: 27 } }]);
const raceStep = actions(() => {
  const race = state().race;
  if (!race) return [...variants('free-discovery-race', DISCOVERY.length), ...variants('free-action-race', ACTIONS.length)];
  if (race.endsWith(':leave')) return state().settings ? ['Back'] : [probe('switch', 0)];
  return race.endsWith(':switched') && state().focusedInput ? [{ TypeText: { text: { Regexp: '[a-z0-9 ._-]{1,8}' } } }, probe('release', 0)] : [probe('release', 0)];
});
const recheck = actions(() => variants('recheck', 8)).when(() => !state().race && !state().dialogs);

export const explore = weighted([
  [30, internal],
  [12, inputs],
  [4, escape],
  [3, back],
  [2, forward],
  [1, reload],
  [2, scroll],
  [2, waitOnce],
  [4, recheck],
  [3, raceStep]
]).when(guidedDone);
