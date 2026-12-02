# ADR-0009: Attributed daily commit digest to Microsoft Teams

- **Status:** Accepted — implemented 2026-09-18; amended 2026-10-19, 2026-11-03, 2026-11-04, 2026-11-16 and 2026-12-02
- **Date:** 2026-09-18
- **Deciders:** Product owner
- **Related:** [CLAUDE.md](../../CLAUDE.md) ("Metrics are ethics-first"), [features/NOTIFICATIONS.md](../features/NOTIFICATIONS.md), [api/README.md §8](../api/README.md), [security/AUTH-AND-RBAC.md §5](../security/AUTH-AND-RBAC.md), [METRICS.md `sprint_productivity_grade`](../features/METRICS.md) (the first, and until now only, exception to this rule)

## Context

CLAUDE.md's "Metrics are ethics-first" rule is a default-deny: individual-level output is team/aggregate by default, and a feature that names a specific person for something they did or did not do requires an explicit, documented product decision before it ships — not an implementation detail an engineer settles alone. One exception exists to date, decided 2026-09-07 for the Sprint Health board: an attributed per-developer table and a grade, computed from tickets/PRs/reviews and never from LOC, with the rule it is computed from displayed alongside it.

A new request arrived independent of that board: a named roster of tracked developers, checked every working morning, with anyone showing no delivery signal on the previous working day listed by name in a Microsoft Teams channel. This is squarely inside the rule it must clear — it attributes an absence to named individuals and broadcasts it to a group, which is a stronger claim than a dashboard table a manager opens on request. It does not inherit the 2026-09-07 decision; that decision covers one board, not this notification, and CLAUDE.md is explicit that a leaderboard-shaped feature needs its own decision taken again.

## Decision

**Ship the daily commit digest as a second, independent exception to the ethics-first rule, decided 2026-09-18, and conditioned the same way the first one was: the rule the list is computed from ships with it and is displayed in the message itself.**

Three conditions are load-bearing, not advisory, and are enforced in code rather than left to operating discipline:

1. **The rule is displayed in every card, every time.** `buildDigestCard` (`backend/src/collectors/delivery/digest-card.ts`) renders a fixed rule line on every send — including the all-clear and every withheld outcome. As of a 2026-09-28 footer-length product decision this is a single subtle line — "Counts commits and PRs opened only — reviews and Jira aren't counted." — naming what counted (a commit or a pull request opened, the same signals as the Activity Overview board) and stating explicitly that code review and Jira activity do **not** count. The earlier version of this line was a longer paragraph that also spelled out the merging-earlier-work case and the suppression list (bots, admin-excluded accounts, developers on recorded leave) in prose; those facts still hold (§3, Consequences below) and are still condition-enforced in code (`evaluateRoster`), they are just no longer restated in the card's footer text. What this condition requires is unchanged: this is the text that makes the message defensible to the person named in it, and it is not something a future change can quietly drop from the card without also removing the compliance this ADR records. **Relaxed for the Teams card by the [2026-11-03 amendment](#amendment-2026-11-03--the-rule-line-leaves-the-teams-card):** the card no longer shows the line, but the rule still ships with the list on the admin Watchlist.
2. **Suppressions are honoured, not bypassed.** `evaluateRoster` (`backend/src/metrics/no-commit-detection.service.ts`) subtracts live `WatchlistExclusion` rows, `isBotDeveloper`, `AttributionIndex.excluded`, and `isAnonymizedAccount` before anyone can be named — reusing the same predicates the Watchlist already applies rather than a second implementation that could drift from them. A roster entry identity resolution cannot place is reported as `unresolved` and never named as inactive.
3. **Every run is recorded and audited.** `NoCommitDigestRun` (one row per tenant per reported day) is lineage for a message that names people: outcome, the exact list sent, who was unresolved, who was withheld as `incomplete`, and the reason, so "why was I on Tuesday's list?" is answerable after the fact. Every send additionally writes an `AuditLog` row with `actorType: 'system'` (`NotificationsService.runNoCommitDigest`), which CLAUDE.md requires for outbound notifications independent of this ADR.

The list is never ordered by volume — alphabetical by display name, always, the same constraint the Watchlist enforces and for the same reason: a volume ordering converts a prompt-to-check-in into the leaderboard the ethics-first rule forbids.

**This decision does not extend to any other notification.** It covers this one attributed list, sent to this one channel, computed from this one rule. A second attributed notification — a different channel, a different signal set, a different cadence — requires its own decision under the same rule, taken again, not inherited from this one or from 2026-09-07.

## Amendment, 2026-10-19 — the same list in the app, admins only

**Decision (product owner, 2026-10-19):** the list this ADR permits in one Teams channel may also be shown in the app, as a card on the Engineering Activity Watchlist, **to admins only**. The ask was a visible list of who showed no delivery signal on the previous working day; until now it existed only in the channel, which on the reference tenant had the digest switched off.

It inherits this ADR's three conditions unchanged, and they are enforced the same way:

1. **The rule ships with the list.** The card displays the identical rule sentence as the Teams card, both read from one constant (`backend/src/common/digest-rule.ts`), so the two surfaces cannot drift.
2. **Suppressions are honoured.** The card is computed by `NoCommitDetectionService.detect`, the digest's own detection, including every withhold gate, so it names exactly who the digest would name and withholds whenever the digest would. Unresolved and incomplete roster entries are reported, never named.
3. **Every view is recorded.** `GET /dashboards/developer-activity/watchlist/previous-day` is `@Roles(Role.ADMIN)`, read-only (no run row, no message), and writes an `AuditLog` row (`dashboards.watchlist.previous_day.view`) for every view.

It adds one thing the channel cannot do: when a Teams card was sent for the day, the view lists anyone that card named who **now** shows a signal for that day — usually work pushed after the digest's 09:30 IST read (10:30 until 2026-10-30, when the send moved an hour earlier — a schedule change only, not a new decision). The correction is visible to admins without posting a second message to the channel.

Scope stays narrow. This amendment covers one admin view of this one list. Showing it to any other role, on any other board, or in another channel needs the decision taken again; it does not extend to the Watchlist's recency buckets, which remain a separate, earlier surface.

## Amendment, 2026-11-03 — the rule line leaves the Teams card

**Decision (2026-11-03, requested by Rohan R Venugopal; pending product-owner sign-off on PR #61):** the Teams card no longer shows the rule line ("Counts commits and PRs opened only — reviews and Jira aren't counted."), in either the Adaptive Card or the HTML `text` field. The ask was a shorter channel message: a bold "GH activity check as on <day>" heading, then "Below developers had no recorded activity in GitHub **<org>** organisation:" and the names.

This relaxes condition 1 for the card only:

1. **The rule still ships with the list, but not on the card.** It is unchanged, still displayed beside the same list on the admin-only Watchlist view (2026-10-19 amendment, which keeps its condition 1 in full), and still documented in [features/NOTIFICATIONS.md](../features/NOTIFICATIONS.md). The lead-in line names the source, "recorded activity in GitHub", so the card still says where the signal came from, though not that reviews and Jira don't count.
2. **Conditions 2 and 3 are unchanged.** Suppressions are honoured before anyone is named, the four withhold gates still apply, the list stays alphabetical, and every run is recorded and audited. The unattributed-commits disclosure line also stays.

**The cost, stated plainly.** §Consequences below says condition 1 "is not decoration", because "no tracked signal yesterday" is not "did no work". That is still true, and channel readers now see the names without the rule. A developer who spent the day reviewing code, or merged a PR opened earlier, is named with nothing on the card explaining why. The mitigation is that the rule is one click away on the Watchlist for admins, and that the message is a prompt to check in, not a finding.

Scope stays narrow. This amendment changes only what the Teams card displays. It does not change the active-set definition, who is named, the channel, the Watchlist (which must keep showing the rule), or any other surface. Putting the rule back on the card needs no new decision; removing it from the Watchlist, or extending this relaxation to any other attributed surface, needs the decision taken again.

## Amendment, 2026-11-04 — only commits that changed files count

**Decision (2026-11-04, requested by Rohan R Venugopal; pending product-owner sign-off):** the rule the list is computed from narrows. A developer counts as active on a day only with a **non-merge commit that changed files**: `parentCount` ≤ 1 or unknown, and lines added + deleted > 0 or files changed > 0 (`isSignalCommit`, `backend/src/metrics/developer-activity.service.ts`). Opening a PR, merging one, merge commits and empty commits no longer count. The trigger was a real case on the reference tenant: a developer with no commits on 3 Nov was left off the list because they opened and merged one PR that day.

Why the edges fall where they do:

- **Merge commits do not count, whatever their line count.** A merge's stats are the merged branch's lines a second time, credited to whoever merged — 2,352 of 2,412 merges in a 30-day sample carried lines, so a line filter would have counted almost every merge. Squash and rebase merges are ordinary single-parent commits and still count, usually for the PR's author.
- **A commit that changed files but no lines counts.** Under the GraphQL transport the line count arrives inline with the commit, so 0 is a fetched answer, not a missing one. In the same sample, 50 of 54 zero-line non-merge commits reported files changed (report templates — binary or rename-only edits): real work.
- **Commits whose stats were never collected** can only arise under the REST transport, from push webhooks (deferred), or from data collected before GraphQL was switched on. Under REST such a commit reads as empty and its author can be named; the GraphQL transport is therefore a precondition for this rule being accurate.

**Parity is kept, not broken.** The change is made in the one shared function, so the Activity Overview's "Active developers" tile and roster, the admin Watchlist's previous-day card and the Teams digest all move together — exactly as §Consequences requires ("made in the Overview first and inherited by the digest"). The Overview roster is now filtered to the same set, so a PR-only or merge-only person has no row, while team totals still count their PRs and merges. The Watchlist's recency buckets are a separate, earlier surface (2026-10-19 amendment) and are unchanged; they still count PRs, merges and reviews.

**Conditions 1–3 are unchanged in substance.** The rule text is updated to match — "Counts commits that changed files only — PRs, merges, reviews and Jira aren't counted." (`DIGEST_RULE_TEXT`) — and still ships beside the list on the Watchlist. Suppressions, withhold gates, alphabetical order, run records and audit are untouched. The invisible-commit (`committedAt` null) check applies the same rule, so an invisible merge withholds nobody.

**The cost, stated plainly.** More people are named: anyone whose day was reviewing, opening or merging PRs, or merging branches. That widens the cost §Consequences already accepts for reviewers to PR and merge work, and the card no longer says so (2026-11-03 amendment). It is a product decision about what "activity" means for this list, not a defect.

## Amendment, 2026-11-16 — every included GitHub organisation

The digest and its admin-only Watchlist view cover every *included* GitHub organisation of the tenant ([ADR-0013](0013-multiple-github-organisations.md)), decided by the product owner on 2026-11-16. A tracked developer counts as active with a qualifying commit in any included organisation. The rule (`activeDeveloperSet`, `DIGEST_RULE_TEXT`), suppressions, alphabetical order, withhold gates, run records and audit are unchanged; the card's lead-in names every included organisation; the gate requires every included organisation to be covered; the Watchlist adds a scope line when more than one organisation is included. A newly added organisation joins once its first seeding and full sweep complete.

## Amendment, 2026-12-02 — an Excel report of the same list over a chosen window, admins only

**Decision (2026-12-02, requested by Rohan R Venugopal; pending product-owner sign-off):** the list this ADR permits may also be downloaded as an Excel report, **by admins only**, from Engineering Activity → Developers with No GH-Recorded Activity. The admin picks a From and a To date. The sheet lists the tracked developers down the side and every weekday in that window across the top (weekends are left out). A cell is green when the person committed that day and red when the digest would have named them. The ask was one place to see a stretch of days, instead of one card per day.

It is a new surface for the same list, not a new list, and it inherits this ADR's conditions:

1. **The rule ships with the list.** The sheet opens with `DIGEST_RULE_TEXT`, the same constant the Watchlist displays.
2. **Same detection, same suppressions.** Each weekday is computed by `NoCommitDetectionService.detect`, so a red cell is exactly a name that day's digest would carry. A day the digest would withhold (any withhold gate, including the implausible-share gate that covers holidays) is grey for everyone, never red. A person whose data is incomplete is grey. Unresolved, bot, anonymized and admin-excluded accounts are never rows. Unresolved-roster and unattributed-commit counts are disclosed per day in the sheet's notes.
3. **Every download is recorded.** `GET /admin/notifications/no-commit-digest/commit-report` is `@Roles(Role.ADMIN)`, writes no run row and posts nothing, and writes an `AuditLog` row (`notification.commit_report.download`, naming the admin and the window) **before** the file is produced. If the audit write fails, no file is returned.

Two limits are part of the decision:

- **No earlier than the audit route can vouch for.** The digest's audit-coverage gate asks only whether a full branch sweep has run *since* a day ended, so a day from before an organisation was connected would pass it and mark that organisation's developers red for commits SprintIQ never collected. The window therefore cannot start before the latest included organisation's first successful full sweep (`GithubAuditSyncService.coverageFloor`). On the reference tenant that is 17 November 2026, when NHWebsite joined athmahealth. The window must also end on a finished day.
- **At most 31 days per file**, since every weekday is a full detection.

Rows are alphabetical. There is no totals column and no per-person count, so the sheet cannot be sorted into a ranking by what it contains.

**The cost, stated plainly.** A file leaves the app. Once downloaded it can be forwarded without the audit trail following it, and a month of red cells reads more like a record about a person than a single morning's prompt to check in. The mitigations are the admin-only route, the audited download, the 31-day cap, and the rule printed in the file itself. The §Consequences caveat applies in full: "no qualifying commit" is not "did no work".

Scope stays narrow. This amendment covers this one admin download of this one list. Scheduling it, emailing it, posting it to a channel, showing it to another role, lifting the cap, or adding totals or other per-person figures needs the decision taken again.

## Consequences

**What parity with the Activity Overview board costs, stated plainly rather than discovered later as a bug.** The active-set definition is deliberately identical to the Overview's `developersWithSignal` — a commit or a pull request opened in the window, nothing else — so the digest and the dashboard a reader opens to check it can never disagree about the same person on the same day. That parity is the point (one definition, one number, no explaining why two SprintIQ surfaces disagree), and it has a real cost: **a developer who spent the day reviewing code is named on the list**, because pull-request reviews are not in the Overview's signal set. So is someone who merged work they opened a week earlier, since the PR-opened window is keyed to `openedAt`, not `mergedAt`. Neither is a defect to be patched quietly here — widening the signal set is a real improvement, but it must be made in the Overview first and inherited by the digest, never added to the digest alone, which is exactly how the two would drift apart again (the codebase has already paid for that mistake once, recorded against `planningGapDevelopers` disagreeing with the Watchlist on real data).

This is why condition 1 is not decoration: "no tracked signal yesterday" is not "did no work," and the card must say so in the same breath it names anyone.

**Four withhold gates exist because a false claim about absence is worse than a late one.** A visibly broken collector pipeline (`withheld_stale_data` — an active connection erroring, never synced, or silent longer than `MAX_COLLECTOR_SILENCE_SECONDS`, 24h), an unevaluable roster (`withheld_unevaluable`), a truncated commit read (`withheld_truncated_read`), and an implausible flagged share above 80% (`withheld_implausible`, covering the public-holiday case SprintIQ has no calendar for) each withhold the named list rather than risk naming people on data the pipeline cannot stand behind. All four still post — a card with a reason, not silence — because a daily job whose liveness cannot be observed stops being trusted, and this ADR's compliance also depends on the digest actually running where it says it will. `withheld_stale_data` deliberately does **not** gate on the collection-completeness watermark (`Connection.collectedThroughAt`/`incomplete`) — that field is null on a healthy tenant for reasons unrelated to whether commits arrived (a connection mid-PR-backfill), which made an earlier version of this gate withhold unconditionally on a real deployment; see [features/NOTIFICATIONS.md](../features/NOTIFICATIONS.md) §4 for the measured evidence and the corrected rule.

**A failed run is not auto-retried.** A list of yesterday's names arriving a day late is worse than no list; recovery is a deliberate re-run (`force`), not an automatic one.

**Roster membership is data, not a statement about a person's employment.** `TrackedDeveloper` is an editable table for the same reason `DeveloperRole` and `WatchlistExclusion` are — an admin adds a joiner without a deploy — but the table's own docblock is explicit that it is not a judgement about whether someone is working; only `WatchlistExclusion` and the suppression predicates say who is exempt from evaluation, and taking someone off the roster entirely is meant to be rare.

## Alternatives considered

**Wait and fold this into the existing Sprint Health exception.** Rejected. The two features name individuals for different reasons, to different audiences, on different cadences, and CLAUDE.md's rule is explicit that a ranking-shaped feature does not inherit an earlier exception's cover. Treating 2026-09-07 as blanket permission for any future attributed feature is exactly the drift the rule exists to prevent.

**Report a count only, no names.** Considered and rejected as not meeting the actual request: a named roster exists specifically so a team lead knows who to check in with, and a bare count without the compliance conditions above would have been a weaker feature achieving nothing the ethics constraint didn't already allow. The three withhold gates apply the "count only" shape automatically for the cases where names cannot be trusted — that is the fallback already built in, not a separate design.

**Widen the active set beyond the Overview's `developersWithSignal` (add reviews) rather than accept the false-positive cost.** Rejected for this feature in isolation. Doing so here, without also changing the Overview, would immediately break the parity guarantee that condition 1's rule text depends on being true, and would need its own decision about whether reviews belong in the Overview at all — out of scope for shipping this digest.
