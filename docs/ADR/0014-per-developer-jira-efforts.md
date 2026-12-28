# ADR-0014: Per-developer Jira efforts on Sprint Health (admin only)

- **Status:** Accepted — implemented 2026-11-23; **amended 2026-12-02** (who the page names: Sprint Health's own people list), **2026-12-08** (a CSV export, admins only, every download audited) and **2026-12-09** (every worklog on the sprint's days counts, whatever item it is on — the sprint sets only the dates) — see the Amendments below. The page is explicitly provisional and expected to change; any change to *who* it names, *what* it shows per person or *who can see it* needs this decision taken again.
- **Date:** 2026-11-23
- **Deciders:** Product owner
- **Related:** [CLAUDE.md](../../CLAUDE.md) ("Metrics are ethics-first"), [ADR-0009](0009-attributed-commit-digest.md) (whose admin-only, audited Watchlist view is the precedent followed here), [features/DASHBOARDS.md §4.1.5](../features/DASHBOARDS.md), [features/METRICS.md](../features/METRICS.md) (`effort_logged`), [api/README.md §6, §9](../api/README.md), [architecture/DATA-MODEL.md](../architecture/DATA-MODEL.md), [security/AUTH-AND-RBAC.md](../security/AUTH-AND-RBAC.md)

## Context

Sprint Health's panels describe a sprint through GitHub activity and Jira status changes. Neither shows what a team's Jira routine records daily: **time logged** against work (worklogs). The product owner asked for a Sprint Health subpage, "Efforts", showing it per day for a list of ten tracked developers.

Two things made this more than a UI change:

- **SprintIQ collected neither.** The Jira collector requested no worklogs and no creator; `planning_story` held only the current assignee. So the page needs new collection (worklogs and `creator`), a new table and a backfill.
- **It names people beside a per-day figure.** That is individual-level output, which CLAUDE.md's ethics-first rule denies by default. None of the earlier exceptions covers it — each is scoped to its own surface (the Sprint Health table and grade; ADR-0009's digest and Watchlist; ADR-0011's LOC chart; ADR-0012's Copilot column).

## Decision

**Show, on a Sprint Health subpage called Efforts, each of the first ten tracked developers' Jira hours logged per IST day, for the selected sprint across every project. This is a new, independent exception to the ethics-first rule, decided 2026-11-23. It inherits none of the earlier ones.**

These conditions are load-bearing and enforced in code:

1. **Admins only, every view audited.** The endpoint is `@Roles(Role.ADMIN)` and writes `dashboards.sprint_health.efforts.view` to the audit log on every read, recording the sprint, range and who was shown (`InsightsController.sprintEfforts`). The nav and route show the tab to admins only. Not modelled on the Developer page, which is open to every role and unaudited.
2. **The rule ships with the figures.** One constant, `EFFORTS_RULE_TEXT` (`backend/src/common/efforts-rule.ts`), returned in the payload and displayed under the grid. It states how hours are counted (worklog start day, IST, so a past day changes when someone backfills), that visibility-restricted worklogs are not counted, and that this is a record, not a productivity measure.
3. **Never a ranking.** People are chosen and listed **A–Z by display name** — the first ten after the sort, so which ten appear never depends on any figure *(since 2026-12-02: everyone on Sprint Health's people list, A–Z by the name on the list, no cap — see the Amendment)*. There are no per-person totals, no grade, no comparison and no sort by hours (`buildEfforts`, `sprint-efforts.ts`).
4. **Suppressions before anyone is named,** in the digest's order: roster entries identity resolution cannot place are counted, never named; bots, anonymized accounts, admin identity exclusions and live Watchlist exclusions are suppressed.
5. **Gaps are disclosed, never shown as zeros.** A tracked developer with no Jira account SprintIQ can link reads "No Jira account linked", not a row of zeros. The page states how many sprint items have never had their worklogs collected, how many worklogs could not be attributed, and how many tracked developers are not shown.
6. **Lineage.** Worklogs enter through the single ingestion pipeline as `planning.issue.worklogs` envelopes kept in the raw-event store; each `planning_worklog` row records the raw event it was last written from.

**This decision does not extend anywhere else.** Worklog hours do not enter the Sprint Health grade or table, the digest, the Watchlist, the Developer page, any notification or any other board. Showing them to another role, ranking by them, or adding another per-person figure to the page needs the decision taken again.

## How the data is collected

- **Worklogs.** The Jira search now requests `worklog` and `creator`. The search embeds at most 20 worklogs per issue; when `worklog.total` says there are more, `GET /rest/api/3/issue/{key}/worklog` completes the set. Each issue's set is one `planning.issue.worklogs` envelope keyed `jira:worklogs:v1:<issue>:<content hash>`, so an unchanged set de-dupes, an edit or deletion lands, and the poller and the backfill converge on one raw event.
- **Snapshot, not delta.** A **complete** set replaces the issue's rows: upsert present, delete absent. An **incomplete** set (the completion fetch failed) only upserts, so a partial read can never delete logged time. Only a complete set stamps `planning_story.worklogsCollectedAt`.
- **Backfill.** `JiraWorklogReconcilerService` runs in the backfill sweep and re-reads items never collected with a complete set, newest first. It sends worklogs through ingestion and fills a missing `creatorLogin/creatorName` directly (the story-date reconciler's precedent). It terminates: a row stops being a candidate once a complete set is stored, or once Jira no longer returns the issue.
- **Identity.** Worklog authors are resolved at read time by `DeveloperIdentityService.resolveJiraPeople`: the persisted Jira-assignee resolution first (it carries admin overrides), then the same `resolveJiraIdentity` ladder and overrides in memory. Nothing is written, deliberately — feeding these people into the persisted assignee pass would change the assignee coverage and "without assigned work" figures that ADR-0009's Watchlist publishes.

## Consequences

**Past days move.** Hours count on the day the work was *started* as the person logged it. Backfilled hours change an earlier day's figure. That is the honest reading of what was reported and is stated in the rule; the alternative (the day it was logged) would pile a weekly batch onto one day.

**Hidden worklogs are invisible.** A worklog restricted to a group or role the collecting account cannot see is absent from Jira's answer, and `complete` cannot detect that. Stated in the rule.

**Sprint scope is the sprint's items plus their subtasks, on the sprint's own days, in every project.** *(Superseded 2026-12-09: the sprint now sets only the dates — see that Amendment.)* A carried-over item's time from before this sprint falls outside every column. Time logged on work outside the sprint is not shown *(superseded 2026-12-09: every worklog on the window's days counts, whatever item it is on — see that Amendment)*. There is no project filter (2026-11-24): the ten people are a fixed list, independent of any project, so a project filter would only hide the part of their sprint logged elsewhere — and on a project they do not work on, would show ten rows of zeros. The picker lists every ongoing sprint in the tenant (`GET dashboards/sprint-health/efforts/sprints`, admin-only), newest first, with Jira-active sprints long past their end excluded by the Board's own staleness rule.

**The backfill takes a while.** One sweep reads up to 1,000 items (10 batches of 100) plus one request per issue with more than 20 worklogs; a tenant with ~18k items fills over a few hours of 10-minute ticks. Sync Status shows the backlog ("Jira worklogs and creators") and the page discloses unfilled items in the meantime.

**Manual migration.** `20261123100000_jira_worklogs_and_creator` adds three nullable `planning_story` columns and `planning_worklog`. It is additive and must be applied with `prisma migrate deploy` before the new build runs.

## Alternatives considered

**Team-level totals only (no names).** This is the default the ethics rule prefers. It was not what was asked for: the request is a per-person daily check-in.

**Open to every role, like the rest of Sprint Health.** Rejected: it would publish each person's hours to their peers. The admin-only, audited precedent (ADR-0009's Watchlist view) was chosen.

**Count hours on the day they were logged (`created`).** Rejected for the reason under Consequences.

**Also show subtasks created per day.** Shipped in the first draft of this change (credited to the immutable Jira `creator`, not the editable `reporter`) and removed before merge, 2026-11-23, at the product owner's request: the daily check-in is effort logged only. The collector still records each issue's `creator` (`planning_story.creator_login/creator_name`, filled by the same backfill) — issue metadata, displayed nowhere. Showing a per-person subtask figure again needs this decision taken again (condition: "adding another per-person figure").

**Resolve worklog authors in the persisted assignee pass.** Rejected for the reason under "Identity" above.

## Amendment 2026-12-02 — Sprint Health's own people list

**Decided 2026-12-02 by the product owner**, who supplied the list of 77 people the page should show and asked that Sprint Health keep its own editable copy of it.

**What changes — who the page names.** Efforts shows every active entry on a new, admin-editable list, **Sprint Health → People** (`/sprint-health/people`, table `dashboards_sprint_health_person`), instead of the first ten tracked developers. There is no cap. The digest's Tracked Developers roster is untouched and no longer read by Efforts: the two lists answer different questions, and editing one never changes the other.

**Entries are names, matched to Jira at read time** (`resolveSprintHealthPeople`, `backend/src/metrics/sprint-health-people.ts`). A roster keyed on GitHub-derived developer ids cannot hold the people who log time without committing, and a resource sheet lists names. So:

- an entry matches the Jira account(s) whose display name normalizes to the same key (`normalizeIdentityKey`: case, spaces and punctuation ignored), or the one account an admin **pinned**;
- several accounts under one name count only when identity resolution already maps them all to one developer (one person, two Jira accounts); otherwise the entry is **ambiguous** — a gap until an admin pins one. Two people sharing a name is not something a name can settle, so nothing is guessed;
- an account claimed by two entries makes both a **conflict** gap, so no worklog is counted for two names;
- once matched to a developer, every Jira account identity resolution maps to that developer counts (the rollup every other board uses);
- an unmatched name is offered **suggestions** (accounts whose name contains every word of it, or the reverse) that an admin must click to pin — never applied on their own.

The Jira directory matched against is every account SprintIQ has seen — persisted Jira identities plus every worklog author, resolved with `resolveJiraPeople` (read-only, as under "Identity").

**Conditions, restated where they change.**

- *Condition 1* now also covers the list: `GET/POST/PATCH/DELETE /dashboards/sprint-health/people` are admin-only, every mutation is audited (the global `AuditInterceptor`), and removal is soft. The Efforts view audit records the **names shown** (it recorded developer ids).
- *Condition 3:* everyone on the list, **A–Z by the name on the list** — never ordered, totalled or graded by any figure.
- *Condition 4:* bots, anonymized accounts, admin identity exclusions and live Watchlist exclusions are still suppressed — counted, never named. "Unresolved roster entries" no longer exist as such: a name that cannot be settled to an account is shown as a **gap row** stating why (no figures), because it is a name an admin wrote down, not an identity row that might be noise.
- *Condition 5:* a gap row carries a `null` series, never zeros; the page discloses how many listed people are gaps or suppressed, and how many worklogs in range are counted in no row (by people not on the list, suppressed people, or listed people whose account is not settled; it disclosed "unattributed" worklogs).
- Conditions 2 and 6 are unchanged; `EFFORTS_RULE_TEXT` now names the list and how it is matched.

**Consequences.** A larger page (77 rows on the reference tenant). A name's match improves as identity data does, with nothing persisted. Additive migration `20261202100000_sprint_health_people` (one table), applied manually like every other. The list starts empty on deploy; an admin pastes the names on the People tab (a pasted column's header and blank lines are ignored).

**Still needs this decision taken again:** showing Efforts or the list to another role, adding another per-person figure, or ordering by a figure.

## Amendment 2026-12-08 — CSV export

**Decided 2026-12-08 by the product owner**, who asked for an export button on Sprint Health → Efforts so the page's data can be taken away as a CSV file.

**What changes — where the figures can go.** An admin can download the selected sprint's Efforts as a CSV: **Export CSV** in the page's filter bar → `GET /dashboards/sprint-health/efforts/export?sprint=` (`InsightsController.sprintEffortsExport`, file built by `backend/src/metrics/sprint-efforts-csv.ts`). It covers the **whole elapsed sprint** — every IST day from the sprint's start to today (or its end) — not the week on screen; an explicit `from`/`to` (IST date keys) narrows it, clamped like the page's. Nothing else about who is named or what is shown changes: the file is the page's own view (`SprintHealthDetailService#efforts`), with the same people, order, gaps and disclosures.

**Conditions, carried into the file.** A file is read without the page around it, so the page's conditions travel inside it:

- *Condition 1:* admins only (`@Roles(Role.ADMIN)`), and **every download is audit-logged before the file is produced** — `dashboards.sprint_health.efforts.export`, target the sprint, metadata the format, day range and names shown. The row is written with the strict `AuditSink#recordStrict` (the default `record` logs and swallows a failed write, which would let the file out unaudited), so a failed audit write produces no file; the endpoint refuses (`503`) if no strict-capable sink is wired. An unknown sprint is a `404` with no audit row.
- *Condition 2:* the rule (`EFFORTS_RULE_TEXT`) is written into the file, below the table, with the sprint, the range, the unit and the generation time.
- *Condition 3:* rows in the view's A–Z order, never re-sorted; **no totals** — no total column, no total row.
- *Condition 5:* a gap row has **empty** day cells and states why (the People tab's own wording), never zeros; the disclosures that apply are written in as `Note` rows.

**Format.** Header row first (`Person, Jira match, <one column per IST day>, Note`), then one row per person in decimal hours (2.5 = 2h 30m; a quiet day is a real `0`), then a blank line and the notes. UTF-8 with a BOM and CRLF line endings, so Excel reads it as written. Text a spreadsheet would run as a formula (leading `=`, `+`, `-`, `@`, tab, CR) is prefixed with `'`, since list names are typed by admins. The view now also carries the sprint's Jira name (`sprintName`) so the file can name it.

**Still needs this decision taken again:** scheduling, emailing or posting the file, exporting to another role, adding per-person totals or another per-person figure, or ordering by a figure.

## Amendment 2026-12-09 — the sprint sets only the dates

**Decided 2026-12-09 by the product owner**, after an investigation of one listed person's 1–2 Dec hours: two of his subtasks sat under a story that was in the backlog until a planner added it to the sprint on 8 Dec, so 3h on 1 Dec and 1h on 2 Dec were missing from the page for a week and then appeared on those past days. Collection was not at fault — every worklog was stored within 5 minutes of being entered. The scope was. The product owner first chose to count subtasks and bugs wherever their story sat, then set sprint linking aside altogether: **a worklog started within the window counts toward the effort.**

**What changes — which worklogs count.** Every worklog started on the window's IST days, by a person on the list, counts — **whatever item it is on** (any type, any project) and whatever sprint that item is in, or none. The selected sprint now supplies only the dates (its elapsed window, a week per page). Planning a story into or out of the sprint no longer changes anyone's figures, and past days move only when someone logs or edits time. On the reference tenant's Sprint-26-12 (1–9 Dec, all authors), sprint-item scope covered about 1,590h; the time window covers 2,473h — 2,288h on subtasks (721h of it outside the sprint), 173h on bugs (162h outside) and 12h on stories.

**How.** `SprintHealthDetailService#efforts` reads the tenant's worklogs by IST day (`planning_worklog` is indexed on `(tenantId, startedAt)`) and no longer reads the sprint's items. No migration.

**Conditions, restated where they change.**

- *Condition 2:* `EFFORTS_RULE_TEXT` now says every worklog started on the sprint's days counts, on any item, and that the sprint sets only the dates.
- *Condition 5:* the disclosures that described sprint scope are gone — `itemsInScope`, and `worklogsUncounted` (with every worklog in the tenant in range, "counted in no row" would mostly count people who are not on the list; a listed person whose account cannot be settled is still a gap row, which is what that note existed to surface). `itemsWithoutWorklogSnapshot` now counts Jira items anywhere in the tenant never collected with a complete worklog set — any could hold uncounted hours. Gap rows and suppressions are unchanged.
- Conditions 1, 3, 4 and 6 are unchanged: admins only and audited, A–Z with no totals, suppressions first, lineage through the raw-event store.

**Consequence.** Two sprints whose windows overlap show the same person-days on both pages. Each page is a per-person daily record and nothing sums across sprints. The page no longer answers "how much was logged on this sprint's work" — only "how much did each person log on these days".

**Still needs this decision taken again:** any of the changes the earlier amendments reserve (another role, a per-person total, ordering by a figure, scheduling or sending the file).

## Amendment 2026-12-17 — the list also scopes the board's Daily check-ins

**Decided 2026-12-17 by the product owner**, who asked that the Sprint Health board's Daily check-ins be about the developers on Sprint Health → People.

**What changes.** `GET /api/team-activity/check-ins` resolves the people list with the same `SprintHealthPeopleService.resolve` the Efforts page uses, and the grid's rows become the list's entries (`scopeToPeopleList`, `backend/src/metrics/sprint-check-ins.ts`). A sub-task status change counts for the entry whose Jira accounts include its author (`jiraSourceKeyOf`), or — when the author's account was never seen as an assignee or worklog author — the entry whose developer the author bridges to. The figure is unchanged: distinct sub-tasks moved per person per IST day. While the list is empty the grid keeps its old population (everyone who moved a sub-task), and the response says which it is (`population`).

**Why this is not a new exception.** The grid was already an attributed per-developer view on the Sprint Health board (the 2026-09-07 decision), shown to every board viewer. Nothing new is measured; only who is shown changes — and a name on the grid is now the name on the list, which board viewers therefore see. That is the one sense in which this shows the list to another role, and it is the part this amendment decides.

**Conditions.**

- Suppressions are honoured before anyone is named, as on Efforts: bots, anonymized accounts, admin identity exclusions and live Watchlist exclusions are counted, never named. The grid's own exclusions (Jira accounts an admin excluded, Jira's automation) still apply first.
- A listed person with a settled account and no moves reads 0 on the days that happened; an entry whose Jira account cannot be settled is a **gap row** (counts and total `null`, the reason stated), never zeros.
- The grid discloses the list population, gaps, suppressed people and the sub-task status changes on the page's days made by people not shown (`transitionsUncounted`).
- Order is unchanged from 2026-09-07 — busiest first, because the grid is an activity picture; gaps sort last, A–Z. Efforts stays A–Z and is unaffected.
- The list itself (the People tab, its suggestions and pins) stays admin-only; the check-ins response carries no suggestions, pins or Jira account names.

**Still needs this decision taken again:** using the list on any other board, notification or export, or exposing its match details to non-admins.

## Amendment 2026-12-21 — Daily check-ins show only the people involved in the selected projects

**Decided 2026-12-21 by the product owner**, who reported that the grid did not follow the board's project selection: every name on the list was a row whatever projects were picked, so people from other projects read 0 every day. The direction: "include only those developers in the daily check-ins list who have had at least one ticket involved with the corresponding project in the sprint window".

**What changes.** The 2026-12-17 amendment's rows narrow to the listed people **involved** in at least one ticket of the selected projects in the sprint — any item the sprint holds in those projects, of any type, plus the sub-tasks of those items. Involved means either of these (`involvedEntryIds`, `backend/src/metrics/sprint-check-ins.ts`):

- **Assignee:** the person is the ticket's current assignee.
- **Status changer:** the person changed the ticket's status on any day of the sprint's planned window. The window covers the whole sprint, not just the page's week, so the rows stay the same from week to week.

People are matched to the list as moves are: by Jira account, else by the developer the account bridges to. The figure is unchanged: distinct sub-tasks moved per person per IST day.

**Conditions.**

- **Quiet people still read 0.** An involved person with no moves this week reads 0 on the days that happened; they are never left out for being quiet.
- **Uninvolved people are counted, not named.** Listed people who are not involved are counted in `roster.notInvolved` and disclosed under the grid.
- **Gap rows are no longer shown.** A list entry with no settled Jira account cannot be tied to any ticket, so the 2026-12-17 gap row is gone. Such entries are counted in `roster.gaps` and disclosed. They are never zeros and never guessed.
- **Unchanged:** suppressions, the disclosure of status changes by people not shown, and the grid's busiest-first order.

**Still needs this decision taken again:** everything the 2026-12-17 amendment lists.

## Amendment 2026-12-21 — the list also scopes the Code Commit Activity people counts

**Decided 2026-12-21 by the product owner**, who signed off the Code Commit Activity tile definitions in the sprint verification plan: "only those mentioned in the SprintIQ People page" count as people, and the list "can name people".

**What changes.** The Sprint Health board's first commit-activity tile — developers who committed, of N assigned — counts only entries on Sprint Health → People while the list has entries (`scopeActivityToPeople`, `backend/src/metrics/sprint-commit-activity.ts`). A committer counts for the entry whose developer the commit is attributed to; an assignee for the entry owning its Jira account, else the entry whose developer the account bridges to — the same matching the Daily check-ins grid uses (`listMembership`, `backend/src/metrics/sprint-health-people.ts`). While the list is empty both counts keep their old population, and the response says which it is (`population`). METRICS.md `sprint_commit_activity` rule 2.

**Conditions.**

- The tile shows **counts only**: the response carries no list names, entry ids, Jira account names, suggestions or pins. Its disclosure line gives the number of listed people counted, gaps, suppressed entries, listed people with no GitHub identity, and committers and assignees not on the list — numbers, never names.
- Suppressions are honoured exactly as on Daily check-ins: suppressed entries are counted, never counted as people; gap entries are never counted and never read as zeros.
- The same list scopes the people side of the admin-only sprint verification ([ADR-0017](0017-sprint-metric-verification.md)), whose drill-down may name the listed people behind a discrepancy to admins — the "can name people" part of this decision.

**Still needs this decision taken again:** using the list on any other board, notification or export, showing the names behind the tile's counts to non-admins, or exposing the list's match details to non-admins.
