import type { MetricBasis, RunStatus, VerificationMetric } from './verification-api';

/** What "of N assigned" covers; reads on from “Assigned” is … */
export const ASSIGNED_MEANING =
  'people assigned a Sub-task or Bug in this sprint, including ones carried over from an earlier sprint and still open during this one. Stories, tasks and epics don’t count.';

/**
 * What each Code Commit Activity title means, in plain words — shown on the
 * Board's tiles and beside the same metrics in the verification results, so the
 * two cannot explain one number differently. The rules themselves are
 * METRICS.md `sprint_commit_activity`; change this copy when they change.
 */
export function metricHelp(
  metric: VerificationMetric,
  population?: 'people_list' | 'everyone',
): string {
  const who =
    population === 'people_list'
      ? ' Only people on Sprint Health’s People list are counted.'
      : population === 'everyone'
        ? ' Everyone is counted, because the People list is empty.'
        : ' When the People list has entries, only the people on it are counted.';
  switch (metric) {
    case 'committers':
      return `People with at least one commit linked to this sprint’s tickets. A merge commit counts here as having committed. Bots are left out.${who}`;
    case 'assignees':
      return `P${ASSIGNED_MEANING.slice(1)}${who}`;
    case 'commits':
      return 'Commits made during the sprint that belong to one of its tickets. The ticket in the branch name decides; the commit message is used only when the branch names no ticket. A key counts however it is written, such as act-123. Merge commits are not counted. The daily average includes weekends.';
    case 'prsRaised':
      return 'Pull requests opened during the sprint whose title or branch names one of its tickets. Each is counted once: open (still in progress), merged (accepted), or closed without merging (abandoned or rejected).';
    case 'prsReviewed':
      return 'Of the PRs raised, how many have at least one review. Any review counts: approval, change request or comment, including from bots.';
    case 'firstReview':
      return 'Average time from a PR being opened to its first review, in clock hours, so nights and weekends count. PRs with no review yet are left out of the average. “Waiting” means still open, with no review, more than 24 hours after opening.';
  }
}

export const STATUS_HELP: Record<RunStatus, string> = {
  queued: 'Waiting for the background worker to start it.',
  running: 'Reading Jira and GitHub now.',
  match: 'No differences were found in what was compared. Changes waiting for the next sync are listed below but don’t change this result.',
  discrepancies:
    'At least one record is missing, extra or different. Changes made since the last sync are listed separately and are not counted as differences.',
  incomplete:
    'No confirmed differences, but part of Jira or GitHub could not be read or checked, so this is not a match.',
  failed: 'The run stopped before it could compare anything.',
};

export const BASIS_HELP: Record<MetricBasis, string> = {
  live: 'The sprint is still open, so both sides are compared as they are now.',
  reconstructed: 'The sprint is closed. The figure is rebuilt from dates on the original records.',
  current_only:
    'Jira only gives today’s value, not the value when the sprint closed, so the difference is not judged.',
};

/** Column headings of the Verification summary table. */
export const COLUMN_HELP = {
  sprintiq: 'The number the Sprint Health tile shows, recalculated when the run started.',
  source: 'The same number, worked out directly from Jira or GitHub.',
  difference: 'Jira/GitHub minus SprintIQ. “+3” means SprintIQ counts 3 fewer.',
  basis: 'Whether the comparison uses today’s data or rebuilds a closed sprint.',
  complete: '“Partly read” means some of Jira or GitHub could not be read, so its number may be too low.',
} as const;
