// Pure helpers of the onboarding wizard (VS4) and the flow page: flow name suggestion and checks, step 2's notices,
// the go-live outcome, and when Complete adoption is offered.
import type { FlowDetail, ProposeResponse } from '../../server/api-types.ts';
import { mappingNotices, mappingWarnings, ownerNotice } from '../../server/mapping-rules.ts';
import { plural } from './format.ts';
import type { Draft } from './settings-model.ts';

/** As validFlowName on the server; "new" is the wizard's own address. */
export const RESERVED_FLOWS = ['soak', 'shared', 'new'];
export function suggestFlowName(projectKey: string): string {
  return projectKey.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
}
/** Null when usable, else the reason; `taken` are the flows that exist already. */
export function flowNameProblem(name: string, taken: string[]): string | null {
  if (!name) return 'Choose a flow name';
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) return 'Lower-case letters, digits and dashes, at most 32 characters, starting with a letter or digit';
  if (RESERVED_FLOWS.includes(name)) return `${name} is reserved`;
  if (taken.includes(name)) return `A flow named ${name} exists already`;
  return null;
}
/**
 * Step 2's notices from the current draft (lists without a status, statuses without a list, the Done status not on a
 * list, owner options without a person), plus the proposal's other warnings. The proposal's own mapping notices are
 * left out of its warnings: they were true of the proposed draft, not necessarily of this one.
 */
export function wizardNotices(d: Draft, proposal: Pick<ProposeResponse, 'draft' | 'warnings' | 'fieldDiscovery'>) {
  const fields = proposal.fieldDiscovery.trello;
  const proposed = new Set([...mappingWarnings(proposal.draft), ownerNotice(proposal.draft.owner, fields)]);
  return { ...mappingNotices(d), owner: ownerNotice(d.owner, fields), other: proposal.warnings.filter(w => !proposed.has(w)) };
}

/**
 * Complete adoption outside the notice of waiting pairs (the header of Suspended pairs): for an adopted flow with a
 * plan that the server would accept now, while no job of the flow runs. Drafts never; with pairs waiting the notice
 * carries the button instead.
 */
export function quietCompleteAdoption(d: Pick<FlowDetail, 'completeAdoption' | 'adoptionWaiting'> & { summary: Pick<FlowDetail['summary'], 'draft'> }, busy: boolean): boolean {
  return d.completeAdoption && !d.summary.draft && !busy && d.adoptionWaiting === 0;
}

/** What adopt-apply did, from its summary line (formatApply in apps/sync/adopt-apply.ts). */
export interface AdoptionOutcome { adopted: number; alreadyAdopted: number; suspended: number; deferred: number; skipped: number; held: number }
const applyLine = /Pairs: (\d+) adopted, (\d+) already adopted, (\d+) stored suspended \(archived card\), (\d+) deferred to the next run, (\d+) skipped, (\d+) held\./;
/**
 * The last summary line of a real adoption run in a job's output; null when there is none (no apply ran, or the
 * output was cut). A dry run's line ("would be adopted") never matches.
 */
export function parseAdoptionOutcome(lines: readonly string[]): AdoptionOutcome | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = applyLine.exec(lines[i]!);
    if (!m) continue;
    const [adopted, alreadyAdopted, suspended, deferred, skipped, held] = m.slice(1).map(Number) as [number, number, number, number, number, number];
    return { adopted, alreadyAdopted, suspended, deferred, skipped, held };
  }
  return null;
}
/** Said plainly when the go-live left pairs for a second run (deferred by the write budget); null when none were. */
export function deferredNote(outcome: AdoptionOutcome | null): string | null {
  const n = outcome?.deferred ?? 0;
  return n > 0 ? `${plural(n, 'pair')} ${n === 1 ? 'waits' : 'wait'} for a second run.` : null;
}
/** How long an adoption of this many pairs takes on the host: about 3 seconds per pair plus a minute for the start. */
export function durationHint(pairs: number): string {
  const minutes = Math.max(1, Math.round((Math.max(0, pairs) * 3 + 60) / 60));
  return minutes === 1 ? 'about a minute' : `about ${minutes} minutes`;
}
