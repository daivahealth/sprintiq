# Metric Specification Catalog

Authoritative definitions for every metric SprintIQ computes — exact inputs, formula, window, dimensions, and the data it traces back to. This is the contract the Metrics Engine (BC-8) implements and that agents, rules, and dashboards depend on.

> Context: [PRODUCT-ARCHITECTURE.md §8](../architecture/PRODUCT-ARCHITECTURE.md) (the metric inventory) and [DATA-MODEL.md](../architecture/DATA-MODEL.md) (`metric_definition`, `metric_value`, `composite_score`, `metric_health`, `lineage_link`). This doc adds the *math and rules*. Any change to a definition updates this file (Documentation-First).

---

## 0. Conventions

- **Dimensions (scope):** every metric is computable at one or more of `developer · team · repo · project · org · sprint · tenant`. Default presentation scope is **team** (ethics rule). Listed per metric as **Scopes**.
- **Window:** the time basis — `sprint`, `rolling Nd` (rolling N days), `period` (caller-selected range), or `point-in-time`.
- **Percentiles:** distribution metrics report **p50 / p85** (and mean) — not just average. p85 is the headline for cycle/lead/review times (tail is what hurts).
- **Lineage:** each `metric_value` stores the `event`/`link` refs that produced it; every number drills to evidence.
- **Metric health:** each value is paired with `linkage_coverage` + `data_freshness` + `confidence` so consumers know how much to trust it. **A metric below its coverage floor is shown as "low confidence," never silently.**
- **Attribution coverage (developer-scoped metrics):** any metric counting per-person work also reports how much of the window's volume is attributable to a person at all. GitHub resolves a commit's account only when its email is verified there, so commits routinely arrive with a name, an email, and no login; identities are reconciled by BC-5 (DATA-MODEL.md §3) and whatever remains unmatched is **counted and disclosed, never dropped and never treated as zero activity**. On the reference tenant this was 19.2% of commits before resolution. A per-developer figure of zero is only reportable as a finding when attribution coverage says it can be.
- **Ethics:** individual-scope values are diagnostic/supportive, RBAC-gated, never ranked. Anti-vanity metrics (LOC, commit count) are explicitly labeled *context, not performance*.
- **Exclusions (global defaults):** bot/automation accounts excluded from people metrics; merge commits excluded from authorship churn; reverts flagged; draft PRs excluded from review-time until marked ready. Exclusions are configurable per tenant and recorded in `metric_definition`.
  - **Bot exclusion is implemented for reviews** (`pr_review.is_bot`, classified at collection time from GitHub's own `user.type == "Bot"`, falling back to the `name[bot]` login convention). Every Review Quality figure and every `pr_cycle_time` sub-phase counts humans only; bot reviews are reported separately (`review.botReviews`), and a merged PR whose **only** review was automated counts as unreviewed (`review.botOnlyReviewedPrs`) — reviewed on paper, not in practice. This is not cosmetic: on a real tenant an AI review bot was the second-busiest reviewer at 15% of all reviews, reporting a 5-minute median time-to-first-review that was the bot's response time, not the team's.
  - **Commit/author-side exclusion is partly implemented** (2026-09-16). Commits carry no bot flag of GitHub's own, so the roll-up falls back to the `name[bot]` convention plus a list of first-party accounts that do not follow it — which now includes `copilot-swe-agent` (Copilot authors commits under a different login than the one it opens PRs under, so it escaped the check entirely and sat in the roster as a person with 132 commits) and `root` (the container user a commit picks up when git has no configured identity). Beyond those global truths, an admin can withhold any entity per tenant via `correlation_identity_override` (DATA-MODEL.md §3.2). In both cases the exclusion is from figures that count PEOPLE only — the commits stay in every repo and LOC total, so no published number moves.
  - **Copied repos and cherry-picks (decided 2026-10-19).** A commit SHA held by several repositories (a repo created from another's history: the kiosk apps share 1,020 commits, gateway-app/prrapp 496) counts **once** on every people- and team-level figure (Overview, 12-month trend, Developer page, Sprint Health), keeping the alphabetically first repo's copy and disclosing `sharedCommitsCollapsed`. Repo- and project-scoped boards keep per-repo counts. Different SHAs with the same content (cherry-picks, rebases onto another branch) are **not** collapsed: work committed on two different branches counts on each.
  - **Merge-commit exclusion is implemented** (2026-10-15). A commit with two or more parents (`code_commit.parentCount > 1`, collected from GitHub and backfilled for history) is left out of **every commit count and every LOC figure built from commits**: the Engineering Activity Overview (tiles, roster, daily bars, 12-month trend), the Developer page, Project Activity and Sprint Health (the commits tile and the per-developer LOC/commit columns). GitHub reports a merge commit's stats as its diff against the *first* parent — the merged branch's lines a second time — and credits them to whoever merged. Measured on the reference tenant: **21,221 of 70,569 commits were merges, carrying 39.6M of 91.6M changed lines (43%)**; on 2026-10-14 alone they inflated the day's LOC from 69,796 to 126,038. Every view that drops merges **discloses how many** (`mergeCommitsExcluded`; `mergeCommits` per roster row). Merges stayed in the **signal** sets until 2026-11-04; since then the shared active set — "developers with a signal" on the Overview, the Watchlist's previous-day card and the daily digest — counts only **non-merge commits that changed files** (lines or files changed > 0; `isSignalCommit`, [ADR-0009](../ADR/0009-attributed-commit-digest.md) amendment of 2026-11-04), and PRs alone no longer count either. Merges still count in the Watchlist recency buckets, a separate surface, and in the commit-attribution coverage figure, which is about identity. An unknown `parentCount` (not yet backfilled, or a commit GitHub no longer returns) counts as an ordinary commit. PR-based LOC (Delivery Explorer, Top Repos, Productivity) is unaffected: a PR's diff is not doubled by its merge commit. Root commits (no parent: 42 on the reference tenant, 1.87M lines of initial imports) are still counted.
  - **Still open:** revert flagging, draft-PR handling, and expressing any of it as `metric_definition` rows. Those remain code-level defaults.

Each metric below: **Definition · Formula · Window · Scopes · Source · Notes/edge-cases.**

---

## 1. Flow & Delivery (Planning + graph)

### velocity
- **Definition:** completed story points per sprint.
- **Formula:** `Σ story_points where story.resolved_at ∈ sprint AND status ∈ done-set`.
- **Window:** sprint (+ rolling 3/6-sprint avg & variance).
- **Scopes:** team, project, sprint. **Never pooled across projects** — teams estimate on their own scales, so a series mixing projects compares quantities that aren't comparable.
- **Source:** `story`, `sprint_scope`, `issue_status_history`.
- **Notes — estimate coverage is part of the metric, not a footnote.** Points can only see estimated items, so where most of a sprint is unestimated this measures a minority of the work while presenting itself as the whole. On the reference tenant, coverage of 20–27% put completed points at ~2% of committed while ~76% of items were finished, because the completed work was precisely the unestimated work. Below `MIN_ESTIMATE_COVERAGE_PCT` (70%) the boards report **items completed** (`throughput`) as the headline and say why (DASHBOARDS.md §4.3). A sprint with no estimates at all is excluded from the average rather than counted as zero — it has no velocity, which is not the same as a velocity of zero. An in-progress sprint is likewise never averaged in: it has completed part of its work because it is part of the way through.
- **Notes:** report **rolling average + variance**, never a single sprint as "the number." Unpointed stories tracked separately (count) so velocity isn't silently understated.

### throughput
- **Definition:** count of work items completed per period, by type.
- **Formula:** `count(story where resolved_at ∈ period)` grouped by `type`.
- **Window:** rolling 30d / period. **Scopes:** team, project, developer*, repo (via linked work).
- **Source:** `story`. **Notes:** complements velocity for teams that don't point.

### cycle_time
- **Definition:** active development duration of a work item.
- **Formula:** `first_done_at − first_in_progress_at` (or first linked commit if earlier), from `issue_status_history`. Report p50/p85.
- **Window:** rolling 30/90d. **Scopes:** team, project, developer*, story-type.
- **Source:** `issue_status_history`, graph (`commit_implements_story`).
- **Notes:** if no in-progress transition exists, fall back to first-linked-commit timestamp; flag estimation method in lineage.
- **Implemented** (`GET /api/dashboards/flow`, Flow board). Boundaries are the FIRST transition into an `indeterminate` status category and the FIRST into `done` — first, not last, because real workflows bounce (items routinely go In QA → Story has open defects → In Development and back), and taking the last would silently shrink every item that was ever reopened. Classification uses the status *category*, never the name: names are per-project and unbounded.
- **Instant completions are excluded and disclosed.** A completion where in-progress and done land within 60s is workflow book-keeping — someone clicking an item through several states in one action — not work taking no time. On a real site this was ~48% of all completions and dragged p50 to literally zero, so these are counted separately (`cycleTime.excludedInstant`) rather than averaged in.

### lead_time
- **Definition:** total time from request to delivery.
- **Formula:** `resolved_at − source_created_at` (p50/p85).
- **Window:** rolling 30/90d. **Scopes:** team, project, story-type.
- **Source:** `story`.
- **Implemented** (`GET /api/dashboards/efficiency`, Efficiency board, reported as "story cycle"). Note this counts backlog waiting as part of the total — for time spent actually being worked, use `cycle_time` off the transition timeline.
- **Measured from the source's creation date, never the row's.** `story.source_created_at` is Jira's `fields.created`; `story.created_at` is when the row was inserted, which for a backfilled tenant is the day the backfill ran. Computing lead time from the latter made every pre-existing item look days old instead of months, and the negative results were dropped by a `>= 0` guard — so the metric reported a plausible p50 over whichever few items happened to be created *after* ingestion began, with no indication anything was wrong.
- **Items with no source creation date are excluded and disclosed** (`storyCycle.excludedNoCreatedAt`), never estimated from the ingestion date. This covers items collected before `created` was requested from Jira.
- **Repairing already-collected items: `POST /admin/configurations/jira/reconcile-story-dates` (targeted), or any re-backfill since the `jira:v2` key bump.** The original Jira idempotency key was `jira:{issueKey}:{eventType}:{updated}`, so re-collecting an unchanged issue produced the identical key and was dropped as a duplicate before it reached the projector — a cursor reset repaired only the issues that happened to change on their own, which were never the problem. The key now carries a payload-schema generation (`jira:v2:…`, api/README.md §3), so a re-walk re-projects previously-stored issues once; the reconciler remains the cheap path (100 issues per request, `fields=['created']`, no full re-walk).

### lead_time_for_changes *(DORA)*
- **Definition:** time from code committed to running in production.
- **Formula:** `deployment.finished_at(prod) − commit.authored_at`, over commits in that deploy (p50/p85).
- **Window:** rolling 30/90d. **Scopes:** repo, team, project, org.
- **Source:** `commit`, `deployment`, `deployment_includes_commit`.

### sprint_commitment_reliability
- **Definition:** how much of the committed scope was delivered.
- **Formula:** `completed_committed_points / committed_points_at_sprint_start`.
- **Window:** sprint. **Scopes:** team, sprint.
- **Source:** `sprint_scope_change` + `story` (DATA-MODEL.md §4) — "committed at start" is membership *as of* `sprint.start_at`, replayed from the add/remove timeline; a story with no `added` row is a member since `source_created_at` (created directly into the sprint).
- **Notes:** excludes mid-sprint additions from the denominator; those feed scope_creep. **Data collected since 2026-08-14** (api/README.md §3, §12 #8) — computing this from *current* membership trends it to 100% by construction, so the metric must not fall back to `story.sprint_external_id` where the timeline is absent; disclose instead.

### scope_creep
- **Definition:** scope added/removed after sprint start.
- **Formula:** `(points_added_after_start − points_removed_after_start) / committed_points`.
- **Window:** sprint. **Scopes:** team, sprint. **Source:** `sprint_scope_change` (same replay + disclosure rules as sprint_commitment_reliability — current membership makes this structurally 0).

### wip
- **Definition:** concurrent in-progress items; and **wip_age** (how long they've been open).
- **Formula:** `count(story where status ∈ in-progress-set at t)`; age = `now − in_progress_at`.
- **Window:** point-in-time + trend. **Scopes:** team, developer*.
- **Source:** `issue_status_history`. **Notes:** high WIP × high age is the bottleneck signal feeding rules.
- **Implemented** (Flow board). "In progress" = has entered an `indeterminate` category and not yet reached `done`; age runs from that first in-progress transition.

### flow_efficiency
- **Definition:** fraction of cycle time spent actively working vs waiting.
- **Formula:** `active_time / (active_time + wait_time)` where wait = time in blocked/queue/review-wait states.
- **Window:** rolling 30/90d. **Scopes:** team, project.
- **Source:** `issue_status_history`. **Notes:** the single best "where's the friction" flow metric; <40% is typically alarming.
- **NOT implemented, deliberately.** This needs an active-vs-waiting split *within* in-progress, and the status category can't provide it — "In Development" and "Blocked in QA" are both `indeterminate`. Splitting them requires a per-tenant status classification (which names count as waiting/blocked); inferring it from name substrings would produce a confident-looking number resting on a heuristic nobody agreed to. Blocked by the same missing config as `blocked_time`.

### blocked_time
- **Definition:** time work items spend blocked/waiting.
- **Formula:** `Σ duration in blocked-set states`. **Window:** sprint/rolling. **Scopes:** team, story.
- **Source:** `issue_status_history`.
- **NOT implemented, deliberately.** The transition timeline is collected and would support this, but "blocked-set states" has no source-side definition — Jira's status category puts blocked and actively-worked states in the same `indeterminate` bucket. Needs the per-tenant status classification described under `flow_efficiency`.

### aging_work_items
- **Definition:** items exceeding an age threshold for their status.
- **Formula:** `count where (now − status_entered_at) > threshold(status)`. **Window:** point-in-time. **Scopes:** team, developer*.
- **Source:** `issue_status_history`. **Notes:** threshold configurable per tenant.
- **Implemented** (Flow board), measured from the most recent transition. The threshold is an `agingDays` query param (default 7) until the per-tenant config surface exists.

### planning_accuracy
- **Definition:** estimate vs actual.
- **Formula:** `1 − |actual_cycle − estimate| / estimate` (clamped ≥0), aggregated. **Window:** rolling. **Scopes:** team.
- **Source:** `story.story_points`, `cycle_time`.

### sprint_work_breakdown

- **Definition:** the sprint's work items for the projects in scope, as the Jira board counts them — no epics, no subtasks (subtasks roll into their parent) — bucketed by Jira **status category** (`new` → to do, `indeterminate` → in progress, `done` → done; a row with no category falls back to `Done/Closed/Resolved`), with points per bucket, done/total per type and per epic. Each work item carries a **code state from GitHub alone**: `merged` (a `pr_implements_story` PR merged), `in-review` (one open), `committed` (authored commits in the window name the ticket or one of its subtasks, no PR), `none`.
- **Source:** `planning_story` (Jira) for every count, column, point and status; `pull_request`, `commit`, `correlation_link` (GitHub) for code state. **Precedence:** GitHub for code facts, Jira for workflow; a disagreement is a `clash` (`github-ahead`: merged but not in done; `jira-ahead`: done with only open PRs), shown, never resolved by overwriting.
- **Caveat:** code is found by ticket key (commit message, branch, PR link), so `none` can be a linkage gap rather than an absence of work.
- **Data gaps:** `gaps[]` classifies where Jira lags that GitHub evidence, per ticket and from the window's commits (DASHBOARDS.md §4.1.4 lists the kinds and fixes). They are disclosures about record-keeping, counted over tickets, keys and repositories — never per person.

### sprint_commit_activity
- **Definition:** five sprint-scoped tiles — developers who committed (of N assigned), commits with a daily average, PRs raised (open/merged/closed split), PRs reviewed, and average time to first review. **Redefined 2026-12-21** — the seven rules below were signed off by the product owner on that date (the sprint verification plan, [ADR-0017](../ADR/0017-sprint-metric-verification.md)); implemented in `backend/src/metrics/sprint-commit-activity.ts`, which the board and the sprint verification share.
- **Rule 1 — assigned:** unique assignees of the sprint's **Sub-tasks and Bugs** (`planning_story.type IN ('subtask','bug')`) in the selected projects, plus **carried-over** Sub-tasks and Bugs: items that belong to this sprint but are stored under another sprint id — sub-tasks of this sprint's items, and issues whose last recorded sprint change for it is `added` (`PlanningService#listCarriedOverInto`) — of a selected project, and **open at some moment of the window** (their status category at the window start, from `planning_issue_status_history`, or any category entered inside it, is not `done`; with no recorded transition, open unless done now and resolved before the window or with no resolution date). Stories, tasks and epics no longer make anyone "assigned". A Jira type with any other name than "Bug" is stored as `story` and is not counted; a carried-over issue with no recorded link to the sprint cannot be found (api/README.md §12 #77).
- **Rule 2 — people:** while Sprint Health's **People list** has entries, only listed people count on either side ([ADR-0014](../ADR/0014-per-developer-jira-efforts.md) amendment 2026-12-21). A committer counts for the entry whose developer its commit is attributed to (`attributeCommit`); an assignee for the entry owning its Jira account, else the entry whose developer the account bridges to — the matching the Daily check-ins grid uses (`listMembership`). Gap entries are never counted, suppressed entries are counted in `roster.suppressed` and never named, and people who are not on the list are counted in `roster.committersOffList` / `assigneesOffList`. Only while the list is empty: every committer (canonical developer) and every assignee (Jira login, else name) counts (`population: 'everyone'`). Bots, deprovisioned accounts and admin-excluded developers never join the committer head-count either way; their commits still count.
- **Rule 3 — commits:** authored commits (merges excluded, each SHA once — §0) with `committed_at ∈ [sprint.start_at, min(now, sprint.end_at)]`, in **any** repository, linked to a Jira key of one of **this sprint's items in the selected projects** by the **branch first**: the key in the branch the commit was **first** seen on (`code_commit_branch.first_seen_at`; a branch it only reached later does not count — api/README.md §12 #72) decides; **only when that branch names no ticket** does the commit message. A commit whose branch names another ticket is not linked even if its message names a sprint ticket (`linkage.setAsideByBranch`). Keys are read in the strict form and, for the projects of the sprint's own tickets, loosely written too (`act-123`, `ACT-123_fix`; `tileKeyReader`), here and in rule 4. Squash merges are ordinary commits and count; merge commits (more than one parent) stay out of the count but their authors count as having committed. The commit date, not the author date. `commits_per_day = commits / elapsed_days`.
- **Rule 4 — PRs raised:** **every** PR with `opened_at` in the window, in any state — open, merged or closed unmerged — whose **title or branch** names one of those keys (`extractJiraKeys`; a key only in a commit message does not link a PR). Read from the PR rows directly (`CodeService#listPullRequestsOpenedIn`), not through `pr_implements_story` edges, and one row per GitHub PR: copies stored under a legacy and a numeric repo id (ADR-0015) fold into one (`prCopiesCollapsed`), keeping the earliest first review.
- **Rules 5 and 6 — reviews:** any review counts, bots and self-reviews included — Sprint Health deliberately differs from the human-only review figures of §0 and the other boards. `prs_reviewed` = raised PRs with a non-null `first_review_at` (the earliest submitted review of any kind); `avg_hours_to_first_review` = mean of `first_review_at − opened_at` over exactly the reviewed ones, wall-clock hours; `prs_waiting_over_24h` = raised PRs still **open**, unreviewed, and opened more than 24 hours before now (a merged or closed PR is no longer waiting).
- **Rule 7 — window:** the sprint's current dates as SprintIQ stores them (`planning_sprint.start_at`, `end_at`, refreshed from Jira on every issue event), clamped to now for a running sprint. **Scopes:** sprint × project.
- **Source:** `commit`, `code_commit_branch`, `pull_request`, `planning_story`, `planning_sprint_scope_change`, `planning_issue_status_history`, `dashboards_sprint_health_person`.
- **Notes — stated assumptions, all shown on the panel.** Git carries no sprint field, so a commit is the sprint's only by **naming one of its tickets**. Until 2026-11-05 this was a date window over repos "mapped" to the project (any repo with one linked PR), which credited a shared repo's every commit to every project that had touched it — on the reference tenant ACT mapped to 87 repos holding 1,027 of November's 1,243 commits, NHC to 32 holding 631, overlapping heavily. The response carries `linkage`: `linkedCommits`, `linkedViaMessage` (linked by the message because the branch named no ticket), `setAsideByBranch`, `otherTicketCommits` (naming a ticket of the selected projects outside this sprint), `noTicketCommits` (naming no ticket Jira knows — a tenant-wide figure, since such a commit cannot be placed in any project), `reposTouched` and `truncated`; and `population`, `roster` (counts only), `carriedOverAssigned` and `prCopiesCollapsed`. `avg_hours_to_first_review` is **null, not 0, when no PR in the window has been reviewed yet** — 0 would claim "reviewed instantly," the opposite of the truth. `commits_per_day` and `reviewed_pct` are likewise null (not 0) over an empty denominator. Until 2026-12-21 the tile counted every issue type, linked commits by message or branch alike, took PRs through `pr_implements_story` edges with a merged-only filter (so "open" always read 0), and counted unreviewed merged PRs as waiting.
- **Not changed with it:** `sprint_productivity_grade` and the work breakdown keep reading the ticket-linked work as before (message or first-seen branch; PRs through `pr_implements_story` edges). Aligning the grade with these rules changes a published grade and needs its own decision.
- **Verification (2026-12-21, [ADR-0017](../ADR/0017-sprint-metric-verification.md)):** an admin can check every tile against Jira and GitHub, record by record (DASHBOARDS.md §4.1.7). The run reads the tile's own records (`SprintHealthDetailService#commitActivityRecords`, bypassing the 30-second cache, at one frozen `asOf`) and applies the same rules to GitHub's and Jira's answers (`reconcileSprint`, `backend/src/metrics/sprint-verification.reconcile.ts`). GitHub lists the branches a commit is on now, not the one it was pushed to first, and a ticket branch cut from a release branch holds everything on it. So the check links a commit by the first-seen branch SprintIQ recorded; that part of rule 3 is therefore SprintIQ's own observation, not independently verified. With no branch recorded, a merge goes by its message, and any other commit by GitHub's branches and PR heads only when they agree (`linkGithubCommits`); otherwise a stored commit is a note (`commits_with_unclear_ticket`) and an uncollected one is "link differs" (unverifiable). Neither adds to GitHub's figure. Waiting over 24h is not compared separately: it follows from the PR states and first reviews that are.
- **Implemented** (`GET /api/dashboards/sprint-health`, `SprintHealthDetailService#commitActivity`, DASHBOARDS.md §4.1.4).

### sprint_daily_check_ins
- **Definition:** Jira sub-tasks worked per developer per calendar day, for the Sprint Health Daily check-ins grid. **Redefined 2026-12-16** — until then it counted every status change on every item type.
- **Formula:** `count(distinct external_key) over issue_status_history` grouped by developer and `istDateKey(transitioned_at)`. A sub-task counts for a day when the developer changed its status that day, once however many times it moved. The row total sums the visible days, so a sub-task moved on two days adds 2.
- **Sub-tasks only (2026-12-16, for now).** A sub-task is in scope when its own sprint is this one **or its parent is an item of this sprint** in the selected projects (`PlanningService#listSubtasksOf`). The parent link matters: Jira carries a sub-task into the next sprint with its parent without changing `updated`, so a stored sub-task can still name its previous sprint.
- **Population (2026-12-17, [ADR-0014](../ADR/0014-per-developer-jira-efforts.md) amendment):** the entries on Sprint Health's people list, matched as `effort_logged`'s are (`resolveSprintHealthPeople`). A change counts for the entry whose Jira accounts include its author (`jiraSourceKeyOf`), else the entry whose developer the author bridges to; anyone else's changes on the page's days are counted in `transitionsUncounted` and credited to no row. **Only involved entries are rows (2026-12-21, ADR-0014 amendment):** an entry is involved when, for at least one ticket of the selected projects in the sprint (the sprint's items there, any type, plus their sub-tasks), it is the current assignee or changed the ticket's status on any day of the sprint's planned window (`involvedEntryIds`, matched as moves are). Settled entries not involved are counted in `roster.notInvolved`, and gap entries (no settled Jira account, so not tied to any ticket) in `roster.gaps`; neither is shown. An involved entry with no changes this week reads 0. Suppressed entries are counted, never named. Only while the list is empty: everyone who moved a sub-task, keyed as below (`population: 'everyone'`). Implemented in `scopeToPeopleList` (`backend/src/metrics/sprint-check-ins.ts`).
- **Who:** whoever made the change, not always the assignee. Resolved through the same Jira-login/name → canonical-developer bridge `sprint_productivity_grade` uses, else the raw Jira login. Bots, deprovisioned accounts and admin-excluded developers are left out, as in that table; so are Jira accounts an admin excluded directly (`resolveJiraPeople`) and Jira's own automation, recognised by its display name (`isJiraAutomation`) because Jira's account type is not collected. A change with no recorded author is not counted.
- **Window:** whole IST days from the sprint's start date to its **planned** end date (that date included, even when Jira ends the sprint at 00:00 on it; no end date means today), one **Sunday-to-Saturday** week a page, **cut to the range and split where a month begins** (2026-12-17): a page ends on a Saturday, a month's last day or the range's last day, whichever comes first, and holds only its own days. Days still to come are `null` — blank, never 0. A range outside the sprint is clamped into it. So a 14-day sprint is 2 pages when it starts on a Sunday and 3 otherwise, plus one if a month begins mid-week inside it; a Dec 1–31 sprint is 5. The spec says "project time zone"; SprintIQ holds no time zone per project, so it is IST, as everywhere else.
- **Scopes:** sprint × projects, developer (activity context, not graded — rows sort by volume because the grid *is* an activity picture).
- **Source:** `issue_status_history`, `planning_story` (type, parent).
- **Lineage:** every count carries the sub-tasks it is made of, with that person's status changes that day in time order (`rows[].tickets`), so the number can be checked against Jira.
- **Notes:** does not match `sprint_productivity_grade`'s tickets worked, which counts every item type once per sprint.
- **Implemented** (`GET /api/team-activity/check-ins`, `SprintHealthDetailService#checkIns`, `sprint-check-ins.ts`, DASHBOARDS.md §4.1.4).

### effort_logged *(scoped exception — [ADR-0014](../ADR/0014-per-developer-jira-efforts.md), admin only)*
- **Definition:** per person on Sprint Health’s people list per IST day, the Jira time they logged on the sprint’s days — since 2026-12-09 on any item, the sprint setting only the dates (`effort_logged`, seconds), for the Sprint Health Efforts page.
- **Formula:** `effort_logged = sum(planning_worklog.time_spent_seconds)` over **every worklog started on the window’s days, whatever item it is on** (since 2026-12-09, ADR-0014 amendment; until then only the sprint’s items and their subtasks counted), grouped by the list entry whose Jira accounts include the worklog’s author (`jiraSourceKeyOf`) and `istDateKey(started_at)` — the day the work was **started** as logged, not the day it was logged. An entry’s accounts are those whose display name normalizes to the entry’s name, or the one an admin pinned, plus every account identity resolution maps to the same developer (`resolveSprintHealthPeople`; DASHBOARDS.md §4.1.6). A worklog by anyone not on the list, by a suppressed person, or by a listed person whose account is not settled is credited to no one (and, since 2026-12-09, not disclosed as a count — with every worklog in range read it would mostly count people not on the list); an account claimed by two entries is credited to neither (and a suppressed person stays suppressed).
- **Window:** the sprint’s own elapsed window, a week per page, bucketed by whole IST days (a 09:00 worklog on the sprint’s first day counts even when the sprint started at 10:00; time from before the sprint — a carried-over item — falls outside every column). **Scopes:** sprint, person — **everyone on Sprint Health’s people list, A–Z by the name on the list** (until 2026-12-02: the first ten tracked developers), never ordered, totalled or graded by the figure.
- **Source:** `planning_worklog` (from `planning.issue.worklogs`).
- **Notes:** a past day changes when someone backfills hours (stated in the rule). Visibility-restricted worklogs are not counted. A listed name with no settled Jira account (unmatched, ambiguous, conflict, pinned account not seen) gets a `null` series, never zeros. Items anywhere in the tenant whose worklogs were never collected as a complete set are counted in `itemsWithoutWorklogSnapshot`. Ethics: an attributed per-person figure, permitted only by ADR-0014 — admin-only and audited; it never feeds `sprint_productivity_grade`, the digest, the Watchlist or notifications.
- **Implemented** (`GET /api/dashboards/sprint-health/efforts?sprint=&from=&to=`, `SprintHealthDetailService#efforts`, DASHBOARDS.md §4.1.5).

### sprint_quality_check
- **Definition:** stories released, rollback share, and bug load for the sprint.
- **Formula:** `stories_released` = sprint items with a non-empty `releases` list whose `status_category = 'done'` and whose transition into `done` falls in the window (read from `issue_status_history`, not the story's current status). `rolled_back` = distinct items with a transition `from_category = 'done'` to a non-`done` category in the window — a story reopened and re-fixed shows an ordinary "done" as its current status, so only the transition timeline shows it ever left. `bugs_by_priority` groups the sprint's `type = 'bug'` items by `priority` (Highest→Lowest, then Unprioritised, then any unrecognised name in encounter order). `bugs_per_story_released = bugs_logged / stories_released`.
- **Window:** sprint's own elapsed window. **Scopes:** sprint.
- **Source:** `story`, `issue_status_history`.
- **Notes:** `rolled_back_pct`'s denominator is every item that **entered `done` in the window, released or not** — not `stories_released`, which additionally requires a release and a CURRENT status of `done`. A rollback by definition flips status away from `done`, so basing the denominator on `stories_released` excluded exactly the items the numerator counts, letting the percentage exceed 100%; the wider denominator makes every rollback (which can only happen to an item that was in `done`) a genuine subset of it. It is **null, not 0, when nothing entered `done` in the window** — a fraction over a zero denominator is "not computable," not "zero" — and the rollback count itself is always shown, independent of whether anything was released. `bugs_per_story_released` is separately null when nothing has been released yet, over its own denominator (`stories_released`). `bugs_logged` counts every bug-type item carried by the sprint, not only ones created inside the window.
- **Implemented** (`GET /api/dashboards/sprint-health`, `SprintHealthDetailService#qualityCheck`, DASHBOARDS.md §4.1.4).

---

## 2. Code Throughput (Git)

### pr_throughput
- **Definition:** PRs opened/merged per period.
- **Formula:** counts of `pull_request` by `opened_at` / `merged_at`. **Window:** rolling 30d. **Scopes:** repo, team, developer*. **Source:** `pull_request`.

### pr_size
- **Definition:** change size per PR; and **large_pr_rate**.
- **Formula:** `additions + deletions` and `changed_files` per PR (p50/p85); large_pr_rate = `count(size > threshold)/count(PRs)`. **Window:** rolling. **Scopes:** repo, team, developer*. **Source:** `pull_request`.
- **Notes:** large PRs correlate with slow review and escaped defects → feeds Code/Review risks.

### pr_cycle_time
- **Definition:** open → merge, with sub-phases.
- **Formula:** `merged_at − opened_at`; sub-phases: `time_to_first_review = first_review_at − opened_at`, `review_time = approved_at − first_review_at`, `merge_time = merged_at − approved_at` (all p50/p85). **Window:** rolling 30d. **Scopes:** repo, team, developer*. **Source:** `pull_request`, `pr_review`.
- **Notes:** draft time excluded; the sub-phase breakdown is what makes bottlenecks actionable.

### time_to_first_review
- See pr_cycle_time sub-phase. Headline review-responsiveness metric. **Scopes:** repo, team, reviewer.

### commit_frequency / developer_activity
- **Definition:** commits per period — **context, never a productivity score**.
- **Formula:** `count(commit by author in period)`. **Window:** rolling 30d. **Scopes:** team, developer* (self/manager view only). **Source:** `commit`.
- **Notes:** explicitly anti-vanity; UI labels it "activity context." Never ranked. **"Author" means the resolved canonical developer**, not the raw `commit.author.login` — matching on the login alone reported zero for anyone whose git email is unverified on their GitHub account (DATA-MODEL.md §3). Commits still unattributed after resolution are disclosed alongside the count, per the attribution-coverage convention in §0.

### loc_added_deleted
- **Definition:** lines added/deleted — **diagnostic only**.
- **Formula:** `Σ additions`, `Σ deletions`. **Window:** rolling. **Scopes:** repo, project, team, developer* (supportive activity context only). **Source:** `commit`/`file_change`; current dashboard implementation uses merged PR additions/deletions by PR author until commit/file-change facts land.
- **Notes:** **never** a performance or productivity metric (hard rule). Used only for churn/size/activity context; never ranked or scored.

### code_churn
- **Definition:** share of recently-written code that is rewritten/deleted soon after.
- **Formula:** `lines_modified_or_deleted_within_N_days_of_authoring / lines_authored` (default N=21d). **Window:** rolling. **Scopes:** repo, team, path. **Source:** `file_change`, `commit`.
- **Notes:** high churn = rework/instability signal; feeds hotspots and change-risk.

### rework_rate
- **Definition:** changes touching code merged very recently (e.g., <14d).
- **Formula:** `lines_changed_on_recent_code / total_lines_changed`. **Window:** rolling. **Scopes:** repo, team. **Source:** `file_change` history.

### files_changed / change_spread
- **Definition:** breadth of a change. **Formula:** `changed_files` per PR/commit; spread = distinct top-level dirs touched. **Scopes:** repo, PR. **Source:** `pull_request`, `file_change`.

---

## 3. Review Quality (Git)

> **Implemented** (`GET /api/dashboards/efficiency`, Efficiency board "Review quality" card): review_coverage, review_latency/time_to_first_review, review_time, merge_time, self_merge_rate, and reviewer distribution. All scoped to **merged** PRs — an open PR hasn't finished waiting for review, so including it would improve coverage purely because work is still in flight.
>
> **Merged PRs whose reviews haven't been collected yet are excluded from every percentage and reported** (`review.excludedNoReviewData`), keyed on `pull_request.reviews_fetched_at` — an explicit "we asked" marker, not an inference from absent rows. A PR with no review record is indistinguishable from a genuinely unreviewed one, and merging the two would report an alarming self-merge rate that is really just incomplete collection.
>
> `self_merge_rate` carries its **own** denominator (`review.selfMergeSampleSize`): it needs `merged_by`, which only arrives on the PR detail call, so PRs backfilled by the reviews reconciler alone don't have it. Counting those as "not a self-merge" would dilute the rate toward zero.
>
> `review_depth` and `rubber_stamp_rate` are **not** implemented — see below.

### review_coverage
- **Definition:** share of merged PRs with ≥1 substantive review.
- **Formula:** `count(PR with ≥1 review having comments OR approval by non-author) / count(merged PR)`. **Window:** rolling 30d. **Scopes:** repo, team. **Source:** `pull_request`, `pr_review`.
- Implemented as ≥1 *submitted* review of any state. "Substantive" is not yet enforced: distinguishing a real review from a bare approval needs comment counts (see `review_depth`).

### reviewer_load / distribution
- **Definition:** reviews per reviewer and concentration.
- **Formula:** counts per reviewer; concentration = Gini or top-reviewer share of team reviews. **Window:** rolling. **Scopes:** team, reviewer. **Source:** `pr_review`.
- **Notes:** high concentration = review bottleneck + bus-factor signal.

### review_depth
- **Definition:** scrutiny per PR; and **rubber_stamp_rate**.
- **Formula:** `comments_per_PR` (p50); rubber_stamp_rate = `count(approved with 0 comments AND size > threshold)/count(approved large PRs)`. **Window:** rolling. **Scopes:** repo, team. **Source:** `pr_review`, `pull_request`.
- **Implemented** (Efficiency board "Review quality"). Inline comment counts come from `GET /pulls/{n}/comments`, which attributes each comment to its `pull_request_review_id` — a 4th per-PR call on top of detail + commits + reviews.
- It is deliberately **not** approximated from `has_body`: a review body is a summary note, and "approved with no summary note" is a different claim from "approved without engaging with the diff". Reporting one as the other would put a rubber-stamp accusation on teams that simply approve tersely.
- **`rubber_stamp_rate` only asks its question where the answer means something.** Restricted to PRs over `sizeThreshold` (default 200 changed lines) — a one-line fix approved without comment is not a rubber stamp — and to reviews whose comments were **actually counted** (`pr_review.comments_counted`). An uncounted zero is not evidence of anything, and without that guard every PR collected before comment counting existed would be indicted retroactively.
- **It counts *inline* review comments only, and that materially limits what it can claim.** `GET /pulls/{n}/comments` returns comments anchored to the diff; review discussion held in the PR **conversation** (`/issues/{n}/comments`) is a separate endpoint SprintIQ does not collect. A team that reviews thoroughly but writes its feedback in the conversation tab therefore scores as rubber-stamping. On a real tenant this reported **97.9%** (229 of 234 large PRs), which is a serious-sounding accusation resting on one of two possible comment surfaces — so the metric is presented as "worth a look", never as proof nobody read the code. Collecting conversation comments would settle it (api/README.md §12 #17).

### self_merge_rate
- **Definition:** PRs merged by author without independent review.
- **Formula:** `count(merged_by = author AND no non-author approval)/count(merged)`. **Window:** rolling. **Scopes:** repo, team, developer*. **Source:** `pull_request`, `pr_review`.

### review_latency
- **Definition:** responsiveness of the review system (= time_to_first_review, p50/p85). **Scopes:** repo, team, reviewer.

---

## 4. Reliability / DORA (CI/CD)

### deployment_frequency
- **Definition:** successful production deploys per period.
- **Formula:** `count(deployment where env=prod AND status=succeeded)/period`. **Window:** rolling 30d. **Scopes:** repo, team, org, project. **Source:** `deployment`.

### change_failure_rate *(DORA)*
- **Definition:** share of deploys that cause a failure (rollback/incident/hotfix).
- **Formula:** `failed_or_rolled_back_prod_deploys / total_prod_deploys`. **Window:** rolling 30/90d. **Scopes:** repo, team, org. **Source:** `deployment` (+ incident signal when integrated).
- **Notes:** until incident integration lands, approximated via rollback deploys + hotfix-tagged changes; method recorded in lineage.

### mttr *(DORA, mean time to restore)*
- **Definition:** time from failure to restoration.
- **Formula:** `restore_time − failure_time` (p50/mean). **Window:** rolling 90d. **Scopes:** repo, team, org. **Source:** incident/deploy signals.
- **Notes:** requires incident integration (PagerDuty/Opsgenie) for fidelity; flagged as estimate otherwise.

### build_success_rate / build_duration
- **Formula:** `succeeded_builds/total_builds`; duration p50/p85. **Window:** rolling 30d. **Scopes:** pipeline, repo, team. **Source:** `build`.

### deploy_stability / rollback_rate
- **Formula:** `rollback_deploys/total_deploys`. **Window:** rolling. **Scopes:** repo, env, team. **Source:** `deployment`.

---

## 5. Quality & Security (Sonar/scanners)

### test_coverage (+ coverage_trend)
- **Formula:** latest `quality_scan.coverage`; trend = slope over rolling window. **Scopes:** repo, project. **Source:** `quality_scan`.

### defect_density
- **Definition:** bugs relative to size/output.
- **Formula:** `count(bug stories) / KLOC` (or per N delivered stories). **Window:** rolling 90d. **Scopes:** repo, team, project. **Source:** `story(type=bug)`, churn.

### bug_count
- **Definition:** bug work items in the selected delivery scope.
- **Formula:** `count(distinct story where type=bug)`; repo scope uses PR→story correlation, project scope uses project stories.
- **Window:** period / rolling. **Scopes:** repo, project, team. **Source:** `story(type=bug)`, graph (`pr_implements_story`).
- **Notes:** dashboard context metric for "bug-wise" slicing; current implementation windows by `story.updatedAt` until status-history/resolution timestamps are modeled.

### escaped_defects
- **Definition:** bugs discovered after release.
- **Formula:** `count(bug created after the release that introduced the related change)`. **Window:** per release / rolling. **Scopes:** repo, team, release. **Source:** `story(type=bug)`, `release`, graph links.

### code_smells / duplication / complexity
- **Formula:** latest values from `quality_scan` + trend. **Scopes:** repo, path. **Source:** `quality_scan`.

### quality_gate_pass_rate
- **Formula:** `passed_gate_evaluations/total`. **Window:** rolling. **Scopes:** repo, project. **Source:** `quality_gate_result`.

### open_vulnerabilities / mttr_vuln
- **Formula:** `count(security_finding where state=open)` by severity; mttr_vuln = `resolved_at − opened_at` (by severity). **Scopes:** repo, project, org. **Source:** `security_finding`.

### dependency_risk / outdated_dependencies
- **Formula:** count/severity of risky or outdated deps. **Scopes:** repo. **Source:** `security_finding(dependency)`, analytics.

### technical_debt_ratio (+ trend)
- **Definition:** remediation cost vs development cost.
- **Formula:** `remediation_effort / development_effort` (Sonar debt ratio) + slope. **Scopes:** repo, project. **Source:** `quality_scan`.

---

## 6. Progress & Predictability

### epic_progress
- **Definition:** completion of an epic + projection.
- **Formula:** `done_points / total_points` (and item-count variant); projected_completion via velocity of contributing teams. **Window:** point-in-time + trend. **Scopes:** epic, project. **Source:** `epic`, `story`, `velocity`.

### project_progress / milestone_burnup
- **Formula:** rollup of epic_progress / completed vs scope over time. **Scopes:** project, release. **Source:** `epic`, `story`, `release`.

### predicted_delivery_date (+ forecast confidence)
- **Definition:** projected completion date for sprint/epic/release with interval.
- **Formula:** Monte-Carlo over historical throughput/velocity distribution → date + p50/p85 confidence band. **Window:** point-in-time. **Scopes:** sprint, epic, release. **Source:** `forecast` (BC-10), throughput history.
- **Notes:** always presented as a **range with confidence**, never a false-precision single date.

### forecast_accuracy
- **Definition:** model calibration — predicted vs actual.
- **Formula:** `1 − |predicted_date − actual_date| / horizon`, aggregated. **Window:** trailing completed targets. **Scopes:** team, org. **Source:** `forecast` vs realized. **Notes:** drives trust in predictions; surfaced to admins.

### release_candidate_scope
- **Definition:** per-release-candidate delivery and defect scope, one card per Jira fix-version carried by a sprint's items.
- **Formula:** `planned_release_at` — user input (`planning_release.plannedReleaseAt`; Jira has no field for it, since it overwrites its one `releaseDate` with the actual day once a version ships). `actual_release_at` — Jira's `releaseDate`, read only when `released = true` (otherwise it means "expected to finish," not a fact). `days_late = round((actual_release_at − planned_release_at) / 1 day)`. `stories_delivered / stories_total` — the sprint's items carrying this release, **excluding bugs, epics and subtasks** (a bug is counted separately below, an epic is a container, a subtask's release is its parent's). Bug counts by priority read `story.affects_releases` (Jira's Affects Version — where a defect was *found*) when any BUG in the sprint carries it, else fall back to `releases` (fixVersions — where it will be *fixed*), with the fallback labelled on screen since it answers a different question. (The check is over bug-type items only — a story or epic carrying `affects_releases` does not flip the source.)
- **Window:** point-in-time (as of computation). **Scopes:** release, sprint.
- **Source:** `planning_release`, `story` (`releases`, `affects_releases`).
- **Notes:** `days_late` is reported **only when both a recorded plan and an actual release date exist** — never estimated from one alone. Test execution (pass/fail/blocked/WIP/not-run) is **not collected**: it lives in a separate test-management app this platform does not integrate with, and the card shows a placeholder saying so — an empty bar and "—" for every outcome — rather than a guessed figure (api/README.md §12 #70).
- **Implemented** (`GET /api/dashboards/sprint-health/release-candidates?sprint=`, `SprintHealthDetailService#releaseCandidates`; planned date set via `PUT /api/dashboards/release-plan`, api/README.md §9; DASHBOARDS.md §4.1.4).

---

## 7. People & Collaboration *(ethics-bound; team-level default)*

> All metrics in this section default to team/aggregate scope, are RBAC-gated for any individual view, and are framed for support — never ranking — **except the one scoped, documented exception below** (`sprint_productivity_grade`). See [security/AUTH-AND-RBAC.md §5](../security/AUTH-AND-RBAC.md).

### collaboration_index
- **Formula:** breadth of distinct co-review/co-commit partners per developer/team, normalized. **Scopes:** team, developer* (self/manager). **Source:** `collaboration_edge`.

### knowledge_concentration / bus_factor
- **Definition:** risk that knowledge of a module sits with too few people.
- **Formula:** bus_factor = min number of developers owning ≥50% of a module's changes; concentration = top-owner share. **Scopes:** repo, path, team. **Source:** `code_ownership`.
- **Notes:** a key Architecture-risk input; **module-level, not a person score**.

### onboarding_ramp
- **Formula:** `time_to_first_merged_PR` and `time_to_first_linked_story_done` for new joiners. **Scopes:** team, developer* (supportive). **Source:** `pull_request`, `story`, join date.

### workload_balance
- **Formula:** dispersion (coefficient of variation) of active WIP / review load across team members. **Scopes:** team. **Source:** `wip`, `reviewer_load`.

### burnout_risk_signal
- **Definition:** sustained overload pattern — **supportive flag, team-level**.
- **Formula:** rolling pattern of (after-hours activity share AND sustained over-WIP AND high review load) above thresholds. **Window:** rolling 30d. **Scopes:** team (individual only to the person + their manager, gated).
- **Source:** `commit`/`pr_review` timestamps, `wip`. **Notes:** explicitly *not* a performance metric; designed against misuse.

### copilot_active_days / copilot_lines_added *(scoped exception — [ADR-0012](../ADR/0012-per-developer-copilot-usage.md))*
- **Definition:** how much a developer used GitHub Copilot in the window — **context beside a person, never a score**.
- **Formula:**
  - `copilot_active_days` = distinct UTC report days on which GitHub's users-1-day report lists the person with `user_initiated_interaction_count + code_generation_activity_count + code_acceptance_activity_count > 0`.
  - `copilot_lines_added` = `Σ loc_added_sum`.
  - Logins resolve to the canonical developer as PR authors do. Days are the union across a person's logins; lines are the sum.
- **Window:** the Activity Overview's window (IST days), matched to UTC report days by date. **Scopes:** developer, on the Overview roster only. **Source:** `code_copilot_usage_day`, `code_copilot_seat` for seat status, and `code_copilot_report_day` for freshness.
- **Notes:**
  - Never ranked, sorted on, graded, or used in the digest or Watchlist.
  - Hidden until a report is collected.
  - Its caption states the rule, the data date (GitHub publishes about 2 days late), and that Copilot on github.com or mobile, or with IDE telemetry off, is not counted.
  - Lines Copilot added are volume, the same caveat as `loc_added_deleted`.

### sprint_productivity_grade *(scoped exception to the team-level default — see below)*
- **Definition:** per-developer sprint productivity table on the Sprint Health board — LOC added/removed, tickets worked, commits, PRs raised, PRs reviewed — with a `high | medium | low` grade.
- **Formula:** `tickets_worked` = distinct sprint items (by the sprint's own item keys, not the project) a developer transitioned in the window. **Not the same figure as `sprint_daily_check_ins`**: this counts distinct items of every type once per sprint, the check-in grid counts distinct *sub-tasks* once per day (since 2026-12-16), so the two are not expected to agree. What the two panels DO share is identity resolution (the same Jira-login/name → canonical-developer bridge), so the same person is never shown under two different names between them. `score = tickets_worked + prs_raised + prs_reviewed`. Bots and deprovisioned accounts (`isBotDeveloper`/`isAnonymizedAccount`) are excluded from this table entirely — their commits still count in `commit_frequency`/`loc_added_deleted` elsewhere, but not here. Grade is cut by **tertiles of `score`, descending, across this sprint's *signal-carrying* contributors** (those with `score > 0`) — top third `high`, bottom third `low`, middle `medium`. A contributor with commits but no ticket/PR/review signal (`score = 0`) stays in the table but is graded `medium` and excluded from the cut, so a zero-score row cannot shift the boundaries or borrow a "high" grade from an undersized distribution.
- **Window:** sprint's own elapsed window. **Scopes:** developer, attributed and displayed by name — see the exception below.
- **Source:** `commit`, `pull_request`, `pr_review`, `issue_status_history`. Commits, LOC, PRs raised and reviews are the **ticket-linked** work (2026-11-05): commits naming a sprint ticket in their message or first-seen branch, PRs implementing one (`pr_implements_story`), and reviews on those PRs, all in the window — not every commit in a mapped repo. This is the rule `sprint_commit_activity` used until 2026-12-21; the tiles' signed-off rules (branch first, title-or-branch PRs in any state, Sub-tasks and Bugs, the People list) do **not** apply to the grade, which would need its own decision. The grade rule and its inputs are unchanged in kind.
- **Notes:** **`score` deliberately excludes LOC.** LOC measures how much text changed, not how much was delivered, and a grade that tracked it would reward churn and penalize the person who deleted 400 lines of dead code. The rule is shipped to the client verbatim (`gradeRule`) and printed under the table, so a graded person can check the verdict rather than trust it. **Fewer than three signal-carrying contributors is not a distribution to cut**: every row grades `medium` and the highest/lowest LOC cards are `null`, rather than asserting "high"/"low" from a sample of one or two. The two "highest/lowest LOC contributor" cards report only a number (`+N` additions) — **names withheld**: this is a volume signal, not a second leaderboard.
- **Implemented** (`GET /api/dashboards/sprint-health`, `SprintHealthDetailService#productivity`, DASHBOARDS.md §4.1.4).
- **Ethics exception, decided 2026-09-07.** This is the one metric on the platform that publishes an attributed per-developer table and a grade — the exact thing this section's banner forbids by default. It is permitted here, and here only, by the explicit, documented product decision recorded in `CLAUDE.md`/`AGENTS.md` §"Metrics are ethics-first": the grade is cut from delivery signals (tickets, PRs, reviews), never from LOC, and the rule ships with the data. Extending attributed ranking to any other board requires that same decision to be taken again — it does not generalize from this entry.

---

## 8. Composite Scores (0–100, explainable)

All composites are **weighted, normalized blends** of section metrics. Every `composite_score` row stores `components` (each input's normalized value + weight + raw), so the score always drills to *why*. Weights below are **defaults**, tenant-overridable. Normalization maps each input to 0–100 via tenant baseline or sensible target bands; missing/low-coverage inputs reduce the score's `confidence`, not silently the value.

| Score | Inputs (default weights) | Scope |
|---|---|---|
| **sprint_health** | commitment_reliability 35 · scope_creep(inv) 20 · flow_efficiency 20 · blocked_time(inv) 15 · aging_items(inv) 10 | sprint/team |
| **repository_health** | review_coverage 25 · churn(inv) 20 · activity 15 · hygiene(stale branches/self-merge, inv) 20 · ownership/bus_factor(inv) 20 | repo |
| **engineering_health (org)** | flow (cycle/flow_eff) 30 · quality_score 25 · reliability(DORA) 25 · people(balance/bus_factor) 20 | org/team |
| **risk_score** | Σ open `rule_finding` weighted by severity × recency (higher = worse; presented inverted where "health" framing applies) | any scope |
| **quality_score** | coverage 30 · defect_density(inv) 25 · quality_gate_pass 20 · debt_ratio(inv) 15 · duplication(inv) 10 | repo/project |
| **review_score** | coverage 30 · depth(inv rubber-stamp) 25 · latency(inv) 25 · distribution(inv concentration) 20 | repo/team |
| **release_confidence** | test coverage of changed code 30 · change_risk(inv) 25 · open critical vulns(inv) 20 · recent change_failure_rate(inv) 15 · hotspot involvement(inv) 10 | release |
| **innovation_score** | share of new-capability work vs maintenance/bug/debt (investment mix) 100 | team/org |
| **productivity_score** | flow-efficiency-weighted throughput 60 · predictability 25 · quality guardrail(inv defects) 15 — **explicitly excludes LOC/commit count** | team only |
| **predictability_score** | forecast_accuracy 50 · commitment_reliability 50 | team/org |
| **collaboration_score** | collaboration_index 50 · review distribution 30 · bus_factor(inv) 20 | team |

> **Hard rule:** `productivity_score` and all composites are **team-level**; none may be derived from or presented as an individual ranking, and none may use LOC/commit-count as a positive contributor.

---

## 9. Computation, freshness & lineage

- **Incremental on event:** affected metric_values recompute when relevant domain events arrive (PR merged, story transitioned, deploy finished).
- **Scheduled rollups:** the Scheduler (M17) recomputes aggregates, percentiles, composites, and forecasts on cadence (e.g., hourly aggregates, per-sprint-close finalization).
- **Freshness:** `metric_health.data_freshness` reflects the newest contributing event; stale beyond threshold → shown as stale.
  - **Implemented tenant-wide, not yet per metric** (`GET /api/dashboards/freshness`, rendered on every board via the Scope Bar). Per-metric freshness derived from each value's own contributing events arrives with `metric_health`.
  - **Freshness means completeness, not contact.** The reported figure is `collectedThroughAt`: the point in **source** time every change has actually been collected up to, taken as the **oldest** across active connections — the honest bound on a screen that mixes Jira and GitHub facts.
  - **Completeness is a RANGE, and it is judged against the window on screen.** Collection has two ends — `collectedBackTo` (oldest point walked to) and `collectedThroughAt` (newest point collected up to) — and a board showing `[from, now]` is complete iff `collectedBackTo <= from`. A "last 7 days" board over a complete last 7 days is complete, **however far a 12-month historical walk still has to go**, and says nothing. Only a board whose window actually reaches past `collectedBackTo` reports a shortfall, and it names the date history starts. A single global completeness figure got this wrong in the direction that matters: a tenant part-way through a deep backfill could say nothing but "incomplete" for days, on boards whose numbers were entirely correct — and an unnecessary warning is not free, because it teaches people to ignore the real ones.
  - The two sources reach the range from opposite ends, and both cases are covered: GitHub walks newest-first, so recent data is complete almost at once and `collectedBackTo` descends over days; Jira walks oldest-first (`ORDER BY updated ASC`), so `collectedBackTo` is the floor from the first pass and `collectedThroughAt` climbs.
  - **Why not `lastSyncAt`.** "When did we last call the API" is what freshness reported until 2026-08-17, and it overstates coverage exactly when coverage is worst: a connection deep in a backfill reaches GitHub every five minutes and is eighty pages behind, so the board read "Data as of 2 minutes ago" over history it had not collected. `lastSyncAt` is still reported alongside — it is the only thing separating "running and behind" from "stopped" — but it is liveness, not freshness (api/README.md §12 #30).
  - A view's `computedAt` is when the **query** ran, not how fresh the data is. It was previously the only timestamp on screen, which read as freshness and made four-hour-old figures look live.
- **Lineage:** each value links to its source events/correlation links (`lineage_link`) so every dashboard number is traceable (architecture guarantee).
- **Coverage floors:** correlated metrics (anything depending on linkage) carry `linkage_coverage`; below the per-metric floor they render as "low confidence."

## 10. Change policy

Adding or changing a metric: update this catalog (definition + formula + window + scopes + source), register it in `metric_definition`, ensure lineage + metric_health, add tests (including tenant isolation), and align dashboards/rules/agents that consume it. Any metric exposed to the UI also registers a widget spec in the frontend widget registry ([DASHBOARDS.md §5](DASHBOARDS.md)). Ethics review required for any new individual-scope or people metric.
