// The JSON shapes of /api/v1; shared by the server and the web app (type imports only).
import type { CustomDirection, CustomFieldMapping, CustomFieldType, FooterField, JiraFieldSchema, OwnerField, UserMapEntry } from '../../sync/config.ts';
export type { CustomDirection, CustomFieldMapping, CustomFieldType, FooterField, JiraFieldSchema, OwnerField, UserMapEntry };
export type ServiceState = 'active' | 'inactive' | 'failed' | 'unknown';
export type Health = 'active' | 'paused' | 'stale' | 'stopped' | 'error' | 'never_started';
export type PairState = 'active' | 'suspended' | 'held';
export type ProviderName = 'jira' | 'trello';

export interface ApiError { error: { code: string; message: string; details?: unknown } }

export interface HealthResponse { ok: true; commit: string; builtAt?: string | null; uptimeSeconds?: number; flowCount?: number; now?: string }
/** Signed-in operator (from Basic Auth or reverse-proxy header); signOutUrl only when a sign-in gate sits in front. */
export interface MeResponse { operator: string | null; signOutUrl: string | null }

export interface InstanceResponse {
  jiraSite: string | null;
  publicUrl: string | null;
  defaultTimeZone: string;
  footerMarker: string;
  acceptedFooterMarkers: string[];
  operatorHeader: string;
  lockedByEnv: {
    jiraSite: boolean;
    publicUrl: boolean;
    defaultTimeZone: boolean;
    footerMarker: boolean;
    acceptedFooterMarkers: boolean;
    operatorHeader: boolean;
  };
  /** supervisor: the UI server runs the flow engines itself; systemd: units and the root action helper. */
  runtimeMode: RuntimeMode;
  /** The Jira site and both shared credential files are set: flows can be added. */
  setupComplete: boolean;
  /** Whether the shared credential file of each provider is present and readable (never a value). */
  sharedCredentials: { jira: boolean; trello: boolean };
}
export type RuntimeMode = 'supervisor' | 'systemd';
/** PUT /api/v1/instance: the instance settings an administrator may change in the browser. */
export interface InstanceUpdate { jiraSite?: string; defaultTimeZone?: string; footerMarker?: string; acceptedFooterMarkers?: string[] }

export interface ProviderCounters { requestsSent: number; rateLimited: number; serverErrors: number; timeouts: number; readRetries: number; failedConnections: number }
export interface LastCycle { status: 'running' | 'complete' | 'failed'; startedAt: string; finishedAt: string | null; completedCycles: number }

export interface FlowSummary {
  flow: string; label: string; projectKey: string; boardShortLink: string;
  jiraUrl: string; trelloUrl: string; dryRun: boolean; pollIntervalMs: number;
  serviceUnit: string; serviceState: ServiceState; enabled: boolean | null;
  health: Health; staleAfterMs: number;
  /**
   * A stopped draft of the onboarding wizard: registered in the host registry, never completed a cycle nor stored a
   * pair, unit neither active nor enabled. Its page offers Continue setup (/flows/new?draft=FLOW) instead of Start flow.
   */
  draft: boolean;
  /** Set only for health "error" caused by the configuration or the state file; redacted. */
  error: string | null;
  pause: { scope: string; reason: string | null }[];
  enabledAt: string | null;
  lastCycle: LastCycle | null;
  counts: {
    pairs: number; suspendedPairs: number; heldFields: number; recordHolds: number; openIntents: number;
    intakeWaiting: number; intakeHeld: number; unmappedPeople: number; unmappedLabels: number;
  };
  requestsTodayUtc: { day: string; jira: ProviderCounters; trello: ProviderCounters };
  /** VS5: short non-reversible SHA-256 prefix of the flow's Trello credentials (request budget grouping); null when unreadable. */
  trelloTokenFingerprint: string | null;
}
export interface FlowsResponse { now: string; flows: FlowSummary[] }

/**
 * Reactivate (VS2) stores both current sides as the new baseline. It refuses a pair whose adoption is not complete
 * (adoption or archived-at-adoption suspension, or an adoption hold on its card): reactivable false, with the note.
 */
export interface Reactivation { reactivable: boolean; reactivateNote: string | null }
export interface HeldField extends Reactivation { pairId: number; field: string; reason: string; issueKey: string | null; jiraUrl: string | null; trelloUrl: string | null }
export interface RecordHold extends Reactivation { provider: ProviderName; recordId: string; field: string; reason: string; pairId: number | null; issueKey: string | null; jiraUrl: string | null; trelloUrl: string | null }
export interface SuspendedPair extends Reactivation { pairId: number; reason: string; time: number; issueKey: string | null; jiraUrl: string | null; trelloUrl: string | null }
export interface IntakeRow { provider: ProviderName; id: string; title: string; reason?: string; trelloUrl: string | null }
export interface OpenIntent { id: string; originProvider: ProviderName; originId: string; destination: ProviderName; status: string; createdAt: number }
export interface UnmappedRow { provider: string; key: string; name: string }

export interface ConfigView {
  flow: string; label: string;
  dryRun: boolean; pollIntervalMs: number; titleSeparator: string; intakePerCycle: number;
  jira: { site: string; projectKey: string; projectId: string; issueType: { id: string; name: string } };
  trello: { boardShortLink: string; boardId: string; defaultListId: string; listsResolvedAt: string | null; lists: { id: string; name: string; closed: boolean }[] };
  status: { resolvedAt: string; doneStatusId: string; statusNames: Record<string, string>; lists: { listId: string; name: string; statusIds: string[]; defaultStatusId: string }[] };
  people: { enabled: boolean; confirmed: number; unconfirmed: number; entries: { displayName: string; confirmed: boolean }[] };
  labels: { map: { trello: string; jira: string }[]; createMissingBoardLabels: boolean };
  due: { timeZone: string; time: string };
  customFields: { trelloFieldId: string; jiraFieldId: string; trelloType: string; direction: string; jiraClearable: boolean; optionCount: number; checkboxMap: boolean }[];
  footerFields: { trelloFieldId: string; label: string | null }[];
  /** The Task owner field: its board field, the mapped options and the people they name (display names). */
  owner: { trelloFieldId: string; options: number; people: string[] } | null;
  conflictRule: string | null;
  adoption: { archived: string | null; manualPairs: number } | null;
  pairTitleFilter: boolean; pairTitleExclude: boolean;
}

export interface FlowDetail {
  summary: FlowSummary;
  writeLimit: { perCycle: number; cappedCyclesInARow: number };
  /** Pairs waiting for adoption (adoption suspension or adoption hold on the card): Complete adoption finishes them. */
  adoptionWaiting: number;
  /**
   * Complete adoption would be accepted now (the server's own checks): an adopted flow with an adoption plan,
   * not under the global pause or a flow pause other than the flow breaker's.
   */
  completeAdoption: boolean;
  heldFields: HeldField[];
  recordHolds: RecordHold[];
  suspendedPairs: SuspendedPair[];
  intake: { waiting: IntakeRow[]; held: IntakeRow[] };
  openIntents: OpenIntent[];
  unmappedPeople: UnmappedRow[];
  unmappedLabels: UnmappedRow[];
  config: ConfigView | null;
}

export interface WriteItem {
  id: number; time: number; cycle: string; pairId: number | null; provider: ProviderName | null;
  field: string; outcome: string; httpStatus: number | null; issueKey: string | null; jiraUrl: string | null; trelloUrl: string | null;
}
export interface WritesResponse { writes: WriteItem[]; limit: number; fields: string[]; outcomes: string[] }

export interface PairItem {
  id: number; state: PairState; issueKey: string | null; issueId: string; cardId: string; title: string | null;
  createdAt: number; established: string; suspendedReason: string | null; heldFields: string[];
  jiraUrl: string | null; trelloUrl: string | null;
}
export interface PairsResponse { pairs: PairItem[]; total: number; counts: Record<PairState, number> }

// ---- VS2 controls -------------------------------------------------------------------------------
/** scope: the flow's own row (also where loop breakers pause) or '*' (global pause). */
export interface PauseRow { scope: string; reason: string | null }
export interface PauseResponse { flow: string; pause: PauseRow[] }
export interface PauseAllResult { flow: string; ok: boolean; skipped: boolean; message: string }
export interface PauseAllResponse { ok: boolean; paused: boolean; reason: string | null; results: PauseAllResult[] }

export type JobAction = 'start' | 'stop' | 'reactivate' | 'update-config' | 'prepare-dry-run' | 'activate-flow' | 'cancel-draft' | 'remove-flow' | 'complete-adoption'
  | 'set-credentials' | 'use-shared-credentials';
export type JobStatus = 'running' | 'succeeded' | 'failed';
export interface Job {
  id: string; flow: string; action: JobAction; pairId: number | null; operator: string | null;
  startedAt: string; finishedAt: string | null; status: JobStatus; logs: string[]; exitCode: number | null; error: string | null;
}
export interface JobAccepted { jobId: string; job: Job }
export interface JobsResponse { jobs: Job[] }

// ---- VS3 configuration editor -------------------------------------------------------------------
export type AdoptionRule = 'trello-leads' | 'last-change-wins';
export type ArchivedHandling = 'suspended' | 'skip';
/**
 * The part of an added flow's configuration the editor may change. Identity (flow, Jira project and issue type,
 * Trello board), allowlist, state and credential files, soak and title filters always come from the installed file.
 */
export interface EditableFlowConfig {
  pollIntervalMs: number; dryRun: boolean; titleSeparator: string; intakePerCycle: number;
  trello: { lists: { id: string; name: string; closed: boolean }[]; listsResolvedAt: string | null; defaultListId: string };
  status: { resolvedAt: string; doneStatusId: string; statusNames: Record<string, string>; lists: { listId: string; name: string; statusIds: string[]; defaultStatusId: string }[] };
  users: UserMapEntry[];
  labels: { map: { trello: string; jira: string }[]; createMissingBoardLabels: boolean };
  due: { timeZone: string; time: string };
  customFields: CustomFieldMapping[];
  footerFields: FooterField[];
  /**
   * The Task owner field (absent: none). Options without a person are not listed; a field with no mapped option is
   * not written to the configuration.
   */
  owner?: OwnerField;
  /** null: the engine default (trello-leads, suspended). Manual pairs are adopt-apply evidence and stay as installed. */
  adoption: { rule: AdoptionRule | null; archived: ArchivedHandling | null };
}
export interface FlowConfigResponse {
  flow: string; label: string; editable: boolean;
  /** Opaque version of the installed file; validate and apply refuse a stale one (409 config_changed). */
  version: string;
  jira: { site: string; projectKey: string; projectId: string; issueType: { id: string; name: string } };
  trello: { boardShortLink: string; boardId: string; lists: { id: string; name: string; closed: boolean }[]; listsResolvedAt: string | null };
  intakeLimit: number; intakeWorstCase: number;
  serviceState: ServiceState;
  config: EditableFlowConfig;
}
export interface ConfigFieldError { path: string; message: string }
export interface ConfigRequest { version: string; config: EditableFlowConfig }
export interface ConfigValidation {
  valid: boolean; errors: ConfigFieldError[];
  intakeWorstCase: number; worstCycleWrites: number; intakeLimit: number;
  /** Before and after without host paths (state and credential files). */
  diff: { summary: string[]; beforeJson: string; afterJson: string };
  changed: boolean; serviceState: ServiceState; willRestart: boolean;
}

/** Live provider reads (GET only, in-process, the flow's own credentials). */
export interface DiscoveredStatus { id: string; name: string; category: string }
export interface StatusDiscovery { readAt: string; lists: { id: string; name: string; closed: boolean }[]; statuses: DiscoveredStatus[] }
export interface PersonRef { id: string; name: string }
export interface UserDiscovery {
  readAt: string;
  /** The installed users with their confirmations, then newly proposed name matches (isNew, unconfirmed). */
  users: (UserMapEntry & { isNew: boolean; onBoard: boolean })[];
  members: PersonRef[]; jiraUsers: PersonRef[];
  noMatch: { trello: string[]; jira: string[] };
  /** Set when the sync account itself is matched: mapping it assigns records to the sync account. */
  tokenOwner: string | null;
}
export interface FieldOption { id: string; name: string }
export interface DiscoveredTrelloField { id: string; name: string; type: CustomFieldType; options: FieldOption[] }
export interface DiscoveredJiraField { id: string; name: string; schema: JiraFieldSchema; kind: string | null; options: FieldOption[] }
export interface FieldDiscovery {
  readAt: string; trello: DiscoveredTrelloField[]; jira: DiscoveredJiraField[];
  /** Trello field id to the Jira field ids compatibleCustomField accepts. */
  compatible: Record<string, string[]>;
  /** proposeFields: unique name matches of compatible fields, with their exact option matches. */
  proposals: { trello: FieldOption; jira: FieldOption; options: { trello: FieldOption; jira: FieldOption[] }[] }[];
  unmapped: FieldOption[];
}

// ---- VS4 onboarding -----------------------------------------------------------------------------
/** "shared" (the host's shared credential directory) or an existing flow whose credential files are complete. */
export interface CredentialSource { id: string; label: string }
/** draft: alreadySyncedBy names a never-started draft of the wizard, which can be continued instead. */
export interface OnboardingBoard { id: string; shortLink: string; name: string; url: string; alreadySyncedBy: string | null; draft: boolean }
export interface OnboardingProject { id: string; key: string; name: string; issueTypes: { id: string; name: string }[]; alreadySyncedBy: string | null; draft: boolean }
export interface OnboardingSources {
  readAt: string; credentialSource: string | null; credentialSources: CredentialSource[];
  boards: OnboardingBoard[]; projects: OnboardingProject[];
}
/** Step 1: what the new flow connects, under which name, read with which credentials. */
export interface OnboardingIdentity {
  flowName: string; label: string; credentialSource: string;
  boardId: string; boardShortLink: string; projectId: string; projectKey: string; issueTypeId: string; issueTypeName: string;
}
export interface ProposeResponse {
  identity: OnboardingIdentity; draft: EditableFlowConfig;
  statusDiscovery: StatusDiscovery; userDiscovery: UserDiscovery; fieldDiscovery: FieldDiscovery;
  /** Unmapped lists and statuses and other points to review before the dry run. */
  warnings: string[];
}
export interface PrepareRequest extends OnboardingIdentity { config: EditableFlowConfig }
/**
 * GET /onboarding/draft/:flow: a stopped, never-started draft as the wizard continues it. config is the installed
 * mapping (null when the installed file cannot be read: the wizard then starts from a fresh proposal).
 */
export interface DraftResponse {
  identity: OnboardingIdentity; config: EditableFlowConfig | null; manualPairs: ManualPair[];
  approvedAt: string; approvedBy: string; hasPlan: boolean;
}
export interface ManualPair { cardId: string; issueKey: string }
export interface ActivateRequest {
  flow: string; planSha256: string; priorSyncOffConfirmed?: boolean;
  adoptionOptions?: { rule?: AdoptionRule; archived?: ArchivedHandling; manualPairs?: ManualPair[] };
}
export interface DryRunPairLine { issue: string; card: string; issueUrl: string | null; cardUrl: string | null; text: string }
export interface DryRunRecord { provider: ProviderName; ref: string; title: string; url: string; class: string; detail: string; archived: boolean }
export interface DryRunDescription { issue: string; card: string; issueUrl: string; cardUrl: string; title: string; action: 'rewrite' | 'hold'; reason: string }
/** A card and an issue the planner could not prove as a pair; confirmed by the operator as adoption.manualPairs. */
export interface ManualCandidate { cardId: string; card: string; cardTitle: string; cardUrl: string; issueKey: string; issueTitle: string; issueUrl: string; reason: string; archived: boolean }
export interface DryRunSummary {
  flow: string; planSha256: string; plannedAt: string; readAt: string;
  board: { name: string; url: string }; project: { key: string; name: string; url: string };
  counts: { cards: number; archivedCards: number; issues: number; mutualPairs: number; repairablePairs: number; openPairs: number; archivedPairs: number };
  /** Records not adopted, per class (one-sided, ambiguous, outside, no link, security). */
  untouched: { cards: Record<string, number>; issues: Record<string, number> };
  /** The adopt-apply --dry-run output after this plan; null when none ran (or it failed before its summary). */
  dryRun: null | {
    ranAt: string; rule: string; archived: string;
    pairs: { adopt: number; alreadyAdopted: number; suspended: number; deferred: number; skipped: number; held: number; repaired: number };
    footers: { cards: number; issues: number; attachmentLines: number };
    firstCycleWrites: number; budget: number;
    fields: { field: string; equal: number; toJira: number; toTrello: number; notWritten: number }[];
    repaired: DryRunPairLine[]; skipped: DryRunPairLine[]; held: DryRunPairLine[]; deferred: DryRunPairLine[];
  };
  descriptions: DryRunDescription[];
  /** Records the operator may want to look at (at most 200 per side), with links. */
  attention: DryRunRecord[];
  manualCandidates: ManualCandidate[];
  /** The dry run's own output, redacted. */
  reportText: string;
}

// ---- VS5 credentials and alerts -----------------------------------------------------------------
/** The account a credential resolves to (GET whoami); never a token, key or file path. */
export interface CredentialAccount { displayName: string; username: string | null; accountId: string }
export type CredentialStatus = 'ok' | 'missing' | 'invalid';
export interface CredentialIdentity {
  status: CredentialStatus;
  /** sha256 of the normalized variables, first 12 hex digits; null when the file is missing or unreadable. */
  fingerprint: string | null;
  account: CredentialAccount | null;
  error?: string;
}
export interface SharedCredential extends CredentialIdentity { provider: ProviderName; matchingFlows: string[] }
export interface CredentialGroup extends CredentialIdentity { provider: ProviderName; fingerprint: string; flows: string[]; shared: boolean }
export interface FlowCredentials {
  flow: string; label: string; jira: CredentialIdentity; trello: CredentialIdentity;
  usesSharedJira: boolean; usesSharedTrello: boolean;
}
export interface CredentialsResponse {
  readAt: string; shared: { jira: SharedCredential; trello: SharedCredential }; groups: CredentialGroup[]; flows: FlowCredentials[];
}
export type CredentialCandidate = { provider: 'jira'; email: string; apiToken: string } | { provider: 'trello'; apiKey: string; apiToken: string };
export type CredentialTestResult = { ok: true; account: CredentialAccount } | { ok: false; error: string };

export interface AlertTriggers { pause: boolean; stale: boolean; hold: boolean; rateLimit: boolean }
export interface AlertDelivery {
  at: string; event: 'alert' | 'recovery' | 'test'; trigger: string; flow: string | null;
  ok: boolean; status: number | null; error: string | null; host: string;
}
export interface AlertConfigView {
  enabled: boolean; webhookUrlMasked: string | null; hasWebhookUrl: boolean; triggers: AlertTriggers; lastDelivery: AlertDelivery | null;
}
export interface AlertConfigRequest { enabled?: boolean; webhookUrl?: string; triggers?: Partial<AlertTriggers> }
export interface AlertTestResult { ok: boolean; status: number | null; error?: string }
