/**
 * Canonical domain event type identifiers (source-agnostic). Collectors emit
 * these regardless of which source produced them; downstream contexts subscribe
 * by type. See docs/api/README.md §6.
 */
export const EventTypes = {
  CODE_PR_OPENED: 'code.pull_request.opened',
  CODE_PR_UPDATED: 'code.pull_request.updated',
  CODE_PR_MERGED: 'code.pull_request.merged',
  CODE_PR_CLOSED: 'code.pull_request.closed',
  CODE_COMMIT_PUSHED: 'code.commit.pushed',
  CODE_PUSH_OBSERVED: 'code.push.observed',
  /** A commit was found on a branch (branch tracking, ingest mode only). */
  CODE_COMMIT_BRANCH_OBSERVED: 'code.commit.branch_observed',
  /** A repository lifecycle entry from the org audit log (ADR-0016). */
  CODE_REPO_LIFECYCLE: 'code.repo.lifecycle',
  // Copilot usage metrics (ADR-0012), from GitHub's org usage-metrics reports.
  CODE_COPILOT_USAGE_REPORTED: 'code.copilot.usage.reported',
  CODE_COPILOT_REPORT_DAY_COLLECTED: 'code.copilot.report_day.collected',
  CODE_COPILOT_SEATS_OBSERVED: 'code.copilot.seats.observed',
  PLANNING_STORY_CREATED: 'planning.issue.created',
  PLANNING_STORY_UPDATED: 'planning.issue.updated',
  PLANNING_VERSION_UPSERTED: 'planning.version.upserted',
  /** An issue's worklog set as read from Jira (ADR-0014, Sprint Health Efforts). */
  PLANNING_WORKLOGS_OBSERVED: 'planning.issue.worklogs',
} as const;

export const CODE_PR_EVENT_TYPES: string[] = [
  EventTypes.CODE_PR_OPENED,
  EventTypes.CODE_PR_UPDATED,
  EventTypes.CODE_PR_MERGED,
  EventTypes.CODE_PR_CLOSED,
];

export const PLANNING_STORY_EVENT_TYPES: string[] = [
  EventTypes.PLANNING_STORY_CREATED,
  EventTypes.PLANNING_STORY_UPDATED,
];

export const PLANNING_VERSION_EVENT_TYPES: string[] = [
  EventTypes.PLANNING_VERSION_UPSERTED,
];

export const PLANNING_WORKLOG_EVENT_TYPES: string[] = [
  EventTypes.PLANNING_WORKLOGS_OBSERVED,
];
