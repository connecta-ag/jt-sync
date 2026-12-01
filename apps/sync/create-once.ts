export type CreateDecision = 'create' | 'adopt' | 'wait' | 'hold';
export function decideCreate(status: string, matches: number): CreateDecision {
  if (matches > 1) return 'hold';
  if (matches === 1) return 'adopt';
  // Only an intent that has never reached fetch can send its first create.
  return status === 'pending' ? 'create' : 'wait';
}
