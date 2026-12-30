import { timeAgo } from '../../../lib/utils';
import {
  isActive,
  type ItemCategory,
  type MetricBasis,
  type RunStatus,
  type SummaryRow,
  type VerificationItem,
  type VerificationMetric,
  type VerificationRun,
} from './verification-api';

/** Pure labels and links for sprint verification — tested without a DOM. */

export const METRIC_LABEL: Record<VerificationMetric, string> = {
  committers: 'Developers who committed',
  assignees: 'Assigned (Sub-tasks and Bugs)',
  commits: 'Commits',
  prsRaised: 'PRs raised',
  prsReviewed: 'PRs reviewed',
  firstReview: 'Avg time to first review (h)',
};

export const STATUS_LABEL: Record<RunStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  match: 'Matches',
  discrepancies: 'Discrepancies',
  incomplete: 'Incomplete',
  failed: 'Failed',
};

export const STATUS_TONE: Record<RunStatus, 'good' | 'bad' | 'warn' | 'neutral'> = {
  queued: 'neutral',
  running: 'neutral',
  match: 'good',
  discrepancies: 'bad',
  incomplete: 'warn',
  failed: 'bad',
};

export const BASIS_LABEL: Record<MetricBasis, string> = {
  live: 'Live',
  reconstructed: 'Reconstructed',
  current_only: 'Current only',
};

/** Ordered as the run ranks them: most actionable first. */
export const CATEGORY_ORDER: ItemCategory[] = [
  'missing_in_db',
  'only_in_db',
  'mismatched',
  'pending_sync',
  'unverifiable',
  'unmapped',
];

export const CATEGORY_LABEL: Record<ItemCategory, string> = {
  missing_in_db: 'In Jira/GitHub, not counted by SprintIQ',
  only_in_db: 'Counted by SprintIQ, not in Jira/GitHub',
  mismatched: 'In both, but different',
  pending_sync: 'Not collected yet (newer than the last sync)',
  unverifiable: 'Could not be checked',
  unmapped: 'People no identity maps to',
};

const CODE_LABEL: Record<string, string> = {
  not_collected: 'Commit on GitHub, never collected',
  held_not_linked: 'Stored, but SprintIQ did not link it',
  not_on_github: 'GitHub has no such commit',
  not_on_live_branch: 'Exists, but on no live branch (deleted or squashed)',
  link_differs: 'GitHub cannot say which ticket it belongs to',
  merge_status_differs: 'Merge status differs',
  committed_at_differs: 'Commit time differs',
  commit_pending_sync: 'Newer than the last sync',
  commit_unverifiable: 'Not checkable: that part of GitHub was not fully read',
  pr_not_collected: 'PR on GitHub, never collected',
  pr_stored_not_linked: 'PR stored, but its title or branch did not link it',
  pr_not_on_github: 'GitHub returned no such PR in the window',
  pr_title_or_branch_differs: 'GitHub’s title or branch no longer names the ticket',
  pr_pending_sync: 'Newer than the last sync',
  pr_change_pending: 'Changed on GitHub since the last sync',
  pr_repo_not_collected: 'SprintIQ no longer collects this repository, so it was not read',
  pr_unverifiable: 'Not checkable: that part of GitHub was not fully read',
  state_differs: 'Open/merged/closed differs',
  opened_at_differs: 'Created time differs',
  review_not_collected: 'Reviewed on GitHub, no review collected',
  review_not_on_github: 'Review collected, none on GitHub',
  first_review_differs: 'First review time differs',
  committer_missing: 'Committer GitHub shows, SprintIQ does not count',
  committer_extra: 'Committer SprintIQ counts, GitHub does not show',
  committer_pending_sync: 'New committer, only through commits newer than the last sync',
  committer_unverifiable: 'Committer known only from commits that could not be checked',
  assignee_missing: 'Assignee Jira shows, SprintIQ does not count',
  assignee_extra: 'Assignee SprintIQ counts, Jira does not show',
  assignee_pending_sync: 'Assignee changed in Jira since the last sync',
  assignee_unverifiable: 'Assignee known only from issues that could not be checked',
  issue_pending_sync: 'Changed in Jira since the last sync',
  issue_not_collected: 'Jira issue never collected',
  carried_over_unlinked: 'Carried over, but stored with no link to this sprint',
  issue_not_in_jira_sprint: 'Jira no longer has it in this sprint',
  assignee_differs: 'Assignee differs',
  type_differs: 'Issue type differs',
  issue_unverifiable: 'Not checkable: Jira was not fully read',
  github_unmapped: 'Commit author no developer identity maps to',
  jira_unmapped: 'Jira account no developer is mapped to',
};

export const codeLabel = (code: string) => CODE_LABEL[code] ?? code;

/** "+3", "−2", "0", or "—" when either side is unknown or not judged. */
export function formatDelta(row: Pick<SummaryRow, 'delta'>): string {
  if (row.delta === null) return '—';
  if (row.delta === 0) return '0';
  return row.delta > 0 ? `+${row.delta}` : `−${Math.abs(row.delta)}`;
}

export const formatValue = (n: number | null) => (n === null ? '—' : String(n));

/** Where the record lives on its source, so a link works with no API budget left. */
export function sourceLink(
  item: Pick<VerificationItem, 'kind' | 'ref'>,
  jiraBase?: string,
): string | null {
  if (item.kind === 'commit') {
    const [repo, sha] = item.ref.split('@');
    return repo && sha ? `https://github.com/${repo}/commit/${sha}` : null;
  }
  if (item.kind === 'pull_request') {
    const at = item.ref.lastIndexOf('#');
    return `https://github.com/${item.ref.slice(0, at)}/pull/${item.ref.slice(at + 1)}`;
  }
  if (item.kind === 'issue' && jiraBase) {
    return `${jiraBase.replace(/\/$/, '')}/browse/${item.ref}`;
  }
  return null;
}

/** A short ref for a table cell: `repo@abc1234`, `repo#12`, `ACT-12`. */
export function shortRef(item: Pick<VerificationItem, 'kind' | 'ref'>): string {
  if (item.kind === 'commit') {
    const [repo, sha] = item.ref.split('@');
    return `${repo}@${sha.slice(0, 7)}`;
  }
  if (item.kind === 'jira_account') return 'Jira account';
  return item.ref;
}

/** "N values differ: field SprintIQ x · source y". */
export function formatDiffs(diffs: VerificationItem['diffs']): string[] {
  return Object.entries(diffs ?? {}).map(
    ([field, [sq, src]]) => `${field}: SprintIQ ${String(sq)} · source ${String(src)}`,
  );
}

/**
 * What the board's Verify button says. Derived only from the stored runs, so
 * it reads the same after a page change, a reload or in another browser. It
 * never says how a run went: a result on the board needs a new decision
 * (ADR-0017).
 */
export function verifyControl(
  runs: Pick<VerificationRun, 'status' | 'requestedAt' | 'startedAt' | 'finishedAt'>[],
): { label: string; running: boolean; note: string | null } {
  const active = runs.find(isActive);
  if (active) {
    const stage =
      active.status === 'queued'
        ? 'Waiting to start'
        : `Reading Jira and GitHub, started ${timeAgo(active.startedAt ?? active.requestedAt)}`;
    return {
      label: 'Verifying…',
      running: true,
      note: `${stage}. This usually takes 5–15 minutes. You can leave this page.`,
    };
  }
  const last = runs[0];
  return {
    label: 'Verify',
    running: false,
    note: last ? `Last run ${timeAgo(last.finishedAt ?? last.requestedAt)}` : null,
  };
}
