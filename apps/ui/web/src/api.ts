import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ActivateRequest, AlertConfigRequest, AlertConfigView, AlertTestResult, ApiError, CredentialCandidate, CredentialsResponse, CredentialTestResult, ConfigRequest, ConfigValidation, DraftResponse, DryRunSummary, FieldDiscovery, FlowConfigResponse, FlowDetail, FlowsResponse, HealthResponse, InstanceResponse, InstanceUpdate, Job, JobAccepted, JobsResponse, MeResponse,
  OnboardingIdentity, OnboardingSources, PairsResponse, PauseAllResponse, PauseResponse, PrepareRequest, ProposeResponse, StatusDiscovery, UserDiscovery, WritesResponse
} from '../../server/api-types.ts';

export const POLL_MS = 15_000;

export class ApiFailure extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) { super(message); }
}

/**
 * A reverse-proxy sign-in gate answers 401 "signed_out" once the session has ended: through sign-in and back to this
 * page. At most once a minute, so a gate that keeps refusing cannot loop the browser.
 */
export function signInAgain(now = Date.now(), store: Pick<Storage, 'getItem' | 'setItem'> = window.sessionStorage, go: (to: string) => void = to => window.location.assign(to),
  here = window.location.pathname + window.location.search): boolean {
  const key = 'jt-sync-sign-in';
  let last = 0;
  try { last = Number(store.getItem(key) ?? 0); } catch { /* private mode */ }
  if (last > 0 && now - last < 60_000) return false;
  try { store.setItem(key, String(now)); } catch { /* private mode */ }
  go(`/oauth2/start?rd=${encodeURIComponent(here)}`);
  return true;
}

async function getJson<T>(path: string, signal?: AbortSignal, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, signal, headers: { Accept: 'application/json', ...init.headers } });
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new ApiFailure(res.status, 'invalid_response', `Unexpected response (HTTP ${res.status})`); }
  if (!res.ok) {
    const error = (body as ApiError).error;
    if (res.status === 401 && error?.code === 'signed_out') signInAgain();
    throw new ApiFailure(res.status, error?.code ?? 'error', error?.message ?? `HTTP ${res.status}`, error?.details);
  }
  return body as T;
}
const query = (params: Record<string, string | number | undefined>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : '';
};
const noRetryOn404 = (count: number, error: Error) => !(error instanceof ApiFailure && error.status === 404) && count < 2;

export const useFlows = () => useQuery({
  queryKey: ['flows'], queryFn: ({ signal }) => getJson<FlowsResponse>('/api/v1/flows', signal), refetchInterval: POLL_MS
});
export const useMe = () => useQuery({
  queryKey: ['me'], queryFn: ({ signal }) => getJson<MeResponse>('/api/v1/me', signal), staleTime: 300_000
});
export const useHealth = () => useQuery({
  queryKey: ['health'], queryFn: ({ signal }) => getJson<HealthResponse>('/api/v1/health', signal), staleTime: 300_000
});
export const useFlow = (flow: string) => useQuery({
  queryKey: ['flow', flow], queryFn: ({ signal }) => getJson<FlowDetail>(`/api/v1/flows/${encodeURIComponent(flow)}`, signal),
  refetchInterval: POLL_MS, retry: noRetryOn404
});
export const useWrites = (flow: string, filters: { field?: string; outcome?: string; search?: string; limit?: number }) => useQuery({
  queryKey: ['writes', flow, filters],
  queryFn: ({ signal }) => getJson<WritesResponse>(`/api/v1/flows/${encodeURIComponent(flow)}/writes${query(filters)}`, signal),
  refetchInterval: POLL_MS, placeholderData: keepPreviousData, retry: noRetryOn404
});
export const usePairs = (flow: string, filters: { search?: string; state?: string }) => useQuery({
  queryKey: ['pairs', flow, filters],
  queryFn: ({ signal }) => getJson<PairsResponse>(`/api/v1/flows/${encodeURIComponent(flow)}/pairs${query(filters)}`, signal),
  refetchInterval: POLL_MS, placeholderData: keepPreviousData, retry: noRetryOn404
});

// ---- VS2 controls -------------------------------------------------------------------------------
export const JOB_POLL_MS = 1500;
/** Same-origin JSON POST; the server's CSRF guard requires the JSON content type. */
const postJson = <T>(path: string, body: object = {}) =>
  getJson<T>(path, undefined, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
const flowPath = (flow: string) => `/api/v1/flows/${encodeURIComponent(flow)}`;

/**
 * When the page refetches after a job (ms from its end): at once, and once more one poll interval later, because a
 * restarted flow needs a cycle before its status, holds and waiting pairs are current. Nothing while it runs.
 */
export const jobRefreshDelays = (status: Job['status'] | undefined): number[] => !status || status === 'running' ? [] : [0, POLL_MS];

/** Refetches everything that a pause, a resume or a finished job can change. */
export function useRefreshFlows() {
  const client = useQueryClient();
  return (flow?: string) => Promise.all([
    client.invalidateQueries({ queryKey: ['flows'] }),
    ...(flow ? ['flow', 'pairs', 'writes', 'jobs'].map(key => client.invalidateQueries({ queryKey: [key, flow] })) : [client.invalidateQueries({ queryKey: ['flow'] })])
  ]);
}
export function usePause(flow: string) {
  const refresh = useRefreshFlows();
  return useMutation({
    mutationFn: (input: { paused: boolean; reason?: string }) => postJson<PauseResponse>(`${flowPath(flow)}/${input.paused ? 'pause' : 'resume'}`, input.paused ? { reason: input.reason } : {}),
    onSettled: () => refresh(flow)
  });
}
export function useGlobalPause() {
  const refresh = useRefreshFlows();
  return useMutation({
    mutationFn: (input: { paused: boolean; reason?: string }) => postJson<PauseAllResponse>(input.paused ? '/api/v1/pause-all' : '/api/v1/resume-all', input.paused ? { reason: input.reason } : {}),
    onSettled: () => refresh()
  });
}
export function useStartJob(flow: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { action: 'start' | 'stop' } | { action: 'reactivate'; pairId: number }) =>
      postJson<JobAccepted>(input.action === 'reactivate' ? `${flowPath(flow)}/pairs/${input.pairId}/reactivate` : `${flowPath(flow)}/${input.action}`),
    onSuccess: accepted => { client.setQueryData(['job', accepted.jobId], accepted.job); void client.invalidateQueries({ queryKey: ['jobs', flow] }); }
  });
}
/** Complete adoption: stops the flow, adopts waiting or reopened pairs, starts it again. */
export function useCompleteAdoption(flow: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => postJson<JobAccepted>(`${flowPath(flow)}/complete-adoption`),
    onSuccess: accepted => { client.setQueryData(['job', accepted.jobId], accepted.job); void client.invalidateQueries({ queryKey: ['jobs', flow] }); }
  });
}
/** Polls one job every 1.5 s while it runs; stops on 404 (jobs live in memory: the UI service restarted). */
export const useJob = (id: string | null) => useQuery({
  queryKey: ['job', id], enabled: !!id,
  queryFn: ({ signal }) => getJson<Job>(`/api/v1/jobs/${encodeURIComponent(id!)}`, signal),
  refetchInterval: query => query.state.error instanceof ApiFailure && query.state.error.status === 404 ? false
    : query.state.data?.status === 'running' || !query.state.data ? JOB_POLL_MS : false,
  retry: noRetryOn404
});
export const useJobs = (flow: string) => useQuery({
  queryKey: ['jobs', flow], queryFn: ({ signal }) => getJson<JobsResponse>(`/api/v1/jobs?flow=${encodeURIComponent(flow)}&limit=5`, signal), refetchInterval: POLL_MS
});

// ---- VS3 configuration editor -------------------------------------------------------------------
/** The installed configuration; read once per page visit (no polling: the editor keeps a draft of it). */
export const useFlowConfig = (flow: string) => useQuery({
  queryKey: ['flow-config', flow], queryFn: ({ signal }) => getJson<FlowConfigResponse>(`${flowPath(flow)}/config`, signal),
  staleTime: Infinity, refetchOnMount: 'always', refetchOnWindowFocus: false, retry: noRetryOn404
});
type Discovery = { statuses: StatusDiscovery; users: UserDiscovery; fields: FieldDiscovery };
/** Live Jira and Trello reads, only on request (each costs provider requests). */
export function useDiscovery<K extends keyof Discovery>(flow: string, kind: K) {
  return useMutation({ mutationFn: () => getJson<Discovery[K]>(`${flowPath(flow)}/discovery/${kind}`, undefined, { credentials: 'same-origin' }) });
}
export const useValidateConfig = (flow: string) => useMutation({ mutationFn: (body: ConfigRequest) => postJson<ConfigValidation>(`${flowPath(flow)}/config/validate`, body) });
export function useApplyConfig(flow: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: ConfigRequest) => getJson<JobAccepted>(`${flowPath(flow)}/config`, undefined,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' }),
    onSuccess: accepted => { client.setQueryData(['job', accepted.jobId], accepted.job); void client.invalidateQueries({ queryKey: ['jobs', flow] }); }
  });
}

// ---- VS4 onboarding -----------------------------------------------------------------------------
/** Boards, projects and credential sources; read once per choice of credentials (each read costs provider requests). */
export const useOnboardingSources = (credentialSource: string | null) => useQuery({
  queryKey: ['onboarding-sources', credentialSource],
  queryFn: ({ signal }) => getJson<OnboardingSources>(`/api/v1/onboarding/sources${query({ credentialSource: credentialSource ?? undefined })}`, signal, { credentials: 'same-origin' }),
  staleTime: Infinity, refetchOnWindowFocus: false, retry: false, placeholderData: keepPreviousData
});
export const usePropose = () => useMutation({ mutationFn: (body: OnboardingIdentity) => postJson<ProposeResponse>('/api/v1/onboarding/propose', body) });
/** A started job is put into the cache at once, so its panel shows before the first poll. */
function useJobMutation<T>(path: (body: T) => string, payload: (body: T) => object = body => body as object) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: T) => postJson<JobAccepted>(path(body), payload(body)),
    onSuccess: accepted => { client.setQueryData(['job', accepted.jobId], accepted.job); void client.invalidateQueries({ queryKey: ['flows'] }); }
  });
}
export const usePrepareDryRun = () => useJobMutation<PrepareRequest>(() => '/api/v1/onboarding/prepare-dry-run');
export const useActivateFlow = () => useJobMutation<ActivateRequest>(() => '/api/v1/onboarding/activate');
export const useCancelDraft = () => useJobMutation<{ flow: string }>(() => '/api/v1/onboarding/cancel');
export const useRemoveFlow = () => useJobMutation<{ flow: string }>(body => `${flowPath(body.flow)}/remove`, body => ({ confirmFlow: body.flow }));
/** A stopped, never-started draft as the wizard continues it (/flows/new?draft=FLOW); never cached across visits. */
export const useDraft = (flow: string | null) => useQuery({
  queryKey: ['draft', flow], enabled: !!flow,
  queryFn: ({ signal }) => getJson<DraftResponse>(`/api/v1/onboarding/draft/${encodeURIComponent(flow!)}`, signal),
  staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false, retry: false
});
/** The dry-run summary of a draft; `run` changes after every finished dry-run job so the summary is read again. */
export const useDryRun = (flow: string, run: string | null) => useQuery({
  queryKey: ['dry-run', flow, run], enabled: !!run,
  queryFn: ({ signal }) => getJson<DryRunSummary>(`/api/v1/onboarding/dry-run/${encodeURIComponent(flow)}`, signal),
  staleTime: Infinity, refetchOnWindowFocus: false, retry: noRetryOn404
});

// ---- VS5 credentials and alerts -----------------------------------------------------------------
const putJson = <T>(path: string, body: object) =>
  getJson<T>(path, undefined, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
/** Identities of every credential file; each read costs one whoami per distinct token, so no polling. */
export const useCredentials = () => useQuery({
  queryKey: ['credentials'], queryFn: ({ signal }) => getJson<CredentialsResponse>('/api/v1/credentials', signal, { credentials: 'same-origin' }),
  staleTime: 60_000, refetchOnWindowFocus: false, retry: false
});
export const useTestCredentials = () => useMutation({ mutationFn: (body: CredentialCandidate & { target?: string }) => postJson<CredentialTestResult>('/api/v1/credentials/test', body) });
export function useSetCredentials() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ target, ...body }: CredentialCandidate & { target: string }) => putJson<JobAccepted>(`/api/v1/credentials/${encodeURIComponent(target)}`, body),
    onSuccess: accepted => client.setQueryData(['job', accepted.jobId], accepted.job)
  });
}
export function useUseShared() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ flow, providers }: { flow: string; providers?: ('jira' | 'trello')[] }) => postJson<JobAccepted>(`${flowPath(flow)}/credentials/use-shared`, providers ? { providers } : {}),
    onSuccess: accepted => client.setQueryData(['job', accepted.jobId], accepted.job)
  });
}
export const useAlertConfig = () => useQuery({
  queryKey: ['alerts-config'], queryFn: ({ signal }) => getJson<AlertConfigView>('/api/v1/alerts/config', signal), refetchInterval: POLL_MS
});
export function useSaveAlerts() {
  const client = useQueryClient();
  return useMutation({ mutationFn: (body: AlertConfigRequest) => putJson<AlertConfigView>('/api/v1/alerts/config', body), onSuccess: view => client.setQueryData(['alerts-config'], view) });
}
export function useTestAlert() {
  const client = useQueryClient();
  return useMutation({ mutationFn: () => postJson<AlertTestResult>('/api/v1/alerts/test'), onSettled: () => client.invalidateQueries({ queryKey: ['alerts-config'] }) });
}

// ---- OS4 first-run setup and instance settings ---------------------------------------------------
/** Instance settings, env locks, runtime mode and whether first-run setup is complete (never a credential value). */
export const useInstance = () => useQuery({
  queryKey: ['instance'], queryFn: ({ signal }) => getJson<InstanceResponse>('/api/v1/instance', signal), staleTime: 30_000
});
/** Saving a new Jira site clears the shared Jira credentials on the server, so credentials and flows are read again. */
export function useUpdateInstance() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: InstanceUpdate) => putJson<InstanceResponse>('/api/v1/instance', body),
    onSuccess: instance => {
      client.setQueryData(['instance'], instance);
      void client.invalidateQueries({ queryKey: ['credentials'] });
      void client.invalidateQueries({ queryKey: ['flows'] });
      void client.invalidateQueries({ queryKey: ['onboarding-sources'] });
    },
    // A refusal (env lock, flows exist) means the page's view of the locks is out of date.
    onError: () => client.invalidateQueries({ queryKey: ['instance'] })
  });
}
