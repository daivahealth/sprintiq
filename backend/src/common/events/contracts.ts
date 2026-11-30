/**
 * Canonical domain-event payload contracts (the normalized shape every source
 * collector produces for a given event family). Neutral home so both collectors
 * (producers) and domain contexts (consumers) share one definition.
 */

/**
 * One submitted review on a pull request. Carried on the PR event rather than
 * as its own event type — the source hands us the reviews attached to the PR,
 * and keying them on the source's own review id makes re-collecting the same
 * PR idempotent (the same shape as `PlanningTransitionRef`).
 */
export interface CodeReviewRef {
  /** Source review id — stable per review, used for de-duplication. */
  externalId: string;
  reviewerLogin?: string;
  /** Automation rather than a person — excluded from people metrics (METRICS.md §0). */
  isBot: boolean;
  /** approved | changes_requested | commented | dismissed */
  state: string;
  submittedAt: string;
  /** Whether the review carried a written body (a summary note, not a comment count). */
  hasBody: boolean;
  /** Inline comments attributed to this review; 0 when none or when not counted. */
  commentCount?: number;
  /**
   * Whether the comment count actually ran. False leaves `commentCount`
   * meaningless — "not counted" must never be read as "reviewed without
   * commenting", which is the rubber-stamp finding.
   */
  commentsCounted?: boolean;
}

export interface CodePullRequestPayload {
  /**
   * GitHub repository id (ADR-0015) — the repo's identity; `repoFullName` is
   * its label. Optional only because raw events stored before 2026-11-27 lack
   * it; every collector sets it, and replays inject it (Task 10).
   */
  repoId?: string;
  repoFullName: string; // e.g. acme/payments
  externalNumber: string;
  title: string;
  branch: string;
  /**
   * The head commit's sha. Carried for one purpose: it is the only
   * independent check that commit collection is complete. A merged PR whose
   * `headSha` has no `code_commit` row is a commit that was never collected —
   * which is exactly the gap that hid for a year behind a completeness
   * watermark derived from the collector's own cursors (api/README.md §12
   * #51, qualifying #30). Optional because PRs collected before this existed
   * have no value for it, and absent must read as "unknown", never as "no
   * gap".
   */
  headSha?: string;
  baseBranch?: string;
  state: 'open' | 'merged' | 'closed';
  authorLogin?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  commitMessages?: string[];
  openedAt?: string;
  /**
   * Derived by the collector from `reviews` below: the earliest review of any
   * kind, and the earliest `approved`. Both feed the pr_cycle_time sub-phases
   * (METRICS.md §2). Absent when the PR has no reviews.
   */
  firstReviewAt?: string;
  approvedAt?: string;
  mergedAt?: string;
  /** Login of whoever merged it — required for `self_merge_rate`. */
  mergedBy?: string;
  /**
   * The PR's review timeline (`pr_review`, DATA-MODEL.md) — the basis for
   * every metric in METRICS.md §3 and for the pr_cycle_time sub-phases,
   * none of which are derivable from the pull_request record alone.
   * Empty when the source returned no reviews.
   */
  reviews?: CodeReviewRef[];
}

/**
 * One commit (from a push webhook or poller). NOTE: GitHub push webhooks do not
 * carry per-commit LOC — additions/deletions arrive via the poller's commit
 * detail fetch; webhook-only commits carry filesChanged and 0/0 LOC until then.
 */
export interface CodeCommitPayload {
  /**
   * GitHub repository id (ADR-0015) — the repo's identity; `repoFullName` is
   * its label. Optional only because raw events stored before 2026-11-27 lack
   * it; every collector sets it, and replays inject it (Task 10).
   */
  repoId?: string;
  repoFullName: string;
  sha: string;
  message: string;
  authorLogin?: string;
  authorName?: string;
  authorEmail?: string;
  authoredAt: string;
  /**
   * When the commit was actually written to the repo — differs from
   * `authoredAt` on a rebase/cherry-pick/amend. Poller: GitHub's commit list
   * endpoint's `commit.committer.date`. Webhook: GitHub's push payload only
   * carries one timestamp per commit, so it's set equal to `authoredAt`.
   */
  committedAt?: string;
  additions?: number;
  deletions?: number;
  filesChanged?: number;
  /**
   * Number of parents: 1 for an ordinary commit, 2+ for a merge. Absent when
   * the transport did not say (push webhooks carry no parent list) — absent
   * means unknown, never "not a merge". Merge commits are excluded from LOC
   * and authorship counts (METRICS.md §0), because their stats are the diff
   * against the first parent: the merged branch's lines a second time. They
   * still count as activity (signals, the digest) — the answer to the
   * audit-log spec §12 Q5 (decided 2026-10-15).
   */
  parentCount?: number;
}

/**
 * A commit seen on a branch by the audit-log route (branch tracking,
 * 2026-10-19). One event per commit per branch, keyed
 * `github:{repoId}:branch:{branch}:commit:{sha}`, so re-observing it is a no-op.
 * `observedAt` is when the route saw it there; the projector keeps the
 * earliest. Lineage for "which branches has this work been on", merged or not.
 */
export interface CodeCommitBranchObservedPayload {
  /**
   * GitHub repository id (ADR-0015) — the repo's identity; `repoFullName` is
   * its label. Optional only because raw events stored before 2026-11-27 lack
   * it; every collector sets it, and replays inject it (Task 10).
   */
  repoId?: string;
  repoFullName: string;
  branch: string;
  sha: string;
  observedAt: string;
}

/** Sprint attribution embedded in a work-item event (upserted as a Sprint row). */
export interface PlanningSprintRef {
  externalId: string;
  name: string;
  state?: string; // future | active | closed
  startAt?: string;
  endAt?: string;
  goal?: string;
}

/**
 * One status change on a work item, from the source system's own change log.
 * Carried on the work-item event rather than as its own event type: the source
 * hands us the transitions attached to the issue, and keying them on the source
 * changelog id makes replaying the same issue idempotent.
 */
export interface PlanningTransitionRef {
  /** Source changelog entry id — stable per transition, used for de-duplication. */
  changelogId: string;
  /** Absent for the first transition (there is no status before creation). */
  fromStatus?: string;
  toStatus: string;
  /**
   * Workflow-independent buckets ("new" | "indeterminate" | "done") for the
   * status names above. Flow metrics classify on these because status names are
   * per-project and unbounded; absent when the name isn't in the site catalog.
   */
  fromCategory?: string;
  toCategory?: string;
  at: string; // ISO timestamp of the transition
  authorLogin?: string;
  authorName?: string;
}

/**
 * One change to a work item's sprint membership, from the source system's own
 * change log — the basis for `sprint_scope` (DATA-MODEL.md §4): committed at
 * start vs added/removed mid-sprint is unanswerable from current membership
 * alone. Same idempotent-replay shape as `PlanningTransitionRef`, keyed on the
 * changelog entry id.
 *
 * Carries sprint IDS only, already diffed into added/removed. Jira's Sprint
 * field accretes history (moving a story appends the new sprint; ids are a
 * comma-separated list), so the diff — not the raw value — is the event. Names
 * are deliberately absent: they resolve via the Sprint row, and sprint names
 * may themselves contain commas, which makes the name list unsplittable.
 */
export interface PlanningSprintChangeRef {
  /** Source changelog entry id — stable per change, used for de-duplication. */
  changelogId: string;
  addedSprintIds: string[];
  removedSprintIds: string[];
  at: string; // ISO timestamp of the change
  authorLogin?: string;
  authorName?: string;
}

export interface PlanningStoryPayload {
  externalKey: string; // e.g. PAY-2231
  projectKey: string; // e.g. PAY
  type?: string; // story | bug | task | spike | subtask | epic
  status: string;
  /**
   * Workflow-independent bucket for `status` — Jira's statusCategory key
   * ("new" | "indeterminate" | "done"). Status names are per-project and
   * unbounded, so flow metrics classify on this rather than on the name.
   */
  statusCategory?: string;
  storyPoints?: number;
  title: string;
  // Detailing dimensions (DASHBOARDS.md): hierarchy, sprint, release, assignee.
  epicKey?: string; // parent epic external key
  parentKey?: string; // parent story external key (subtasks)
  sprint?: PlanningSprintRef;
  releases?: string[]; // Jira fixVersion names
  /**
   * Jira's `versions` (Affects Version/s) — where a defect was FOUND, as
   * distinct from `releases` (fixVersions), where it will be fixed.
   */
  affectsReleases?: string[];
  assigneeLogin?: string;
  assigneeName?: string;
  /**
   * The assignee's Atlassian account email, where Jira discloses it — the
   * strong rung of the Jira↔GitHub identity bridge (DATA-MODEL.md §3.1).
   * Routinely absent on Jira Cloud, which hides it unless profile visibility
   * permits; absent means "not disclosed", never "no email".
   */
  assigneeEmail?: string;
  priority?: string;
  /**
   * When the item was created IN THE SOURCE SYSTEM (Jira's `fields.created`) —
   * NOT when we first ingested it. `lead_time` (METRICS.md) is
   * `resolvedAt - sourceCreatedAt`, and the row's own `createdAt` is the
   * backfill's run date, so using it would report the age of our database
   * rather than the age of the work. Absent on items collected before this
   * field was requested, until they are re-walked.
   */
  sourceCreatedAt?: string;
  resolvedAt?: string;
  /**
   * Who created the item in the source (Jira's `fields.creator`) — account
   * reference and display name. Immutable at the source, so the projector
   * keeps a known value when an event omits it (same rule as
   * `sourceCreatedAt`). Absent on paths that do not collect it.
   */
  creatorLogin?: string;
  creatorName?: string;
  /**
   * Status-transition timeline (`issue_status_history`, DATA-MODEL.md) — the
   * basis for cycle_time, wip/wip_age, flow_efficiency, blocked_time and
   * aging_work_items (METRICS.md), none of which are derivable from the
   * current status alone. Empty when the source didn't return a change log.
   */
  transitions?: PlanningTransitionRef[];
  /**
   * Sprint-membership timeline (`sprint_scope_change`, DATA-MODEL.md §4) — the
   * basis for sprint_commitment_reliability and scope_creep (METRICS.md),
   * neither of which is derivable from `sprint` (current membership) alone.
   * Empty when the source didn't return a change log.
   */
  sprintChanges?: PlanningSprintChangeRef[];
}

/** One Jira worklog as collected (ADR-0014). */
export interface PlanningWorklogRef {
  /** Jira's worklog id — unique per site. */
  id: string;
  authorLogin?: string;
  authorName?: string;
  authorEmail?: string;
  /** When the work was done, as the person reported it (ISO). */
  started: string;
  timeSpentSeconds: number;
  updated?: string;
}

/**
 * An issue's worklogs as read from Jira, in one event (`planning.issue.worklogs`).
 *
 * A snapshot, not a delta: worklogs can be edited and deleted at the source, so
 * the projector reconciles the issue's rows against this set. `complete` says
 * whether that is safe — true only when every worklog Jira reported for the
 * issue is in `worklogs`. An incomplete set (truncated in the search and the
 * completion fetch failed) is applied upsert-only, so a partial read can never
 * delete logged time.
 *
 * Worklogs restricted to a group or role the collecting account cannot see are
 * absent from Jira's answer entirely; `complete` cannot detect that, and the
 * Efforts page states it in its rule.
 */
export interface PlanningWorklogsPayload {
  externalKey: string;
  projectKey: string;
  complete: boolean;
  /** Jira's own count of worklogs on the issue, as reported with the set. */
  total: number;
  worklogs: PlanningWorklogRef[];
}

/**
 * A Jira project version (fixVersion) as collected — the RC's identity, dates
 * and released flag.
 *
 * `releaseDate` means "expected to finish" while `released` is false, and
 * "the day it was released" once true: Jira reuses the one field for both and
 * overwrites the plan on release. The planned date therefore cannot come from
 * here; it is user input on `planning_release.plannedReleaseAt`.
 */
export interface PlanningVersionPayload {
  externalId: string;
  projectKey: string;
  name: string;
  startDate?: string;
  releaseDate?: string;
  released: boolean;
  archived: boolean;
}

/**
 * One user's Copilot usage on one UTC day, normalized from a record in
 * GitHub's org `users-1-day` usage-metrics report (ADR-0012). The verbatim
 * source record rides along in `record` so the raw-event store keeps
 * everything GitHub said, not just the fields projected today.
 */
export interface CodeCopilotUsagePayload {
  org: string;
  /** UTC calendar day the report covers, `YYYY-MM-DD`. */
  day: string;
  githubUserId: number;
  login: string;
  /** `user_initiated_interaction_count` — explicit prompts (chat, agent, CLI). */
  interactions: number;
  /** `code_generation_activity_count` — includes inline completions shown. */
  generations: number;
  acceptances: number;
  locSuggestedAdd: number;
  locSuggestedDelete: number;
  /** `loc_added_sum` — lines Copilot added to the user's code. */
  locAdded: number;
  locDeleted: number;
  usedAgent: boolean;
  usedChat: boolean;
  usedCli: boolean;
  usedCodingAgent: boolean;
  aiCreditsUsed: number | null;
  /** When SprintIQ fetched the report — the last-wins key for restatements. */
  collectedAt: string;
  record: Record<string, unknown>;
}

/**
 * "GitHub delivered the users-1-day report for this day, with this many
 * users in it." The only fact that lets a board say "no Copilot activity"
 * rather than "not collected" for a day nobody appears on.
 */
export interface CodeCopilotReportDayPayload {
  org: string;
  day: string;
  userCount: number;
  /**
   * Everyone in the report. A restated report that no longer lists someone
   * removes their row for the day, rather than leaving the first reading.
   */
  githubUserIds: number[];
  collectedAt: string;
}

/** One assigned Copilot seat, from `GET /orgs/{org}/copilot/billing/seats`. */
export interface CodeCopilotSeatRef {
  githubUserId: number;
  login: string;
  assignedAt?: string;
  lastActivityAt?: string;
  lastActivityEditor?: string;
  pendingCancellationDate?: string;
}

/**
 * The org's complete seat list at `observedAt`. A whole snapshot, not one
 * event per seat, because the projection must also learn which seats are
 * gone — and an absent per-seat event can't say that.
 */
export interface CodeCopilotSeatsPayload {
  org: string;
  observedAt: string;
  seats: CodeCopilotSeatRef[];
}
