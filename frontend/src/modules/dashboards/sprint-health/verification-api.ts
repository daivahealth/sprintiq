import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../lib/api/client';

/**
 * Sprint verification (ADR-0017, admin only). Mirrors backend
 * `sprint-verification.service.ts`: runs carry identifiers and cause codes,
 * never names; a record's details are read live from Jira or GitHub.
 */

export type RunStatus =
  | 'queued'
  | 'running'
  | 'match'
  | 'discrepancies'
  | 'incomplete'
  | 'failed';

export type VerificationMetric =
  | 'committers'
  | 'assignees'
  | 'commits'
  | 'prsRaised'
  | 'prsReviewed'
  | 'firstReview';

export type ItemCategory =
  | 'missing_in_db'
  | 'only_in_db'
  | 'mismatched'
  | 'pending_sync'
  | 'unverifiable'
  | 'unmapped';

export type MetricBasis = 'live' | 'reconstructed' | 'current_only';

export interface SummaryRow {
  metric: VerificationMetric;
  sprintiq: number | null;
  source: number | null;
  delta: number | null;
  complete: boolean;
  basis: MetricBasis;
}

export interface RunSummary {
  metrics: SummaryRow[];
  codes: Record<string, number>;
  notes: Record<string, number>;
  unmapped: { github: number; jira: number };
}

export interface UnverifiedEntry {
  source: 'github' | 'jira' | 'sprintiq';
  kind?: string;
  repoFullName?: string;
  branch?: string;
  pullRequest?: string;
  reason: string;
  detail: string;
}

export interface VerificationRun {
  id: string;
  sprintExternalId: string;
  projects: string[];
  status: RunStatus;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  asOf: string | null;
  definitionVersion: string;
  window: { from: string; to: string; sprintOpen: boolean } | null;
  summary: RunSummary | null;
  unverified: UnverifiedEntry[] | null;
  coverage: {
    github?: { reposScanned?: string[]; branchesScanned?: number; rateLimitRemaining?: number };
    jira?: { requests?: number; issues?: number };
    itemsTruncated?: number;
    durationMs?: number;
  } | null;
  error: string | null;
  itemCounts: Partial<Record<ItemCategory, number>>;
  rules: string[];
}

export interface VerificationItem {
  ref: string;
  code: string;
  category: ItemCategory;
  metrics: VerificationMetric[];
  diffs?: Record<string, [unknown, unknown]>;
  kind: 'commit' | 'pull_request' | 'issue' | 'jira_account';
}

export type VerificationSource =
  | { kind: 'commit'; ref: string; status: string; commit: Record<string, unknown> | null }
  | { kind: 'pull_request'; ref: string; pullRequest: Record<string, unknown> | null }
  | { kind: 'issue'; ref: string; issue: Record<string, unknown> | null }
  | { kind: 'jira_account'; ref: string; note: string };

const BASE = '/api/dashboards/sprint-health/verifications';
const RUNS_KEY = 'sprint-verification-runs';

export const isActive = (run: Pick<VerificationRun, 'status'>) =>
  run.status === 'queued' || run.status === 'running';

/** Past runs for a sprint and scope, newest first; polls while one is active. */
export function useVerificationRuns(sprint: string | null, projects: string[]) {
  const scope = projects.join(',');
  return useQuery({
    queryKey: [RUNS_KEY, sprint, scope],
    enabled: Boolean(sprint),
    queryFn: () =>
      api.get<{ runs: VerificationRun[] }>(
        `${BASE}?sprint=${encodeURIComponent(sprint ?? '')}&projects=${encodeURIComponent(scope)}`,
      ),
    refetchInterval: (query) =>
      query.state.data?.runs.some(isActive) ? 10_000 : false,
  });
}

export function useStartVerification() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { sprint: string; projects: string[] }) =>
      api.post<{ id: string }>(BASE, body),
    // Returned, so the mutation stays pending until the list has the new run.
    onSettled: () => queryClient.invalidateQueries({ queryKey: [RUNS_KEY] }),
  });
}

/** One category's items, 50 a page, read only when its group is opened. */
export function useVerificationItems(
  runId: string,
  category: ItemCategory,
  offset: number,
  enabled: boolean,
) {
  return useQuery({
    queryKey: [RUNS_KEY, runId, 'items', category, offset],
    enabled,
    staleTime: Infinity,
    queryFn: () =>
      api.get<{ items: VerificationItem[]; total: number; nextOffset: number | null }>(
        `${BASE}/${runId}/items?category=${category}&offset=${offset}`,
      ),
  });
}

/** One record read live from Jira or GitHub; audited by the server before it reads. */
export function useVerificationSource(runId: string, ref: string, enabled: boolean) {
  return useQuery({
    queryKey: [RUNS_KEY, runId, 'source', ref],
    enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: () =>
      api.get<VerificationSource>(
        `${BASE}/${runId}/source?ref=${encodeURIComponent(ref)}`,
      ),
  });
}
