# ADR-0018: The Sprint Health productivity rating is cut from lines added (admin only)

- **Status:** Accepted — implemented 2026-12-24
- **Date:** 2026-12-24
- **Deciders:** Product owner
- **Related:** [CLAUDE.md](../../CLAUDE.md) ("Metrics are ethics-first"), [ADR-0011](0011-per-developer-loc-chart.md), [ADR-0014](0014-per-developer-jira-efforts.md) (the admin-only, audited precedent), [features/METRICS.md](../features/METRICS.md) (`sprint_productivity_grade`), [features/DASHBOARDS.md §4.1.4](../features/DASHBOARDS.md), [security/AUTH-AND-RBAC.md §5.4](../security/AUTH-AND-RBAC.md)

## Context

Since 2026-09-07 the Sprint Health board has shown a named per-developer table with a high/medium/low grade, on the condition that the grade was cut from tickets, PRs and reviews and **never from LOC**. It was open to every role that can open the board, and views were not logged.

The Team & Code Activity spec defines the rating differently: a developer's lines added against the team median. That contradicts the recorded condition. The conflict was put to the product owner, along with the option of keeping the existing grade, and the spec's rating was chosen.

## Decision

**The rating on this one table is lines added ÷ the team median: high at 1.25 or more, medium from 0.4 to 1.25, low below 0.4.** This replaces the 2026-09-07 "never from LOC" condition for this table only. Conditions, enforced in code:

1. **Admins only, every view audited.** `GET /team-activity/productivity` returns `rows: null` to everyone else. For an admin, `team_activity.productivity.view` is written with the strict audit write before the names are returned; if it fails, no names are returned. The table no longer rides on the `sprint-health` response, which is open to every role.
2. **The cards are figures only.** Highest and lowest lines added, no name, for every board viewer.
3. **The rule ships with the table and is displayed** (`PRODUCTIVITY_RULE_TEXT`), including that LOC ignores reviewing, refactoring and design work and is not for appraisal.
4. **Never a ranking.** Rows are A–Z by display name. LOC is shown beside tickets, commits and PRs.
5. **No verdict without a basis.** The median covers developers with at least one counted commit. A developer with none is shown unrated ("—"), not "low". With fewer than three such developers, or a zero median, nobody is rated and there are no cards.
6. **Data gaps are disclosed:** counted commits whose merge status is unknown, and those with no line changes recorded.

**It does not extend anywhere else.** LOC feeds no other grade, ordering of people, digest, Watchlist or notification. Showing the table to another role, exporting it, or using this rating elsewhere needs the decision taken again.

## Consequences

- **The rating measures volume, not delivery.** Someone who mostly reviews, or who removes dead code, can be rated low. That is the known cost of the choice, and why the rule text says what it says.
- **Non-admin roles lose the table they could see before.** They keep the cards.
- **Lockfiles and generated files are still counted** (api/README.md §12 #79). The spec excludes them, but SprintIQ stores only per-commit totals. In this repository's own history lockfiles were about 10% of lines added, and one commit added 2,037. The rule text discloses it.
- **Merge detection depends on `parentCount`.** A commit without it counts as authored, which can double a branch's lines. Run the commit backfill before relying on the ratings.

## Alternatives considered

- **Keep the tickets + PRs + reviews grade.** Recommended during review because it measures delivery rather than churn. Not chosen.
- **Show both**, with the LOC band as a separate column. Not chosen.
- **Exclude lockfiles in the same change.** Deferred: it needs per-file collection from GitHub, a migration and a backfill.
