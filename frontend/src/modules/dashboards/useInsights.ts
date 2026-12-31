import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { api } from '../../lib/api/client';
import type { Scope } from '../../lib/scope';
import { useAuthStore } from '../../lib/stores/auth-store';
import { rangeParams, type ActivityRange } from './activity-range';
import type { DeveloperRoleValue } from './developer-role';
import type { TrendMonth } from './monthly-trend';
import type { DeveloperBranchRow } from './developer-activity/BranchesSection';
import type { DeveloperTicketRow } from './developer-activity/TicketsSection';
import type { AuditRouteFreshness } from './audit-lag';

// ---- Response types (mirror backend insights.service.ts) -------------------

export interface DashboardAssignment {
  key: string;
  title: string;
  path: string;
  description: string;
  /**
   * Subsections rendered as nested nav under this entry. Optional: an API
   * deployed before the Developer Activity section existed sends no such
   * field, and the nav must render exactly as it did then.
   */
  children?: {
    key: string;
    title: string;
    path: string;
    description: string;
  }[];
  /**
   * `'later'` puts the entry in the sidebar's collapsed Later group. Optional:
   * an API that predates it sends none, and every entry is then primary.
   */
  group?: 'later';
}

export interface LinkedPr {
  ref: string;
  state: string | null;
}

export interface WorkItemView {
  key: string;
  title: string;
  type: string;
  status: string;
  done: boolean;
  storyPoints: number | null;
  assigneeName: string | null;
  epicKey: string | null;
  parentKey: string | null;
  sprintExternalId: string | null;
  releases: string[];
  resolvedAt: string | null;
  linkedPrs: LinkedPr[];
}

export interface SprintSummary {
  externalId: string;
  name: string;
  state: string;
  projectKey: string;
  startAt: string | null;
  endAt: string | null;
}

export type SprintPace = 'on-track' | 'at-risk' | 'behind' | 'unknown';

export interface SprintHealthView {
  sprint: SprintSummary;
  /**
   * The projects these figures cover — the card's label, not
   * `sprint.projectKey` (the first project Jira saw in a sprint shared by
   * many). Optional: an older API omits it.
   */
  projects?: string[];
  committedPoints: number;
  completedPoints: number;
  completionPct: number | null;
  /** How far through its OWN window the sprint is — normalizes cadences. */
  elapsedPct: number | null;
  pace: SprintPace;
  itemsTotal: number;
  itemsDone: number;
  unestimatedItems: number;
  itemsWithCode: number;
  codeLinkagePct: number | null;
  daysRemaining: number | null;
  byType: { type: string; total: number; done: number }[];
}

export interface SprintRiskView {
  sprint: SprintSummary;
  openWithoutCode: WorkItemView[];
  openBugs: number;
  unestimatedOpen: number;
  atRiskPoints: number;
}

export interface VelocityRow {
  sprint: SprintSummary;
  committedPoints: number;
  completedPoints: number;
  itemsTotal: number;
  itemsDone: number;
  /** Items with no estimate — invisible to both points figures. */
  unestimatedItems: number;
  estimateCoveragePct: number | null;
  /** Still running: partial by definition, never averaged in. */
  inProgress: boolean;
  elapsedPct: number | null;
  /** Closed before the collection floor — only partly collected, never averaged. */
  beyondHorizon?: boolean;
}

/** Velocity for one project — the only scope at which it's comparable. */
export interface ProjectVelocity {
  projectKey: string;
  /** Current → past; the running sprint first. */
  rows: VelocityRow[];
  avgCompletedPoints: number | null;
  avgCompletedItems: number | null;
  closedSprintsSampled: number;
  /** Sprints shown but excluded from averages — they predate the collected data. */
  sprintsBeyondHorizon?: number;
  estimateCoveragePct: number | null;
  /** False when too little is estimated for points to describe the sprint. */
  pointsReliable: boolean;
}

export interface ForecastView {
  projectKey: string;
  sprintsSampled: number;
  avgVelocityPoints: number | null;
  remainingPoints: number;
  remainingItems: number;
  unestimatedItems: number;
  sprintsNeeded: number | null;
  projectedDate: string | null;
  assumedSprintDays: number;
  /** The same projection on item counts — the one that survives low estimate coverage. */
  avgVelocityItems: number | null;
  sprintsNeededByItems: number | null;
  projectedDateByItems: string | null;
  estimateCoveragePct: number | null;
  /** False when too little is estimated for the points projection to mean anything. */
  pointsReliable: boolean;
}

export interface ProductivityWeek {
  weekStart: string;
  itemsCompleted: number;
  pointsCompleted: number;
  prsMerged: number;
  locChanged: number;
}

export interface EfficiencyView {
  prCycle: { sampleSize: number; p50Hours: number | null; p85Hours: number | null };
  storyCycle: {
    sampleSize: number;
    p50Days: number | null;
    p85Days: number | null;
    /** Resolved items with no Jira creation date — lead time is unmeasurable for them. */
    excludedNoCreatedAt: number;
  };
  traceability: {
    storiesWithCodePct: number | null;
    prsWithStoryPct: number | null;
    storiesTotal: number;
    prsTotal: number;
  };
  /** Review Quality + pr_cycle_time sub-phases, from the collected review timeline. */
  review: {
    mergedWithReviewPct: number | null;
    mergedTotal: number;
    /** Merged PRs whose reviews aren't collected yet — excluded from the percentages. */
    excludedNoReviewData: number;
    timeToFirstReview: {
      sampleSize: number;
      p50Hours: number | null;
      p85Hours: number | null;
    };
    reviewTime: { sampleSize: number; p50Hours: number | null };
    mergeTime: { sampleSize: number; p50Hours: number | null };
    selfMergedPct: number | null;
    selfMergedCount: number;
    /** PRs where the merger is known — the self-merge denominator. */
    selfMergeSampleSize: number;
    reviewerCount: number;
    topReviewerSharePct: number | null;
    /** Automated reviews, excluded from every figure above. */
    botReviews: number;
    /** Merged PRs whose only review was a bot — reviewed on paper, not in practice. */
    botOnlyReviewedPrs: number;
    reviewDepth: { sampleSize: number; p50Comments: number | null };
    rubberStamp: {
      sampleSize: number;
      count: number;
      pct: number | null;
      sizeThreshold: number;
    };
  };
  computedAt: string;
}

/**
 * Flow metrics from the status-transition timeline. Distinct from
 * `EfficiencyView.storyCycle`, which measures resolved−(Jira) created (lead
 * time) and so counts backlog waiting as if it were work.
 */
export interface FlowMetricsView {
  cycleTime: {
    sampleSize: number;
    p50Days: number | null;
    p85Days: number | null;
    /** Completions inside the threshold — workflow click-through, not delivery. */
    excludedInstant: number;
    instantThresholdSeconds: number;
  };
  wip: {
    count: number;
    p50Days: number | null;
    p85Days: number | null;
    oldestDays: number | null;
  };
  aging: {
    thresholdDays: number;
    count: number;
    items: {
      externalKey: string;
      projectKey: string;
      status: string;
      daysInStatus: number;
    }[];
  };
  coverage: {
    itemsInScope: number;
    itemsWithHistory: number;
    coveragePct: number | null;
  };
  computedAt: string;
}

export interface SprintCatalogItem extends SprintSummary {}

export type ActivityWindow = 'day' | 'week' | 'month' | 'quarter' | 'year';

export interface ProjectActivityRow {
  projectKey: string;
  commits: number;
  locChanged: number;
  additions: number;
  deletions: number;
  activeRepos: number;
  topRepo: string | null;
  contributors: number;
  /**
   * Commits counted in the totals but attributable to no developer.
   * Optional: the frontend and backend deploy separately, so a build of this
   * app can be live against an API that predates the field. Absent means
   * "this API can't tell us", which must render as unknown — never as zero.
   */
  unattributedCommits?: number;
  /**
   * Commits that recorded no line changes (line stats not collected
   * yet, or commits that change no lines) — discloses when `locChanged` is partial. Optional for the same
   * reason as `unattributedCommits`; absent means unknown, never zero.
   */
  commitsWithoutLineChanges?: number;
  /** Merge commits left out of `commits` and the LOC fields (METRICS.md §0). Optional: an older API omits it — unknown, never zero. */
  mergeCommitsExcluded?: number;
  /** Per-day activity (sparse: only days with commits). */
  dailySeries: { date: string; commits: number; locChanged: number }[];
}

/**
 * How much of a window's commit volume can be attributed to a person at all.
 * GitHub resolves a commit's account only when its email is verified there, so
 * this is routinely below 100% and the boards must say so rather than let
 * "0 commits" read as "did nothing".
 */
export interface AttributionCoverage {
  commitsInScope: number;
  commitsAttributed: number;
  commitsUnattributed: number;
  coveragePct: number | null;
  unattributedIdentities: number;
}

export interface DeveloperActivityView {
  developer: string;
  totals: {
    commits: number;
    additions: number;
    deletions: number;
    locChanged: number;
    filesChanged: number;
    prsAuthored: number;
    /** Of those, the ones merged — what Delivery Explorer counts. Optional: see `identity`. */
    prsMerged?: number;
    activeRepos: number;
    /** Commits with no recorded line changes. Optional: an older API omits it — unknown, never zero. */
    commitsWithoutLineChanges?: number;
    /** Merge commits left out of `commits` and every LOC figure (METRICS.md §0). Optional: an older API omits it — unknown, never zero. */
    mergeCommitsExcluded?: number;
    /** Extra copies of commits held by more than one repository, counted once (METRICS.md §0). Optional: an older API omits it. */
    sharedCommitsCollapsed?: number;
  };
  /**
   * The source identities these figures were gathered under. Optional for the
   * same reason as `ProjectActivityRow.unattributedCommits` — this build can be
   * serving against an API deployed before identity resolution existed, and
   * dereferencing it unguarded took the whole board down.
   */
  identity?: {
    logins: string[];
    recoveredEmails: string[];
    inferred: boolean;
  };
  /** Projects of the tickets this person's commits reference — not of the repos they touched. */
  activeProjects: string[];
  /**
   * Known Jira items their commits in the window reference, by a key in the
   * commit message or the branch name; most recent commit first, capped.
   * Optional: an older API omits it — unknown, never "no tickets".
   */
  tickets?: DeveloperTicketRow[];
  /** All such tickets, beyond the cap on `tickets`. */
  ticketsTotal?: number;
  /** Authored commits in the window that reference no known ticket. */
  commitsWithoutTicket?: number;
  /**
   * Authored commits that also point at known tickets they are not credited
   * to (a later branch's, or a branch's their message overrides). Optional:
   * an older API omits it.
   */
  commitsWithTicketsNotCredited?: number;
  byRepo: {
    repo: string;
    commits: number;
    locChanged: number;
    lastCommitAt: string;
  }[];
  dailySeries: { date: string; commits: number; locChanged: number }[];
  /** Branches this person committed to in the window, merged or not (branch tracking). Optional: an older API omits it. */
  branches?: DeveloperBranchRow[];
  branchesTotal?: number;
  recentCommits: {
    sha: string;
    repo: string;
    message: string;
    authoredAt: string;
    committedAt: string;
    additions: number;
    deletions: number;
    /** A merge commit: listed for context, its lines are in no total. */
    isMerge?: boolean;
  }[];
  /**
   * Non-bot reviews this person submitted in the window. Optional for the same
   * frontend/backend-skew reason as `identity`: a build of this app can be
   * serving against an API deployed before the section existed.
   */
  prsReviewed?: number;
  assigneeCoverage?: JiraAssigneeCoverage;
}

/**
 * Team-level daily commit log: who committed each day, with counts. Activity
 * context, not a ranking — developers arrive alphabetical per day; the
 * count-sort is an explicit toggle in the section, never the default.
 */
export interface DailyDeveloperActivityView {
  /** Newest day first. */
  days: {
    date: string;
    totalCommits: number;
    developers: { developer: string; displayName: string; commits: number }[];
    /** Commits matching no known identity — disclosed, never dropped. */
    unattributedCommits: number;
  }[];
  totals: { commits: number; activeDevelopers: number };
  /** The read hit its ceiling — figures under-report the window and say so. */
  truncated: boolean;
  /**
   * Days the server actually measured, which is not always what was asked for
   * — an unrecognised window falls back to 30 so a frontend can ship ahead of
   * its backend. Optional because an older backend won't send it. Render the
   * interval from this, not from the selected window, or a skewed deploy
   * labels 30 days of data with a 90-day heading.
   */
  windowDays?: number;
}

// ---- Hooks ------------------------------------------------------------------

function scopeParams(scope: Scope, from?: string): URLSearchParams {
  const params = new URLSearchParams();
  if (scope.projects.length > 0) params.set('projects', scope.projects.join(','));
  if (scope.repos.length > 0) params.set('repos', scope.repos.join(','));
  if (from) params.set('from', from);
  return params;
}

/**
 * How current the collected data is (METRICS.md §9). Deliberately separate
 * from each view's `computedAt`, which only says when the QUERY ran — with
 * polling on a 4-hour default interval, "computed just now" over four-hour-old
 * facts is the misreading this exists to prevent.
 */
export interface FreshnessView {
  /**
   * The audit-log route's lag (2026-10-19). Optional: an older API omits it,
   * and null means the route's state could not be read — neither is "on time".
   */
  auditRoute?: AuditRouteFreshness | null;
  /**
   * Source time everything on screen is COMPLETE through — the real bound.
   * Null while any connection is still backfilling (`incomplete`).
   */
  collectedThroughAt: string | null;
  /**
   * Oldest point collected back to. A board's window `[from, now]` is complete
   * iff `collectedBackTo <= from` — which is how a "last 7 days" board can be
   * complete while a 12-month backfill is still walking.
   */
  collectedBackTo: string | null;
  behindSeconds: number | null;
  /** Active connections still backfilling — complete through nothing yet. */
  incomplete: number;
  /**
   * Oldest time we last REACHED a source. Not a completeness measure: a
   * connection can poll every 5 minutes while far behind in its backfill.
   * Kept to distinguish "running and behind" from "stopped".
   */
  lastSyncAt: string | null;
  staleSeconds: number | null;
  neverSynced: number;
  failing: { sourceSystem: string; name: string; error: string }[];
  sources: {
    sourceSystem: string;
    lastSyncAt: string | null;
    collectedThroughAt: string | null;
  }[];
}

export function useFreshness() {
  return useQuery({
    queryKey: ['freshness'],
    queryFn: () => api.get<FreshnessView>('/api/dashboards/freshness'),
    // Re-checked on an interval: staleness grows on its own, without any
    // user action to invalidate the cache.
    staleTime: 60_000,
    refetchInterval: 60_000,
  });
}

export function useAssignments() {
  return useQuery({
    queryKey: ['assignments'],
    queryFn: () =>
      api.get<{ dashboards: DashboardAssignment[] }>(
        '/api/dashboards/assignments',
      ),
    staleTime: 5 * 60_000,
  });
}

/**
 * Sprints for the picker.
 *
 * `states` defaults to active + closed. An unstarted sprint has no dates, no
 * transitions and nothing delivered, so every figure the sprint boards compute
 * is empty for it — listing it alongside real sprints only invites picking one
 * and seeing a blank board.
 */
export function useSprintCatalog(projects: string[], states = 'active,closed') {
  const params = new URLSearchParams();
  if (projects.length > 0) params.set('projects', projects.join(','));
  if (states) params.set('state', states);
  return useQuery({
    queryKey: ['catalog', 'sprints', projects.join(','), states],
    queryFn: () =>
      api.get<{ items: SprintCatalogItem[] }>(`/api/catalog/sprints?${params}`),
    staleTime: 60_000,
  });
}

/**
 * A sprint Jira still labels active whose end date is long past. Reported
 * separately from the live ones: it is 100% elapsed by definition, so ranking
 * it by pace always floats it above the sprint that actually needs attention.
 */
export interface StaleSprint {
  sprint: SprintSummary;
  daysPastEnd: number;
}

/** All concurrent active sprints in scope (one per project lifecycle). */
export function useActiveSprintsHealth(projects: string[]) {
  const params = new URLSearchParams();
  if (projects.length > 0) params.set('projects', projects.join(','));
  return useQuery({
    queryKey: ['sprint-health-active', projects.join(',')],
    queryFn: () =>
      api.get<{
        rows: SprintHealthView[];
        stale?: StaleSprint[];
        staleGraceDays?: number;
        /** No project selected: the API computed nothing and wants one. */
        projectRequired?: boolean;
        computedAt: string;
      }>(`/api/dashboards/sprint-health/active?${params}`),
    // A shared monthly sprint pooled across every project answers no one's
    // question, so nothing is asked for until a project is picked.
    enabled: projects.length > 0,
  });
}

// ---- Sprint Health detail (mirror backend sprint-health-detail.service.ts) --

export interface CommitActivityView {
  committers: number;
  assignees: number;
  commits: number;
  /** Merge commits left out of `commits` (METRICS.md §0). Optional: an older API omits it — unknown, never zero. */
  mergeCommitsExcluded?: number;
  commitsPerDay: number | null;
  prsRaised: number;
  prsOpen: number;
  prsMerged: number;
  /** Closed without merging. Optional: an older API omits it. */
  prsClosed?: number;
  prsReviewed: number;
  reviewedPct: number | null;
  avgHoursToFirstReview: number | null;
  /** Open PRs with no review, opened over 24 hours ago. */
  prsWaitingOver24h: number;
  /** Who the people counts cover. Optional: an older API omits it. */
  population?: 'people_list' | 'everyone';
  /** How the People list shaped the people counts; null while the list is empty. */
  roster?: CommitActivityRoster | null;
  /** Carried-over Sub-tasks and Bugs counted among the assigned. */
  carriedOverAssigned?: number;
  /** Stored copies of the same PR folded into one. */
  prCopiesCollapsed?: number;
  /** How the commits were linked to the sprint. Optional: an older API sends `repos` instead. */
  linkage?: SprintCommitLinkage;
}

/** Backend `CommitActivityRoster`: counts only, never names. */
export interface CommitActivityRoster {
  listed: number;
  counted: number;
  gaps: number;
  suppressed: number;
  withoutGithub: number;
  committersOffList: number;
  assigneesOffList: number;
}

/**
 * Commits belong to the sprint when the branch they were first seen on names
 * one of its tickets — or, when that branch names none, their message does
 * (backend `SprintCommitLinkage`). Every count is authored commits in the
 * sprint's window, each SHA once.
 */
export interface SprintCommitLinkage {
  sprintTickets: number;
  linkedCommits: number;
  /** Linked by message because the branch named no ticket. */
  linkedViaMessage?: number;
  /** Message named a sprint ticket, branch another ticket: not linked. */
  setAsideByBranch?: number;
  otherTicketCommits: number;
  noTicketCommits: number;
  reposTouched: string[];
  truncated: boolean;
}

/** Jira's three board columns, from the status category (not the name). */
export type JiraStatusBucket = 'todo' | 'in-progress' | 'done';

/** A ticket's code progress, from GitHub alone. */
export type CodeState = 'merged' | 'in-review' | 'committed' | 'none';

/**
 * Jira and GitHub disagreeing about one ticket. GitHub is the source for code
 * facts and Jira for workflow; neither overrides the other's figure.
 */
export type SourceClash = 'github-ahead' | 'jira-ahead';

export interface SprintTicketRow {
  key: string;
  title: string;
  type: string;
  status: string;
  bucket: JiraStatusBucket;
  storyPoints: number | null;
  assigneeName: string | null;
  epicKey: string | null;
  subtasks: { total: number; done: number };
  code: {
    state: CodeState;
    prs: { ref: string; state: string; mergedAt: string | null }[];
    commits: number;
    lastCommitAt: string | null;
  };
  clash: SourceClash | null;
  /** Optional: an older API omits it. */
  gaps?: DataGapKind[];
}

/**
 * One way Jira lags or misses the GitHub work on the same tickets (backend
 * `DataGapKind`); `GAP_COPY` in sprint-health/gap-copy.ts says what each
 * means and the step that fixes it.
 */
export type DataGapKind =
  | 'progress-not-marked'
  | 'jira-not-updated'
  | 'in-qa'
  | 'done-before-merge'
  | 'unassigned-with-code'
  | 'no-code-linked'
  | 'ticket-not-in-sprint'
  | 'ticket-in-other-sprint'
  | 'ticket-not-logged'
  | 'commits-not-tagged';

export interface DataGapFinding {
  kind: DataGapKind;
  severity: 'action' | 'info';
  count: number;
  commits: number | null;
  sample: string[];
}

/** Backend `SprintWorkBreakdownView` — the sprint's Jira structure beside GitHub. */
export interface SprintWorkBreakdownView {
  buckets: Record<JiraStatusBucket, { items: number; points: number }>;
  byType: { type: string; items: number; done: number }[];
  subtasks: { total: number; done: number };
  epics: {
    key: string | null;
    title: string | null;
    items: number;
    done: number;
    points: number;
  }[];
  code: Record<CodeState, number>;
  clashes: { githubAhead: number; jiraAhead: number };
  unestimated: number;
  unassigned: number;
  /** Optional: an older API omits it. */
  gaps?: DataGapFinding[];
  tickets: SprintTicketRow[];
}

export type ProductivityGrade = 'high' | 'medium' | 'low';

export interface ProductivityRow {
  developer: string;
  displayName: string;
  additions: number;
  deletions: number;
  ticketsWorked: number;
  commits: number;
  prsRaised: number;
  prsReviewed: number;
  /** `null` when there is nothing to rate. */
  grade: ProductivityGrade | null;
}

export interface ProductivityView {
  /** A–Z by display name. `null` for anyone but an admin (ADR-0018). */
  rows: ProductivityRow[] | null;
  highest: { additions: number } | null;
  lowest: { additions: number } | null;
  medianAdditions: number | null;
  /** The rule the rating is cut by — displayed with the table. */
  gradeRule: string;
  commitsWithUnknownMergeStatus: number;
  commitsWithoutLineChanges: number;
}

/** `quality/summary` (backend `sprint-quality.ts`). */
export interface QualitySummaryView {
  /** Gross: includes stories later rolled back or reopened. */
  storiesReleased: number;
  rolledBack: number;
  rolledBackPct: number | null;
  /** Stories in a released version with no date, so not placed in a sprint. */
  storiesInUndatedReleases: number;
  bugsByPriority: { priority: string; count: number }[];
  bugsLogged: number;
  /** Highest-priority bugs logged in the sprint and not yet done. */
  highestOpen: number;
  bugsPerStoryReleased: number | null;
  rule: string;
}

export interface CheckInDay {
  /** IST date key. */
  date: string;
  /** False for a day not reached yet — its counts are null, never 0. */
  counted: boolean;
}

/** A sub-task behind one number, and what that person changed that day. */
export interface CheckInTicket {
  key: string;
  title: string;
  /** In time order; `from` is null when Jira recorded no earlier status. */
  changes: { from: string | null; to: string }[];
}

export interface CheckInRow {
  /**
   * Stable row key: the canonical developer id, or the raw Jira login when
   * none is bridged. On the people list: the entry's developer when settled,
   * else `person:<entry id>`.
   */
  developer: string;
  /** On the people list, the name as it stands on the list. */
  displayName: string;
  /** Only with `population: 'people_list'` — how the entry matched Jira. */
  status?: PersonMatchStatus;
  /** Distinct sub-tasks moved, one per `CheckInsView.days`; null = not counted. */
  counts: (number | null)[];
  /** The sub-tasks each count is made of, same order as `counts`. */
  tickets: (CheckInTicket[] | null)[];
  /** Sum of the visible days; null for a people-list gap row (all counts null). */
  total: number | null;
}

/** One Sunday-to-Saturday week of Daily check-ins (backend `sprint-check-ins.ts`). */
export interface CheckInsView {
  /**
   * The page's days, one to seven: a Sunday-to-Saturday week cut to the
   * sprint and split where a month begins — never a day of another month.
   */
  days: CheckInDay[];
  /** Sorted by `total` descending. */
  rows: CheckInRow[];
  /**
   * `people_list`: the rows are Sprint Health → People (2026-12-17) — only those
   * assigned to, or who changed the status of, at least one of the selected
   * projects' sprint tickets in the sprint window (2026-12-21).
   * `everyone`: everyone who moved a sub-task — only while that list is empty.
   */
  population: 'people_list' | 'everyone';
  /** Present for `people_list`, `null` otherwise. */
  roster: {
    listed: number;
    shown: number;
    /** Listed names with no settled Jira account — not shown. */
    gaps: number;
    /** Settled listed people with no ticket in the selected projects — not shown. */
    notInvolved: number;
    suppressed: number;
  } | null;
  /** Status changes on the page's days by people not shown. */
  transitionsUncounted: number;
  /** The range the pages cover, already clamped into the sprint. */
  from: string;
  to: string;
  /** 1-based, clamped into `pageCount`. */
  page: number;
  pageCount: number;
  /** The sprint's own planned dates — what the date picker is limited to. */
  sprintFrom: string;
  sprintTo: string;
}

export interface RcStory {
  key: string;
  title: string;
  delivered: boolean;
}

export interface ReleaseCandidateView {
  name: string;
  externalId: string | null;
  plannedReleaseAt: string | null;
  actualReleaseAt: string | null;
  released: boolean;
  daysLate: number | null;
  storiesDelivered: number;
  storiesTotal: number;
  stories: RcStory[];
  bugsByPriority: { priority: string; count: number }[];
  bugSource: 'affects-version' | 'fix-version-fallback';
  /** Always `null` — test execution is not collected from any source. */
  testExecution: null;
}

/**
 * `&projects=A,B` when a scope is selected, and nothing at all when it is not.
 *
 * Empty must stay absent rather than `&projects=`: the server reads no scope
 * as "the whole sprint", which is the right answer for an unfiltered board —
 * these sprints really are cross-project.
 */
function projectsParam(projects: string[]): string {
  return projects.length > 0
    ? `&projects=${encodeURIComponent(projects.join(','))}`
    : '';
}

/**
 * The sprint detail, scoped to the projects selected on the board.
 *
 * The scope is part of the query key, not a filter applied after: a sprint
 * here can hold work from 25 projects, so the same sprint viewed under two
 * different project selections is two different answers.
 */
export function useSprintHealth(sprint: string | null, projects: string[] = []) {
  return useQuery({
    queryKey: ['sprint-health', sprint, projects.join(',')],
    queryFn: () =>
      api.get<
        SprintHealthView & {
          commitActivity: CommitActivityView | null;
          /** Missing from an older API; null when the sprint can't be resolved. */
          workBreakdown?: SprintWorkBreakdownView | null;
          computedAt: string;
        }
      >(
        `/api/dashboards/sprint-health?sprint=${sprint}` +
          projectsParam(projects),
      ),
    enabled: Boolean(sprint),
  });
}

/**
 * The highest/lowest contributor cards and, for admins, the rated developer
 * table. Every admin read is audit-logged, so it is not refetched merely
 * because the window regained focus. The role is part of the key so a table
 * cached for an admin is never served to whoever signs in next.
 */
export function useSprintProductivity(sprint: string, projects: string[]) {
  const isAdmin = useAuthStore((s) => s.user?.roles.includes('admin') ?? false);
  return useQuery({
    queryKey: ['sprint-productivity', sprint, projects.join(','), isAdmin],
    refetchOnWindowFocus: false,
    queryFn: () => {
      const params = new URLSearchParams({ sprintId: sprint });
      if (projects.length > 0) params.set('projectId', projects.join(','));
      return api.get<ProductivityView & { computedAt: string }>(
        `/api/team-activity/productivity?${params.toString()}`,
      );
    },
  });
}

/** Stories released, their rollbacks, and bugs logged in the sprint. */
export function useSprintQuality(sprint: string, projects: string[]) {
  return useQuery({
    queryKey: ['sprint-quality', sprint, projects.join(',')],
    queryFn: () => {
      const params = new URLSearchParams({ sprintId: sprint });
      if (projects.length > 0) params.set('projectId', projects.join(','));
      return api.get<QualitySummaryView & { computedAt: string }>(
        `/api/quality/summary?${params.toString()}`,
      );
    },
  });
}

/**
 * Sub-tasks moved per developer per day, one week a page. The server works
 * out the weeks; `range` narrows them within the sprint, null is all of it.
 */
export function useSprintCheckIns(
  sprint: string | null,
  projects: string[],
  range: { from: string; to: string } | null,
  page: number,
) {
  return useQuery({
    queryKey: ['sprint-check-ins', sprint, projects.join(','), range?.from, range?.to, page],
    enabled: Boolean(sprint),
    queryFn: () => {
      const params = new URLSearchParams({ sprintId: sprint ?? '', page: String(page) });
      if (projects.length > 0) params.set('projectId', projects.join(','));
      if (range) {
        params.set('from', range.from);
        params.set('to', range.to);
      }
      return api.get<CheckInsView & { computedAt: string }>(
        `/api/team-activity/check-ins?${params.toString()}`,
      );
    },
  });
}

/**
 * How a Sprint Health list entry matched Jira (backend
 * `sprint-health-people.ts#PersonMatchStatus`). Only `matched` and `pinned`
 * carry figures; every other status is a gap.
 */
export type PersonMatchStatus =
  | 'matched'
  | 'pinned'
  | 'unmatched'
  | 'ambiguous'
  | 'conflict'
  | 'pin_missing';

/** One person's row on Sprint Health → Efforts (ADR-0014, amended 2026-12-02). */
export interface EffortRow {
  /** The Sprint Health list entry's id. */
  id: string;
  /** The name as it stands on the list. */
  displayName: string;
  status: PersonMatchStatus;
  /** Seconds logged per day, one per `EffortsView.days`; `null` for a gap, never zeros. */
  effortSeconds: number[] | null;
}

/** Mirrors backend `sprint-efforts.ts#EffortsView`. */
export interface EffortsView {
  days: string[];
  /** A–Z by display name — never ordered by a figure. */
  rows: EffortRow[];
  /** The sprint's ELAPSED window as IST date keys — feeds `checkInPages`. */
  sprintFrom: string | null;
  sprintTo: string | null;
  /** The sprint's Jira name (2026-12-08; named in the CSV export). */
  sprintName?: string | null;
  /** The rule the figures are computed from — displayed with them (ADR-0014). */
  rule: string;
  roster: {
    /** Active entries on Sprint Health's people list. */
    listed: number;
    shown: number;
    /** Shown rows with no settled Jira account. */
    gaps: number;
    /** Bots, admin and Watchlist exclusions — counted, never named. */
    suppressed: number;
  };
  disclosures: {
    /**
     * Jira items anywhere in the tenant never collected with a complete
     * worklog set (any could hold uncounted hours). Since 2026-12-09 every
     * worklog on the window's days counts, so the sprint-item counts went.
     */
    itemsWithoutWorklogSnapshot: number;
  };
  computedAt: string;
}

/**
 * Sprint Health → Efforts' picker (admin only): every ongoing sprint in the
 * tenant, newest first. No project — Efforts follows people, not projects.
 */
export function useEffortsSprints() {
  return useQuery({
    queryKey: ['sprint-efforts-sprints'],
    queryFn: () =>
      api.get<{ sprints: SprintSummary[]; computedAt: string }>(
        '/api/dashboards/sprint-health/efforts/sprints',
      ),
  });
}

/**
 * Sprint Health → Efforts (admin only), across the whole sprint. Paged a week
 * at a time with `checkInPages`.
 */
export function useSprintEfforts(
  sprint: string | null,
  from: string | null,
  to: string | null,
) {
  return useQuery({
    queryKey: ['sprint-efforts', sprint, from, to],
    enabled: Boolean(sprint),
    queryFn: () =>
      api.get<EffortsView>(
        `/api/dashboards/sprint-health/efforts?sprint=${sprint}` +
          (from ? `&from=${from}` : '') +
          (to ? `&to=${to}` : ''),
      ),
  });
}

/** Per-release scope for the sprint: delivered stories, defect load. */
export function useSprintReleaseCandidates(
  sprint: string | null,
  projects: string[] = [],
) {
  return useQuery({
    queryKey: ['sprint-release-candidates', sprint, projects.join(',')],
    enabled: Boolean(sprint),
    queryFn: () =>
      api.get<{ rows: ReleaseCandidateView[]; computedAt: string }>(
        `/api/dashboards/sprint-health/release-candidates?sprint=${sprint}` +
          projectsParam(projects),
      ),
  });
}

/** Risk across all concurrent active sprints in scope, worst-first. */
export function useActiveSprintsRisk(projects: string[]) {
  const params = new URLSearchParams();
  if (projects.length > 0) params.set('projects', projects.join(','));
  return useQuery({
    queryKey: ['sprint-risk-active', projects.join(',')],
    queryFn: () =>
      api.get<{
        rows: SprintRiskView[];
        stale?: StaleSprint[];
        staleGraceDays?: number;
        computedAt: string;
      }>(`/api/dashboards/sprint-risk/active?${params}`),
  });
}

export function useSprintRisk(sprint: string | null) {
  return useQuery({
    queryKey: ['sprint-risk', sprint],
    queryFn: () =>
      api.get<SprintRiskView>(`/api/dashboards/sprint-risk?sprint=${sprint}`),
    enabled: Boolean(sprint),
  });
}

export function useVelocity(projects: string[]) {
  const params = new URLSearchParams();
  if (projects.length > 0) params.set('projects', projects.join(','));
  return useQuery({
    queryKey: ['velocity', projects.join(',')],
    queryFn: () =>
      api.get<{ groups: ProjectVelocity[]; computedAt: string }>(
        `/api/dashboards/velocity?${params}`,
      ),
  });
}

export function useForecast(projects: string[]) {
  const params = new URLSearchParams();
  if (projects.length > 0) params.set('projects', projects.join(','));
  return useQuery({
    queryKey: ['forecast', projects.join(',')],
    queryFn: () =>
      api.get<{ rows: ForecastView[]; computedAt: string }>(
        `/api/dashboards/forecast?${params}`,
      ),
  });
}

export function useProductivity(scope: Scope, from: string) {
  const params = scopeParams(scope, from);
  return useQuery({
    queryKey: ['productivity', params.toString()],
    queryFn: () =>
      api.get<{ weeks: ProductivityWeek[]; computedAt: string }>(
        `/api/dashboards/productivity?${params}`,
      ),
  });
}

export function useEfficiency(scope: Scope, from: string) {
  const params = scopeParams(scope, from);
  return useQuery({
    queryKey: ['efficiency', params.toString()],
    queryFn: () =>
      api.get<EfficiencyView>(`/api/dashboards/efficiency?${params}`),
  });
}

export function useFlowMetrics(projects: string[], agingDays = 7) {
  const params = new URLSearchParams();
  if (projects.length) params.set('projects', projects.join(','));
  params.set('agingDays', String(agingDays));
  return useQuery({
    queryKey: ['flow', params.toString()],
    queryFn: () => api.get<FlowMetricsView>(`/api/dashboards/flow?${params}`),
  });
}

export function useProjectActivity(window: ActivityWindow) {
  return useQuery({
    queryKey: ['project-activity', window],
    queryFn: () =>
      api.get<{
        window: string;
        rows: ProjectActivityRow[];
        attribution: AttributionCoverage;
        /** The commit read hit its ceiling — totals cover only part of the window. */
        truncated?: boolean;
        computedAt: string;
      }>(`/api/dashboards/project-activity?window=${window}`),
  });
}

/**
 * Canonical developers. `login` is the identity to query by; `displayName` is
 * what to show — they differ for people no GitHub account was matched to, who
 * the old login-only catalog could not list at all.
 */
export interface DeveloperCatalogItem {
  login: string;
  /** Optional: an API predating identity resolution returns `login` only. */
  displayName?: string;
  attributed?: boolean;
  /** Newest commit across all of this person's identities — drives auto-select. */
  lastActiveAt?: string | null;
}

/**
 * `trackedOnly` is for Engineering Activity, which shows tracked developers
 * only (2026-10-27). The Tracked Developers page's add search leaves it off:
 * it has to find people who are not tracked yet.
 */
export function useDeveloperCatalog(search: string, trackedOnly = false) {
  return useQuery({
    queryKey: ['catalog', 'developers', search, trackedOnly],
    queryFn: () => {
      const params = new URLSearchParams();
      if (search) params.set('search', search);
      if (trackedOnly) params.set('tracked', 'true');
      const qs = params.toString();
      return api.get<{ items: DeveloperCatalogItem[] }>(
        `/api/catalog/developers${qs ? `?${qs}` : ''}`,
      );
    },
    staleTime: 60_000,
  });
}

export function useDeveloperActivity(
  developer: string | null,
  range: ActivityRange,
) {
  const params = rangeParams(range);
  params.set('developer', developer ?? '');
  return useQuery({
    queryKey: ['developer-activity', params.toString()],
    queryFn: () =>
      api.get<DeveloperActivityView & { computedAt: string }>(
        `/api/dashboards/developer-activity?${params}`,
      ),
    enabled: Boolean(developer),
  });
}

export function useDailyDeveloperActivity(window: ActivityWindow) {
  return useQuery({
    queryKey: ['developer-activity-daily', window],
    queryFn: () =>
      api.get<DailyDeveloperActivityView & { computedAt: string }>(
        `/api/dashboards/developer-activity/daily?window=${window}`,
      ),
    staleTime: 60_000,
  });
}

// ---- Developer Activity section (DASHBOARDS.md §4.4) -----------------------

/**
 * How far the Jira↔GitHub assignee bridge reaches.
 *
 * Rendered wherever assignment is, and for the same reason `AttributionCoverage`
 * is rendered beside commit counts: an assignee the bridge never matched and a
 * developer with nothing assigned are the same absence on screen and opposite
 * findings in fact. A page that shows the second without the first is asserting
 * something it cannot support.
 */
export interface JiraAssigneeCoverage {
  /** Developers who committed in the window, automation excluded. */
  developersInWindow: number;
  /** Of those, the ones linked to a Jira account. */
  developersLinked: number;
  /**
   * developersLinked / developersInWindow — the figure to show.
   *
   * NOT the assignee-side ratio below. That one reads as "how well the bridge
   * works" and is nothing of the kind: most Jira assignees are QA, BA and
   * support staff who never commit, so it measures org composition. Showing it
   * as the trust signal understated the bridge by half on the reference tenant
   * (41% against a real 90%) and pointed remediation at the wrong problem.
   */
  coveragePct: number | null;
  /** Active committers with no Jira account — the actionable list. */
  unlinkedDevelopers: string[];
  /** Org context only. Never the headline. */
  assigneesObserved: number;
  assigneesMatched: number;
  assigneesUnmatched: number;
}

export interface ActivityDay {
  date: string;
  totalCommits: number;
  /**
   * Team changed LOC for the day (additions + deletions) and its parts, plus
   * how many commits recorded no line changes. Optional: an API deployed before
   * these fields existed omits them, and the chart then falls back to commits.
   */
  locChanged?: number;
  additions?: number;
  deletions?: number;
  commitsWithoutLineChanges?: number;
  /** Merge commits that day, left out of every figure above (METRICS.md §0). Optional: an older API omits it — unknown, never zero. */
  mergeCommitsExcluded?: number;
  developers: { developer: string; displayName: string; commits: number }[];
  unattributedCommits: number;
}

/** One person's tracked signals in the window. Context, never a score. */
export interface ActiveDeveloper {
  /** Canonical developer id — what `?developer=` resolves against. */
  developer: string;
  displayName: string;
  commits: number;
  prsOpened: number;
  prsMerged: number;
  /**
   * The admin-stated DEV/QA/OTH classification.
   *
   * `null` means nobody has classified them — which is NOT `OTH`, a person
   * deciding "none of these". `undefined` means this API predates the field
   * and cannot tell us. All three render as `—`, but only `null` is a
   * statement the server actually made.
   */
  role?: DeveloperRoleValue | null;
  /**
   * Changed LOC (`additions + deletions`) across their attributed commits.
   *
   * Optional for the same frontend/backend-skew reason as
   * `ProjectActivityRow.unattributedCommits`: this build can be serving against
   * an API deployed before the column existed. Absent means "this API cannot
   * tell us" and must render as unknown — never as `0`, which would assert the
   * person changed no lines.
   */
  locChanged?: number;
  additions?: number;
  deletions?: number;
  /** Merge commits they made — NOT in `commits` or the LOC fields (METRICS.md §0). Optional: an older API omits it — unknown, never zero. */
  mergeCommits?: number;
  /**
   * Copilot usage in the window (ADR-0012). `null` when the tenant has never
   * collected a Copilot report; `undefined` when this API predates the field.
   * Either way the column isn't shown — neither is "no usage".
   */
  copilot?: DeveloperCopilot | null;
}

/** One person's Copilot usage over the window — context, never an ordering. */
export interface DeveloperCopilot {
  status: 'active' | 'seat_unused' | 'no_seat' | 'no_activity';
  activeDays: number;
  linesAdded: number;
}

/** Freshness of the roster's Copilot column. */
export interface CopilotCoverage {
  collected: boolean;
  /** Newest UTC report day held — GitHub publishes ~2 days after a day closes. */
  coveredThrough: string | null;
  reportDaysInWindow: number;
  /** Organisations with a collected report; absent on an older API. */
  orgs?: string[];
}

export interface DeveloperOverviewView {
  totals: {
    /** Authored commits; merges excluded (METRICS.md §0) on an API that sends `mergeCommitsExcluded`. */
    commits: number;
    /** Merge commits left out of `commits` and every LOC figure. Optional: an older API omits it — unknown, never zero. */
    mergeCommitsExcluded?: number;
    /** Extra copies of commits held by more than one repository, counted once (METRICS.md §0). Optional: an older API omits it. */
    sharedCommitsCollapsed?: number;
    /** Tracked developers with a signal (2026-10-27); everyone with one when nobody is tracked. */
    developersWithSignal: number;
    /** Active entries on the Tracked Developers list; null when it is empty. Absent from an older API. */
    trackedDevelopers?: number | null;
    /** Every identity ever seen, bots included. No longer displayed. */
    developersKnown: number;
    prsOpened: number;
    prsMerged: number;
    /** Null when the bridge matched nobody — never render null as zero. */
    committingWithoutAssignedWork: number | null;
  };
  /**
   * Everyone with a signal in the window, alphabetical from the API. Exactly
   * the set `totals.developersWithSignal` counts, so the roster and the tile
   * cannot disagree about the same window.
   */
  activeDevelopers: ActiveDeveloper[];
  /** Absent from an API that predates the Copilot column. */
  copilot?: CopilotCoverage;
  days: ActivityDay[];
  attribution: {
    commitsInScope: number;
    commitsUnattributed: number;
    coveragePct: number | null;
    unattributedIdentities: number;
  };
  assigneeCoverage: JiraAssigneeCoverage;
  truncated: boolean;
  windowDays: number;
  computedAt: string;
}

/**
 * Twelve months of commit and changed-LOC volume, oldest first.
 *
 * `collected` is the field that matters: a month the backfill never reached
 * reports zero, and a chart that plots that zero says nobody committed. The
 * figures on an uncollected month are a floor, not a measurement.
 */
export interface MonthlyTrendView {
  months: TrendMonth[];
  /** How deep collection reaches. Null means the depth is not yet known. */
  collectedBackTo: string | null;
  computedAt: string;
}

export type SignalType = 'commit' | 'pr_opened' | 'pr_merged' | 'pr_reviewed';
export type WatchlistBucket = 'active' | 'quiet' | 'no_signal';

export interface WatchlistDeveloper {
  developer: string;
  displayName: string;
  projects: string[];
  lastSignal: { type: SignalType; at: string } | null;
  bucket: WatchlistBucket;
  /** Admin-stated DEV/QA/OTH; `null` = unclassified, which is not `OTH`. */
  role?: DeveloperRoleValue | null;
  /** `null` = the bridge never matched them. Not the same as "nothing assigned". */
  hasAssignedWork: boolean | null;
  assignedOpenItems?: number;
}

/** A possible identity match, shown for a person to read — never applied. */
export interface MatchSuggestion {
  candidate: string;
  candidateName: string;
  /** `token_subset` is stronger evidence than `substring`. */
  basis: 'token_subset' | 'substring';
}

export interface WatchlistView {
  developers: WatchlistDeveloper[];
  counts: Record<WatchlistBucket, number>;
  committingWithoutAssignedWork: WatchlistDeveloper[];
  excluded: {
    developer: string;
    displayName: string;
    reason: string;
    expiresAt: string;
  }[];
  /**
   * Committers nothing linked automatically, each with the names that might be
   * them. Optional: an API deployed before this shipped sends no such field.
   */
  unlinked?: {
    developer: string;
    displayName: string;
    suggestions: MatchSuggestion[];
  }[];
  /**
   * Accounts GitHub anonymized on deprovision. Reported but never bucketed —
   * "no tracked activity" against a decommissioned account would invite
   * someone to go check on a person who has left.
   */
  inactiveAccounts?: {
    developer: string;
    prsAuthored: number;
    lastSignal: { type: SignalType; at: string } | null;
  }[];
  assigneeCoverage: JiraAssigneeCoverage;
  thresholds: {
    activeWithinWorkingDays: number;
    quietWithinWorkingDays: number;
  };
  windowDays: number;
  computedAt: string;
}

export interface WaitingPr {
  ref: string;
  repo: string;
  number: string;
  title: string;
  /** The GitHub login, as collected. */
  author: string | null;
  /** Canonical developer id — what links to the Developer page use. */
  authorDeveloper: string | null;
  authorDisplayName: string | null;
  projects: string[];
  additions: number;
  deletions: number;
  openedAt: string;
  waitingHours: number;
  neverReviewed: boolean;
}

export interface PrStatusView {
  totals: {
    /** Open PRs by people; automation-authored ones are `botAuthored`. */
    open: number;
    waitingOverThreshold: number;
    neverReviewed: number;
    /** Of `neverReviewed`, PRs only a bot has reviewed. */
    botReviewedOnly: number;
    reviewsGiven: number;
    botReviews: number;
    selfReviews: number;
    botAuthored: number;
  };
  /** The queue figures over tracked developers' PRs; null while nobody is tracked. */
  tracked: {
    open: number;
    waitingOverThreshold: number;
    neverReviewed: number;
  } | null;
  waiting: WaitingPr[];
  /** Rows before the table's cap. */
  waitingTotal: number;
  reviewLoad: {
    developer: string;
    displayName: string;
    prsRaised: number;
    prsReviewed: number;
    oldestWaitingHours: number | null;
  }[];
  /** Open PRs whose review timeline was never fetched — not "unreviewed". */
  excludedNoReviewData: number;
  excludedNoOpenedDate: number;
  /** Open PRs by people opened outside the range — what a wider range adds. */
  openOutsideRange: number;
  /** When the stalest review timeline among open PRs was fetched. */
  reviewsFetchedOldestAt: string | null;
  thresholdHours: number;
  windowDays: number;
  computedAt: string;
}

export function useDeveloperOverview(range: ActivityRange) {
  const params = rangeParams(range);
  return useQuery({
    queryKey: ['developer-activity-overview', params.toString()],
    queryFn: () =>
      api.get<DeveloperOverviewView>(
        `/api/dashboards/developer-activity/overview?${params}`,
      ),
    staleTime: 60_000,
  });
}

/**
 * Commit and changed-LOC volume per month for the last year.
 *
 * Takes no range: the trend is a fixed 12 months, deliberately independent of
 * the section's window selector, so it can be compared against itself between
 * visits. `staleTime` is an hour rather than the minute the windowed views use
 * — a monthly bucket does not move at the pace a day's does.
 */
export function useMonthlyTrend() {
  return useQuery({
    queryKey: ['developer-activity-monthly-trend'],
    queryFn: () =>
      api.get<MonthlyTrendView>(
        '/api/dashboards/developer-activity/monthly-trend',
      ),
    staleTime: 3_600_000,
  });
}

/**
 * Set or clear a developer's DEV/QA/OTH classification (admin only).
 *
 * `null` clears it via DELETE, returning the developer to *unclassified* rather
 * than writing `OTH` — those are different statements and the boards render the
 * difference.
 *
 * Invalidates both section reads because the role appears on both: the Overview
 * roster and the Watchlist cards would otherwise disagree until one of them
 * happened to refetch.
 */
interface DeveloperRoleWrite {
  developer: string;
  role: string | null;
}

export function useSetDeveloperRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      developer: string;
      role: DeveloperRoleValue | null;
    }) => {
      const path = `/api/dashboards/developer-roles/${encodeURIComponent(input.developer)}`;
      return input.role === null
        ? api.delete<DeveloperRoleWrite>(path)
        : api.put<DeveloperRoleWrite>(path, {
            role: input.role,
          });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['developer-activity-overview'],
      });
      void queryClient.invalidateQueries({
        queryKey: ['developer-activity-watchlist'],
      });
    },
  });
}

export function useWatchlist(range: ActivityRange) {
  const params = rangeParams(range);
  return useQuery({
    queryKey: ['developer-activity-watchlist', params.toString()],
    queryFn: () =>
      api.get<WatchlistView>(
        `/api/dashboards/developer-activity/watchlist?${params}`,
      ),
    staleTime: 60_000,
  });
}

export function usePrStatus(range: ActivityRange) {
  const params = rangeParams(range);
  return useQuery({
    queryKey: ['developer-activity-pr-status', params.toString()],
    queryFn: () =>
      api.get<PrStatusView>(
        `/api/dashboards/developer-activity/pr-status?${params}`,
      ),
    staleTime: 60_000,
    // Keep the previous range's figures on screen (dimmed) while the new
    // range loads: blanking the page to a spinner on every change made the
    // tiles vanish and reappear, so the change itself could not be seen.
    placeholderData: keepPreviousData,
  });
}

export function useWorkItems(filters: {
  projects?: string[];
  types?: string[];
  sprint?: string;
  epic?: string;
  release?: string;
}) {
  const params = new URLSearchParams();
  if (filters.projects?.length) params.set('projects', filters.projects.join(','));
  if (filters.types?.length) params.set('types', filters.types.join(','));
  if (filters.sprint) params.set('sprint', filters.sprint);
  if (filters.epic) params.set('epic', filters.epic);
  if (filters.release) params.set('release', filters.release);
  return useQuery({
    queryKey: ['work-items', params.toString()],
    queryFn: () =>
      api.get<{ items: WorkItemView[]; computedAt: string }>(
        `/api/dashboards/work-items?${params}`,
      ),
  });
}
