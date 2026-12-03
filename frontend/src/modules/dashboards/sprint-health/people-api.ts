import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../lib/api/client';
import type { PersonMatchStatus } from '../useInsights';

/** Mirrors backend `sprint-health-people.ts#ResolvedPerson`. */
export interface SprintHealthPerson {
  id: string;
  name: string;
  jiraAccountId: string | null;
  status: PersonMatchStatus;
  accountKeys: string[];
  /** Display names of the Jira accounts matched — to check the match by eye. */
  jiraNames: string[];
  developer: string | null;
  suppressed: 'excluded' | 'bot' | 'watchlist' | null;
  suggestions: { accountId: string; name: string }[];
}

export interface JiraAccountOption {
  accountId: string;
  name: string;
}

const PEOPLE = '/api/dashboards/sprint-health/people';
const PEOPLE_KEY = ['sprint-health-people'] as const;

/** Sprint Health's own people list (admin only), A–Z, each with its Jira match. */
export function useSprintHealthPeople() {
  return useQuery({
    queryKey: PEOPLE_KEY,
    queryFn: () =>
      api.get<{
        items: SprintHealthPerson[];
        count: number;
        computedAt: string;
      }>(PEOPLE),
  });
}

/** Every Jira account seen with an id — the choices for pinning. */
export function useJiraAccounts(enabled: boolean) {
  return useQuery({
    queryKey: ['sprint-health-people', 'jira-accounts'],
    enabled,
    staleTime: 5 * 60_000,
    queryFn: () =>
      api.get<{ accounts: JiraAccountOption[] }>(`${PEOPLE}/jira-accounts`),
  });
}

/**
 * Add / rename / pin / remove. Every change also invalidates Efforts, which
 * reads this list.
 */
export function usePeopleMutations() {
  const queryClient = useQueryClient();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: PEOPLE_KEY });
    void queryClient.invalidateQueries({ queryKey: ['sprint-efforts'] });
  };
  return {
    add: useMutation({
      mutationFn: (names: string[]) =>
        api.post<{
          added: number;
          restored: number;
          skipped: { name: string; reason: string }[];
        }>(PEOPLE, { names }),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: ({
        id,
        ...body
      }: {
        id: string;
        name?: string;
        jiraAccountId?: string | null;
      }) =>
        api.patch<{ id: string }>(`${PEOPLE}/${encodeURIComponent(id)}`, body),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      mutationFn: (id: string) =>
        api.delete<{ id: string }>(`${PEOPLE}/${encodeURIComponent(id)}`),
      onSuccess: invalidate,
    }),
  };
}
