import type { SyncConfig } from './config.ts';
import type { JiraIssue } from './clients/jira.ts';
import type { TrelloCard } from './clients/trello.ts';
import { canonicalUrl, footerOptions, parseAdf, parseMarkdown, type Link } from './footer.ts';
import { GateRefusal } from './gate.ts';
import { ProviderError } from './http.ts';
import { namesOrigin } from './pairing.ts';
import { requireClients, type Runtime } from './runtime.ts';
import type { CreateIntent, Store } from './store.ts';

// The person's fallback for create intents the engine cannot resolve by itself (sync intent list|link|abandon).
const open = ['pending', 'submitted', 'unknown', 'held'];
const reasonOf = (store: Store, intent: CreateIntent) => store.holdReason(intent.origin_provider, intent.origin_id, 'create') ?? store.holdReason(intent.origin_provider, intent.origin_id, 'title') ?? '';

export interface IntentRow {id: string; origin: string; destination: string; status: string; ageMinutes: number; title: string; reason: string}
/** Unresolved and held intents with origin, age and reason. Reads the state file only. */
export function listIntents(config: SyncConfig, store: Store, now = Date.now()): IntentRow[] {
  return store.intents(config.flow).filter(intent => open.includes(intent.status) && !(intent.pair_id && store.pair(intent.pair_id))).map(intent => ({
    id: intent.id, origin: `${intent.origin_provider} ${intent.origin_id}`, destination: intent.destination, status: intent.status,
    ageMinutes: Math.floor((now - intent.created_at) / 60_000), title: store.intentPayload<{title?: string}>(intent.id)?.title ?? '', reason: reasonOf(store, intent)
  }));
}

function openIntent(config: SyncConfig, store: Store, id: string): CreateIntent {
  const intent = store.intents(config.flow).find(intent => intent.id === id);
  if (!intent || !open.includes(intent.status) || intent.pair_id && store.pair(intent.pair_id)) throw new GateRefusal('No unresolved intent with this id in this flow');
  return intent;
}
// Over the scope of the unique constraint: every flow of this state file.
const paired = (store: Store, _flow: string, provider: 'jira' | 'trello', id: string) => !!store.pairOf(provider, id);

/**
 * Stores the pair of an intent with a destination a person names, as recovery would. Accepted only when the destination
 * is readable, on the allowlisted board or project, not part of another pair, and carries this intent's origin marker
 * under the origin's link. Writes nothing to a provider. The caller holds the state file lock.
 */
export async function linkIntent(config: SyncConfig, store: Store, runtime: Runtime, id: string, destination: string): Promise<string> {
  store.assertLocked();
  const intent = openIntent(config, store, id), {jira, trello} = requireClients(runtime);
  const payload = store.intentPayload<{title: string; origin: Link}>(intent.id);
  if (!payload) throw new GateRefusal('The intent has no pairing payload');
  if (paired(store, config.flow, intent.origin_provider, intent.origin_id)) throw new GateRefusal('The origin is already part of a stored pair; use abandon');
  const read = async <T>(get: () => Promise<T>): Promise<T> => {
    try { return await get(); }
    catch (error) { if (error instanceof ProviderError && [401, 403, 404].includes(error.status ?? 0)) throw new GateRefusal('Record not readable'); throw error; }
  };
  const issue: JiraIssue = await read(() => jira.issue(intent.destination === 'jira' ? destination : intent.origin_id));
  const card: TrelloCard = await read(() => trello.card(intent.destination === 'trello' ? destination : intent.origin_id));
  if (issue.fields.project.id !== config.jira.projectId || issue.fields.security !== null || card.idBoard !== config.trello.boardId || !config.allowlist.boardIds.includes(card.idBoard) || !config.allowlist.projectIds.includes(issue.fields.project.id)) {
    throw new GateRefusal('Destination or origin is outside the allowlisted board or project, or restricted');
  }
  const target = intent.destination === 'jira' ? issue.id : card.id;
  // A pair stored by a person's link gives no authority to clean another record as its copy (see copies.ts).
  if (paired(store, config.flow, intent.destination, target)) throw new GateRefusal('The destination is already part of another pair');
  const fo = footerOptions(config), links = intent.destination === 'jira' ? parseAdf(issue.fields.description, fo) : parseMarkdown(card.desc, fo);
  if (!links.some(link => namesOrigin(link, intent, payload.origin, fo) === true)) throw new GateRefusal('The destination does not carry this intent\'s origin marker');
  // The recovery cursor is written inside the pair transaction: a refused link leaves nothing behind.
  const pair = store.completeIntent(intent, card.id, issue.id, issue.key, canonicalUrl(card.url), payload.title, 'manual');
  for (const [provider, record] of [['jira', issue.id], ['trello', card.id]] as const) store.clearHold(provider, record, 'create');
  return `Intent ${intent.id} linked: pair ${pair.id}, ${issue.key} with card ${card.id}`;
}

/** The person asserts that no counterpart exists. The origin is then treated as a new record again; a stored pair stays. */
export function abandonIntent(config: SyncConfig, store: Store, id: string): string {
  store.assertLocked();
  const intent = store.intents(config.flow).find(intent => intent.id === id);
  if (!intent || !open.includes(intent.status)) throw new GateRefusal('No unresolved intent with this id in this flow');
  store.setIntentStatus(intent.id, 'abandoned');
  store.setCursor(config.flow, `intentAbandoned:${intent.id}`, new Date().toISOString());
  store.clearHold(intent.origin_provider, intent.origin_id, 'create');
  return paired(store, config.flow, intent.origin_provider, intent.origin_id)
    ? `Intent ${intent.id} abandoned; its origin stays in its stored pair`
    : `Intent ${intent.id} abandoned; the origin is treated as a new record in the next cycle`;
}
