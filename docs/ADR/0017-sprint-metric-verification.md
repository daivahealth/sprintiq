# ADR-0017: Admin-only, read-only verification of the Sprint Health commit-activity tiles

- **Status:** Accepted 2026-12-21 — implemented 2026-12-21 (tile definitions and the verification run; Jira Dev Status not used, pending its proof of concept)
- **Date:** 2026-12-21
- **Deciders:** Product owner, engineering
- **Related:** [ADR-0001](0001-modular-monolith-first.md), [ADR-0009](0009-attributed-commit-digest.md), [ADR-0014](0014-per-developer-jira-efforts.md) (People list; amendment 2026-12-21), [ADR-0015](0015-github-repository-identity.md), [METRICS.md `sprint_commit_activity`](../features/METRICS.md), [DASHBOARDS.md §4.1.4, §4.4.3](../features/DASHBOARDS.md), [deployment README](../deployment/README.md)

## Context

The Sprint Health board's five Code Commit Activity tiles — developers who committed of N assigned, commits, PRs raised, PRs reviewed, average time to first review — could not be reproduced from persisted data. An audit on 2026-12-17 found the PR tiles read merged PRs only (so "open" always read 0), most PR links on the hosted data still used old-format repository references that resolve to no row, the "assigned" figure counted every issue type, and nothing recorded what a tile showed on a given day.

The only existing check against the sources is the admin "Verify against GitHub" on the Developer page (DASHBOARDS.md §4.4.3): one developer, GitHub only, synchronous, nothing stored.

## Decision

**1. The tiles' definitions are signed off first, and the board and the verifier share one implementation.** On 2026-12-21 the product owner signed off seven rules (METRICS.md `sprint_commit_activity`): Sub-task and Bug assignees plus carried-over ones open in the window; the People list on both sides; branch first, else message, for commits; every PR opened in the window whose title or branch names a sprint ticket, in any state; any review counts; the stored sprint dates. They live in `backend/src/metrics/sprint-commit-activity.ts`, which the verification run calls too, so it checks exactly what the board shows.

**2. Verification is a stored, read-only run inside the existing app.** One new table, `metrics_sprint_verification_run`, holds each run: a JSON summary per metric, a capped list of discrepancy identifiers and cause codes, the scopes that could not be read, and coverage. Source reads sit in the collector context (BC-1) and write no raw event, envelope or cursor — the contract of the existing developer verifier. Full Jira and GitHub records are fetched live when an admin opens a discrepancy and are never stored. Runs are kept 730 days and then deleted by a daily worker job. No new service, queue, database or deployment.

**3. Ethics and visibility (decided 2026-12-21).** This is a sixth attributed exception to the "Metrics are ethics-first" rule, independent of the earlier five (CLAUDE.md):

- **Admins only**, every start, list, view and drill-down audit-logged; the drill-down's audit row is written before any source call.
- A run covers a whole sprint and is kept for two years. Its drill-down may name the PR authors, reviewers, assignees and listed people behind a discrepancy, to admins only.
- Stored person references are limited to the source account ids of **unmapped** people (a Jira accountId, a GitHub user id, or a commit SHA when the author has no GitHub account), so an admin can fix the mapping. No names, emails or logins are stored.
- Nothing ranks, grades or orders people; the run reports records and causes.
- It never feeds the Sprint Health grade, the digest, the Watchlist, the Developer page or any notification. A wider audience, an automatic run, a board badge or an export needs the decision taken again.

**4. Egress (decided 2026-12-21).** Admin-started, read-only drill-down calls may reach Jira and GitHub from api pods, as the existing developer verify already does. Scheduled and background work — the runs themselves — still runs on worker pods only. The deployment README states both.

**5. Dev Status is optional.** Jira's Dev Status API (`/rest/dev-status/latest/issue/detail`) is undocumented. A read-only proof of concept decides whether it is added as a second witness for message-linked commits; the release does not depend on it.

## Consequences

- The tile changes alter numbers every Sprint Health viewer sees (api/README.md §12 #77). `sprint_productivity_grade` keeps its old linkage until decided separately, so the grade and the tiles no longer count the same ticket-linked work.
- Each run states, per metric, whether it is **live** (sprint open), **reconstructed** (closed sprint, from immutable source timestamps) or **current only** (depends on a field whose history is not kept, such as the current assignee) — the last is shown without a delta and kept out of the run status.
- The branch a commit was first seen on is SprintIQ's own observation, which GitHub does not record. The check uses it and cannot verify it independently (live test, 2026-12-23: linking by every branch that holds a commit now overstated GitHub's figure by a third).
- No data repair is required before deploying. Commits stored without a parent count are counted as ordinary commits and reported as "merge status differs"; on the hosted data (checked 2026-12-23) none are missing from November 2026 on, so only runs on older sprints need `reconcile-commit-parents` first (deployment README §6.6). The remaining ADR-0015 re-key steps (§6.7) are separate work: the tiles read PR rows directly and fold stored copies.
- Storage, measured on PostgreSQL 16 with pglz compression: about 50 KB per typical run, 15-50 MB per tenant over two years, ceiling about 0.4 GB.

## Alternatives considered

- **Compare totals only.** Rejected: two equal totals built from different records hide both errors.
- **Copy Jira and GitHub records into SprintIQ for the comparison.** Rejected: duplicates operational data the plan was asked not to store; identifiers and cause codes are enough, and details are fetched on demand.
- **A separate verification service, queue or database.** Rejected under ADR-0001; a queued row claimed by a worker cron needs no new infrastructure.
- **Make Dev Status mandatory.** Rejected until its proof of concept passes; it is an internal API with no published contract.

## Amendment 2026-12-30: started from the board, no separate page

**Decided 2026-12-30:** the Verification page is removed. An admin starts a run with a **Verify** button under the Code Commit Activity tiles, for the sprint and projects on the board, and opens its results in the same place.

- The run is unchanged: a stored row executed on a worker. The button reads its state from that row, so moving between pages, reloading or signing in elsewhere neither stops nor resets it.
- Still admins only. Other roles see no button and send no request. An admin opening the board now lists that sprint's runs, so that view is audit-logged as a list.
- The button says that a run is in progress or when the last one was, never how it went; the outcome appears only after "View results". A result shown on the board itself is still a board badge and still needs the decision taken again.
- The board offers ongoing sprints only, so the app no longer verifies closed sprints or shows their runs. The API still does, and the runs are kept for the same 730 days.
