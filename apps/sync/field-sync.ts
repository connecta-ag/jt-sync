export interface FieldSide<T> { value: T; updatedAt: string }
export type FieldDirection = 'both' | 'trelloToJira' | 'jiraToTrello';
export type FieldDecision<T> = {kind: 'store'; value: T} | {kind: 'write'; target: 'jira' | 'trello'; value: T} | {kind: 'keep'};

// One rule for every field. Equal timestamps choose Trello deterministically.
// A reactivated pair can keep a different baseline per side until one side changes.
export function threeWay<T>(baseline: T, trello: FieldSide<T>, jira: FieldSide<T>, equal: (a: T, b: T) => boolean = (a, b) => JSON.stringify(a) === JSON.stringify(b), jiraBaseline: T = baseline, direction: FieldDirection = 'both'): FieldDecision<T> {
  if (equal(trello.value, jira.value)) return {kind: 'store', value: trello.value};
  const tc = !equal(trello.value, baseline), jc = !equal(jira.value, jiraBaseline);
  if (direction !== 'both') {
    const source = direction === 'trelloToJira' ? 'trello' : 'jira';
    return (source === 'trello' ? tc : jc) ? {kind: 'write', target: source === 'trello' ? 'jira' : 'trello', value: source === 'trello' ? trello.value : jira.value} : {kind: 'keep'};
  }
  if (!tc && !jc) {
    if (equal(baseline, jiraBaseline)) throw new Error('Inconsistent field baseline');
    return {kind: 'keep'};
  }
  if (tc && !jc) return {kind: 'write', target: 'jira', value: trello.value};
  if (jc && !tc) return {kind: 'write', target: 'trello', value: jira.value};
  const tt = Date.parse(trello.updatedAt), jt = Date.parse(jira.updatedAt);
  if (!Number.isFinite(tt) || !Number.isFinite(jt)) throw new Error('Conflict has unreadable modification times');
  return tt >= jt ? {kind: 'write', target: 'jira', value: trello.value} : {kind: 'write', target: 'trello', value: jira.value};
}

export async function syncField<T>(input: {
  baseline: T; jiraBaseline?: T; direction?: FieldDirection; trello: FieldSide<T>; jira: FieldSide<T>;
  write: (target: 'jira' | 'trello', value: T, oldValue: T) => Promise<boolean>;
  readBack: (target: 'jira' | 'trello') => Promise<T>;
  store: (value: T) => void;
  equal?: (a: T, b: T) => boolean;
}): Promise<{settled: boolean; value: T}> {
  const equal = input.equal ?? ((a: T, b: T) => JSON.stringify(a) === JSON.stringify(b));
  const decision = threeWay(input.baseline, input.trello, input.jira, equal, 'jiraBaseline' in input ? input.jiraBaseline as T : input.baseline, input.direction);
  if (decision.kind === 'keep') return {settled: false, value: input.trello.value};
  if (decision.kind === 'store') { input.store(decision.value); return {settled: true, value: decision.value}; }
  if (!await input.write(decision.target, decision.value, input[decision.target].value)) return {settled: false, value: decision.value};
  const observed = await input.readBack(decision.target);
  // A concurrent edit or provider transformation is observed again next cycle.
  if (!equal(observed, decision.value)) return {settled: false, value: observed};
  input.store(observed);
  return {settled: true, value: observed};
}
