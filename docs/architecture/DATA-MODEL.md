# SprintIQ Data Model & Delivery Graph

Authoritative reference for SprintIQ's logical data model — the raw-event store, the per-context domain models, and the **unified delivery graph** that is the platform's moat.

> See [PRODUCT-ARCHITECTURE.md](PRODUCT-ARCHITECTURE.md) for context (BC-5 Correlation, BC-8 Metrics, §12 Event Flow). This document defines *logical* entities, keys, relationships, and tenancy/lineage rules. It is database-engine-agnostic (target: PostgreSQL + `pgvector`); physical DDL and migrations live with the implementation.

---

## 0. Modeling principles

1. **Tenant-first.** Every persisted row carries `tenant_id`. No entity is global except the platform's own config. All queries filter by `tenant_id`.
2. **External IDs are strings.** IDs originating in source systems (`repo`, `pr_number`, `issue_key`, `commit_sha`, `build_id`, source logins) are stored as `VARCHAR` exactly as received. SprintIQ mints its own internal surrogate keys (ULIDs) for joins; it never re-mints external IDs as UUIDs.
3. **Facts are append-friendly + time-aware.** Domain entities keep current state *and* a status/transition history so flow metrics (cycle/lead time, blocked time) are reconstructable.
4. **Raw is sacred.** The raw event store is append-only and replayable. Normalized models are derived; they can be rebuilt from raw.
5. **Lineage everywhere.** Every normalized fact, metric value, and risk finding references the event(s) that produced it.
6. **Confidence is explicit.** Correlation links carry a confidence score and method; low-confidence/orphan links are surfaced, never hidden.
7. **Context ownership.** Each bounded context owns its tables. Cross-context references use internal IDs through interfaces/events — no foreign context reads another's tables directly (keeps the modular monolith extractable).

---

## 1. Layered model overview

```
                ┌──────────────────────────────────────────────┐
  collectors ►  │ RAW EVENT STORE (append-only, replayable)     │  BC-1
                │   raw_event(tenant, source, type, envelope...) │
                └───────────────────────┬──────────────────────┘
                                         │ normalize
        ┌────────────────────────────────┼────────────────────────────────┐
        ▼                ▼                ▼               ▼                 ▼
   PLANNING (BC-3)   CODE (BC-4)     CI/CD (BC-6)   QUALITY (BC-7)   IDENTITY (BC-2)
   project/epic/     repo/pr/        build/deploy/  scan/finding/    org/team/user/
   story/sprint      commit/review   release        quality_gate     developer_identity
        └────────────────────────────────┼────────────────────────────────┘
                                         │ correlate (BC-5)
                ┌──────────────────────────────────────────────┐
                │ DELIVERY GRAPH  (nodes + typed, scored edges) │  ★ moat
                └───────────────────────┬──────────────────────┘
                                         │ aggregate
        ┌────────────────────────────────┼────────────────────────────────┐
        ▼                                ▼                                 ▼
   METRICS (BC-8)                  RISK FINDINGS (BC-9)          ANALYTICS (BC-10)
   metric_value / rollup           rule_finding                 hotspot/ownership/network
        └───────────► RECOMMENDATIONS (BC-14) ◄── AGENTS (BC-11) ── MEMORY/EMBEDDINGS (BC-12)
```

---

## 2. Raw event store (BC-1)

| Entity | Key fields | Notes |
|---|---|---|
| `raw_event` | `id` (ULID, PK), `tenant_id`, `connection_id`, `source_system`, `collection_mode` (webhook/poll/backfill), `event_type`, `idempotency_key`, `occurred_at`, `collected_at`, `ingested_at`, `envelope` (JSONB), `processing_status`, `processed_at` | Append-only. **Unique** `(tenant_id, idempotency_key)` enforces effectively-once across webhooks and pollers. `envelope` keeps the full payload (forward-compatible). |
| `dead_letter_event` | `id`, `tenant_id`, `raw_event_id?`, `reason`, `payload`, `created_at` | Validation/processing failures for replay & alerting. |
| `github_copilot_sync` | `id`, `tenant_id`, `org`, `last_complete_day?` (DATE, UTC), `last_run_at?`, `last_status?`, `last_error?` | Implemented as `collectors_github_copilot_sync` ([ADR-0012](../ADR/0012-per-developer-copilot-usage.md)). The Copilot usage-metrics sync's cursor, unique on `(tenant_id, org)`. `last_complete_day` only ever covers days whose report was read whole; `last_status` is `ok` / `forbidden` / `not_found` / `rate_limited` / `no_token` / `error`, and `forbidden` almost always means token scope, SSO, or the org's "Copilot usage metrics" policy. Collector state, not a domain fact; the code context never reads it. |

`processing_status`: `received → normalized`, or `received → superseded` (stateful entities only; immutable facts, incl. `code.repo.lifecycle`, are always replayed). `normalized` only once every handler of the domain event succeeded; `received` past 5 minutes means stuck — the process died before publishing, or a handler threw — and is recovered by `IngestionService.recoverStuck`, which replays it or, when a newer event for the same entity was processed since, marks it `superseded` (api/README.md §3, §12 #76). While an event is `received`, `processed_at` records the last failed replay attempt. (`correlated`/`failed` are reserved, not written today.) Replay = re-publish the stored envelope.

---

### 2.1 GitHub audit sync (BC-1, [ADR-0010](../ADR/0010-github-audit-log-commit-discovery.md))

The third commit-discovery route's own state — all tenant-scoped, prefixed `collectors_github_`, with no FKs into other contexts. It stores no commit data itself: observed pushes land in `raw_event` (above) as `code.push.observed`, and discovered commits flow through the same pipeline into `code_commit` (§5) exactly like the walk and the PR harvest.

| Entity | Key fields | Notes |
|---|---|---|
| `collectors_github_audit_checkpoint` | `tenant_id`, `organization` (unique together since `20261116100000_multi_github_org`, [ADR-0013](../ADR/0013-multiple-github-organisations.md)), `seeded_at`, `checkpoint_at`, `last_run_at`, `last_status`, `last_error`, `running_since?` | One row per (tenant, organisation). `checkpoint_at` is the point the audit log has been completely read through — it only advances once a window's full event set is fetched *and* its work (pushes recorded, ranges queued) is durably persisted, never on a partial read. `seeded_at` marks the one-off pass that captured every active repo's branch tips before discovery could start computing diffs. `running_since` is the per-organisation run claim shared by the cron and the manual endpoint: set atomically when a run starts (only if null or older than 60 minutes — a stale claim from a crashed process is taken over), cleared in a `finally`; a run that cannot claim returns `skipped` without creating a run row. The row is created (organization only) on a tenant's first run so it can be claimed; `seeded_at`/`checkpoint_at` stay null until seeding completes. |
| `collectors_github_audit_run` | `id`, `tenant_id`, `organization?` (nullable; backfilled from the tenant's checkpoint by `20261116100000_multi_github_org`, always set on new runs; indexed `(tenant_id, organization, started_at)`), `mode`, `trigger` (`audit\|full_sweep`, default `audit`), `started_at`, `finished_at`, `window_from`, `window_to`, `status` (`running\|success\|partial\|failed\|seeded`), `counters` (JSONB — see api/README.md §3), `error` | One row per sync tick that got far enough to need one. Indexed `(tenant_id, started_at)` — read by the day report (below). A tenant with `GITHUB_AUDIT_SYNC_MODE=off`, one not configured for the audit route, one whose registered repos can't even be loaded, or a run that finds another run for the same organisation holding the claim (`running_since`, above) never gets a row at all — those outcomes (`skipped`/`failed`-before-create) are reported back to the caller/scheduler but never reach this table, so an absence of rows for a tick is not itself evidence of a failed run. **`trigger`** (migration `20261012120000_audit_sync_hardening`, completeness hardening, [ADR-0010](../ADR/0010-github-audit-log-commit-discovery.md) 2026-10-12 update) tells an ordinary audit-log run apart from a full-branch-sweep run (`GithubAuditSchedulerService.sweepTick`, `GITHUB_AUDIT_FULL_SWEEP_MINUTES`): every row written before this migration, and every row the audit cron/manual endpoint writes since, is `'audit'`; only `runFullSweep` writes `'full_sweep'`. A `full_sweep` row never carries a `window_from`/`window_to` (it never reads the audit log) and never moves `collectors_github_audit_checkpoint.checkpoint_at`/`seeded_at` — `status()`'s `lastFullSweep` and `coverageForDay`'s sweep check both filter on `trigger: 'full_sweep'`, `status: 'success'`, ordered/compared on `started_at`. |
| `collectors_github_repo_lifecycle` | `id`, `tenant_id`, `organization`, `document_id` (audit `_document_id`), `action` (`repo.create\|destroy\|rename\|transfer\|archived\|unarchived`), `repo_id?`, `repo_full_name` (name after the event), `previous_full_name?` (a rename's old name), `actor?`, `occurred_at`, `raw_event_id?` | GitHub repository lifecycle from each organisation's audit log ([ADR-0016](../ADR/0016-github-repository-lifecycle.md)), projected from `code.repo.lifecycle` events, so every row traces to its raw event. Unique `(tenant_id, document_id)`; indexed by `(tenant_id, repo_id, occurred_at)`, `(tenant_id, repo_full_name, occurred_at)` and `(tenant_id, organization, occurred_at)`. Read to explain a 404 on a connection's repository. |
| `collectors_github_push_range` | `id`, `tenant_id`, `run_id`, `connection_id`, `repo_full_name`, `ref`, `base_sha?`, `base_ref?`, `head_sha?`, `kind` (`moved\|new_ref\|deleted`), `audit_document_ids` (JSONB), `status` (`pending\|shadowed\|done\|failed`), `attempts`, `commits_found`, `already_present`, `ingested`, `truncated`, `commit_outcomes?` (JSONB), `last_error` | One row per moved/new ref per run — the consolidated Compare plan. `pending` is retried every run with no age cutoff until it succeeds or `attempts` reaches `GITHUB_AUDIT_MAX_RANGE_ATTEMPTS` (then `failed`); `shadowed` (a range a `shadow`-mode run completed) carries a 7-day replay window, applied only when the tenant switches to `ingest`. A `deleted` range is recorded `done` immediately — there is nothing to Compare. `commit_outcomes` is the per-SHA evidence: `[{ sha, outcome: ingested|alreadyPresent|wouldIngest }]` for every commit the range processed, written when the range finishes (`done`/`shadowed`) and on every partial exit (budget stop, detail failure, exception) together with `commits_found`/`already_present`/`ingested` so far — it is what the day report's `rangeDetails` exposes for shadow-mode acceptance. Indexed `(tenant_id, status)` and `(tenant_id, created_at)`. |
| `collectors_github_ref_tip` | `tenant_id`, `repo_full_name`, `ref`, `sha`, `seen_at`; unique `(tenant_id, repo_full_name, ref)` | The last-seen tip of every branch SprintIQ has observed, plus one synthetic `ref` row per repo marking its default branch. Diffing this against a fresh `matching-refs/heads` read is how the route learns which refs moved — the audit log itself carries no ref or SHA. |

---

## 3. Identity & tenancy (BC-2)

| Entity | Key fields | Notes |
|---|---|---|
| `tenant` | `id`, `name`, `plan`, `region`, `status` | Top isolation boundary. |
| `organization` | `id`, `tenant_id`, `name` | A tenant may map orgs/divisions. |
| `team` | `id`, `tenant_id`, `org_id`, `name` | Primary aggregation unit for metrics. |
| `user` | `id`, `tenant_id`, `email` (**globally unique**), `display_name`, `status`, `sso_subject?`, `roles[]` | Platform users (the people who log in). Email is globally unique — a user belongs to exactly one tenant, so login resolves the tenant from the user (ADR-0006). |
| `role` / `user_role` | RBAC | Roles: developer, team_lead, scrum_master, eng_manager, product_owner, cto, exec, admin. |
| `developer_identity` | `id`, `tenant_id`, `source_system`, `source_key`, `source_login?`, `email?`, `name?`, `canonical_developer_id`, `confidence`, `method`, `evidence` (JSONB), `linked_user_id?`, `excluded` | **Identity resolution**: maps many source identities (Git author, Jira account, SSO) to one canonical developer. Implemented as `correlation_developer_identity`, owned by BC-5 — GitHub (§3) and Jira assignees (§3.1); SSO is still open. |
| `developer` | `id`, `tenant_id`, `display_name`, `primary_team_id?` | Canonical person referenced by the graph & metrics. May or may not be a platform `user`. **Not yet implemented** — `developer_identity.canonical_developer_id` is the canonical person today (a login, or the git name/email where no account was matched). |
| `tenant_configuration` | `id`, `tenant_id`, `namespace` (`github`, `jira`, `llm`, `notifications`, `metrics`, `security`), `key`, `values` (JSONB), `secret_refs` (JSONB), `status` | Tenant-wide admin settings and policy defaults. Secret values are never stored here; only references to vault/KMS/env secret names. |
| `connection` | `id`, `tenant_id`, `source_system`, `name`, `config`, `secret_ref` (OAuth/app-install/PAT token), `webhook_secret_ref`, `sync_cursors` (JSONB), `rate_limit_state`, `status`, `last_sync_at`, `sync_lag`, `last_error`, `last_error_at`, `deleted_at?`, `deleted_by?`, `deletion_audit_event_id?` | BC-0 registry; one per Jira instance / GitHub org / etc. Holds collector credentials, webhook secrets, and per-entity poll cursors (all secrets by reference). `last_error` records why the most recent pass failed and is cleared on the next clean one — without it a rejected pass is indistinguishable from an idle healthy one, since both collect zero events and both stamp `last_sync_at`. `status` is `active` (collected), `deleted` (the GitHub repository was confirmed destroyed: `deleted_at`, `deleted_by` = GitHub login, `deletion_audit_event_id` = the audit log's `_document_id`; [ADR-0016](../ADR/0016-github-repository-lifecycle.md)) or `moved` (a renamed repo's retired alias connection); only `active` is polled or counted by freshness and the digest gate. |

> Identity resolution is a **core risk** (§16 R1). Links carry `confidence` and `method`; ambiguous matches are queued for review, not silently merged. Where no evidence can ever settle a case, an admin may state the answer explicitly — see §3.2.

**Why this entity is load-bearing, and how the GitHub implementation works.**

A git identity and a GitHub account are not the same thing. GitHub populates `commit.author.login` only when the commit's email is a *verified* email on some account; otherwise the commit arrives carrying a name and an email and no login, while the same person's pull requests always carry `user.login`. Without resolution, one human is two records: read models filtered on the raw login return nothing for them, and a dashboard renders "0 commits" as though it were a fact about the person. On the reference tenant this affected **19.2% of all commits across 19 git identities** (api/README.md §12 #22).

`source_key` is the stable identity of what was observed — `login:<login>` when the source resolved an account, `email:<lowercased email>` when it did not. `canonical_developer_id` is what the read models group by. The resolution ladder runs strongest-evidence-first and stops at the first rung that answers, so a weaker rule can never override a stronger one:

| Rung | `method` | `confidence` | Evidence |
|---|---|---|---|
| 0 | `admin_override` | 1.0 | A human stated it (§3.2). Applied last, so it overrides every rung below — including a confident one. |
| 1 | `github_login` | 1.0 | The source resolved the account itself. |
| 2 | `email_exact` | 0.95 | This exact email appears on a commit GitHub *did* attribute. Only unambiguous mappings are used — an address seen under several logins identifies no one. |
| 3 | `name_normalized` | 0.8 | The git author name normalizes to exactly one known login. Normalization drops a trailing `_<shortcode>` (GitHub Enterprise Managed User logins are `<name>_<shortcode>`, a shape no git `user.name` carries) and every non-alphanumeric. |
| — | `unresolved` | 0 | No evidence. Gets its own canonical id so its work is still counted and still selectable, and is recorded as an `unresolved_identity` orphan. |

Matching is deliberately **not fuzzy** — no edit distance, no token subsets, no initials expansion. Attributing one colleague's commits to another is a worse failure than leaving them unattributed, so a name normalizing to more than one login resolves to nothing and is queued as an `ambiguous_identity` orphan. Machine addresses (`noreply@github.com`, `*@users.noreply.github.com`, `*[bot]*`) are excluded from email matching entirely; treating one as a person's address would merge everyone who ever used it.

Resolution is pure in-database work over already-collected facts — no external API calls, so the collector boundary is untouched — and idempotent, so it re-derives rather than accumulating. It runs on the 30-minute correlation sweep and on demand via `POST /admin/configurations/correlation/resolve-identities`. Re-running matters: a developer is unresolvable until their first PR supplies a login, so the schedule is what turns a new joiner's back-catalogue of commits from nobody's into theirs.

### 3.1 The Jira arm (`source_system = 'jira'`)

Added 2026-08-25 (api/README.md §12 #40). Until then `source_system` was a hardcoded `'github'` despite the column existing for `github | jira | sso`, so a person's **commits** and their **assigned work** had no join between them — which is what Engineering Activity §Watchlist needs to report work happening outside the plan (DASHBOARDS.md §4.4.5).

**Worklog authors are not part of this pass** (2026-11-23, ADR-0014): `resolveJiraPeople` runs them through the same ladder and overrides at read time and writes nothing, so the assignee counts this table holds — which the Watchlist publishes as coverage — are unchanged by them.

`resolveJiraAssignees` observes the distinct `(assignee_login, assignee_name)` pairs on `planning_story` and matches them into the canonical ids the GitHub pass has already minted. It therefore runs **strictly after** that pass in the same sweep: against an empty or stale roster it would resolve nothing and record every assignee as unmatched, which the board then publishes as a collapsed match rate.

**The ladder, strongest evidence first:**

| Rung | Method | Confidence | Basis |
|---|---|---|---|
| 1 | `email_exact` | 0.95 | `story.assignee_email` equals an address the person is already known to commit under. A fact about a key unique per human, not an inference. |
| 2 | `name_normalized` | 0.8 | The Jira **display name** normalizes to exactly one canonical developer. |
| 3 | `name_normalized` | 0.8 | The **account reference** does — Jira Server instances often use the corporate username; on Cloud it is an opaque `accountId` that never matches. |
| — | `unresolved` | 0 | Left as `jira:<ref>`, namespaced so it can never collide with a GitHub login, and orphaned for review. |

Rung 1 is the one worth having, and it exists **only where the instance discloses the address**. Jira Cloud omits `emailAddress` from the assignee object unless user-profile visibility permits it (Atlassian's post-2019 GDPR default is to hide it), so `story.assignee_email` is routinely null and the ladder degrades to rungs 2–3 — which is exactly the behaviour that shipped before emails were collected. Null means *"Jira would not tell us"*, never *"this person has no email"*.

The email index is built from **resolved GitHub identities**, not raw commit rows, so an address the GitHub pass recovered counts too: someone committing as `357486@corp.example` whose git name matched their login is reachable under that numeric address. Two exclusions are load-bearing — **machine addresses** (a platform is not a person) and **any address seen under more than one canonical developer** (a shared team mailbox would otherwise fuse those colleagues).

Ambiguity on the name rungs is orphaned rather than guessed, for a sharper reason than on the GitHub side: a coin flip here credits one person's tickets to another *and* reports the wronged party as working off-plan.

**Existing rows need the reconciler, not a re-walk.** The Jira envelope's idempotency key derives from the issue's `updated` timestamp, so re-collecting an unchanged issue produces an identical key and is dropped as a duplicate before the projector sees it. `POST /admin/configurations/jira/reconcile-assignee-emails` fills them in, keyed on the **assignee** rather than the story — an email is a fact about a person, so one issue per distinct assignee teaches us the address for every issue they hold (~217 assignees across ~6,000 stories is 3 requests, not 60). That keying also bounds the failure case: on an instance that withholds emails, a story-keyed reconciler on the 10-minute schedule would re-ask about every assigned story forever.

Two invariants follow, and both are enforced in code:

- **A Jira `source_key` never becomes a bare canonical id.** An unmatched assignee gets `jira:<ref>`, namespaced so it cannot collide with a GitHub login — without which `resolveJiraIdentity({login: 'octocat'})` would silently *become* the developer `octocat`.
- **Every read that answers "whose commit is this" filters `source_system = 'github'`.** `aliasesFor`, `attributionIndex`, `listDevelopers` and `attributionCoverage` share this table; unfiltered, a Jira `accountId` would enter `AttributionIndex.byLogin` (the map commit attribution is looked up in) and would widen a developer's commit query with an identifier git has never seen. Tested per-read (api/README.md §12 #41).

Because the bridge is the weak link, everything derived from it publishes `assigneeCoverage` and distinguishes **unmatched** (`null`) from **nothing assigned** (`false`). Those look identical on screen and are opposite findings — a data gap versus the finding itself.

### 3.2 Admin overrides (`correlation_identity_override`)

Added 2026-09-16 (api/README.md §12 #52). The ladders in §3 and §3.1 merge only on evidence and refuse to guess, which is the right default and leaves two residues no amount of evidence can clear:

1. **Split people.** A developer who also commits from a personal laptop under a Gmail address, or from a machine whose git config carries an employee number (`a379031@CORPLPM000257.local`, `357486@narayanahealth.org`), produces a second entity with no evidential bridge to the first. Every rung correctly declines: no login, no shared address, and a name matching no known login.
2. **Non-developers.** Automation the bot heuristics miss, and Jira-only accounts that hold tickets and never commit. Neither belongs in a head-count and nothing in the collected data says so.

Only a human can settle either, so this table is where a human says it. **Since 2026-10-19 it is admin-managed in the app** (Configuration → Developer identities: possible duplicates by normalised name, merge with a required reason, remove; every change audited and re-resolved at once; `/admin/configurations/identity-overrides`). `scripts/apply-identity-overrides.ts` remains a one-off importer for restoring rows after a reset.

| Entity | Key fields | Notes |
|---|---|---|
| `identity_override` | `id`, `tenant_id`, `source_system`, `source_key`, `action` (`merge` \| `exclude`), `canonical_developer_id?`, `reason`, `set_by_user_id` | Implemented as `correlation_identity_override`. One statement per observed identity (`@@unique` on tenant + system + key); restating it updates the row. `source_key` is keyed exactly as `developer_identity.source_key`. |

Data rather than a code constant, for the same reason `developer_role` is: tenant-scoped, it names who decided, and an admin can change it without a deploy. `reason` is required — an unexplained merge is indistinguishable from a correlation bug six months later.

**Applied during resolution, not after it.** This placement is the whole design. `resolveTenant` re-derives every identity row from collected commits and PRs on each pass, so a merge applied afterwards — by hand, or by a one-off `UPDATE` — is undone by the next 30-minute sweep and certainly by a re-collection from empty. A merge applied through this table is re-derived along with everything else, which is what makes it hold.

| `action` | Effect | What it does **not** do |
|---|---|---|
| `merge` | Redirects which canonical developer the identity rolls up to. Records `method = 'admin_override'`, `confidence = 1.0`, and evidence naming the reason, the actor, and the conclusion it superseded. | Never invents an identity, never moves a commit row, never reaches in the other direction. The target is asserted, so a typo yields a developer with unexpected work rather than a silent loss. |
| `exclude` | Sets `developer_identity.excluded`, withholding the entity from pickers, head-counts, the Watchlist and the Sprint Health table. | Changes no attribution at all. The commits stay in every repo and LOC total, so no number moves when a rule is added or removed. |

`admin_override` sits level with `github_login` at confidence 1.0 and is applied **last**, overriding a conclusion the matcher reached on evidence as readily as one it could not reach at all. That ordering is deliberate: the cases this exists for are ones where the matcher is confidently wrong, so deferring to `github_login` would defeat the feature. Evidence retains `supersededMethod` and `supersededDeveloperId`, so an override is always distinguishable from a match the matcher made, and reversing it is a row deletion.

Three guards, all tested:

- A `merge` with no target is malformed, not an instruction to unmerge — the matcher's own answer stands. The alternative is a bad row quietly repointing someone's work at `undefined`.
- An unrecognised `action` is logged and dropped rather than guessed at; a typo must not become a merge.
- An excluded identity is **not** queued as an orphan. A question a human has already ruled on is settled, and leaving it queued asks a reviewer to re-decide it every sweep.

`excluded` is written on every pass rather than OR-ed with the stored value, so deleting the override row actually restores the person. A flag that only ever went true would make exclusion permanent and undiagnosable.

**Exclusion is not `watchlist_exclusion`.** They read similarly and mean opposite things. A Watchlist exclusion is a temporary statement that someone is away, carries a mandatory `expires_at`, and keeps that person in every commit, PR and metric figure. An identity exclusion is a standing statement that the entity is *not a person*, has no expiry, and is the same treatment bots and deprovisioned accounts already receive.

**Bots stay in code.** `copilot-swe-agent` (the login Copilot *authors* commits under, as distinct from the `Copilot` login its pull requests are opened under) and `root` (the container user a commit picks up when git has no configured identity) are global truths rather than statements about one tenant, so they live in `KNOWN_BOT_LOGINS`. The developer picker applies that list too: it previously filtered on `excluded` alone, which meant automation stayed selectable unless someone hand-wrote a row for it — unworkable for `root`, whose identity key is `root@<build-host>` and so differs per machine, so the next build host would reintroduce it.

**An evidence-based merge is not a durable one.** `nahid8n` was linked to `Nahid-Noushathu_athma` by `email_exact` and needed no override — until the database was cleared, after which it split back onto its own entity carrying 23 commits. The email index is built from commits GitHub *did* attribute, so it is only ever as complete as the current backfill, and a link that exists today can be absent tomorrow. Any merge that must hold across a re-collection has to be stated here, including ones the matcher currently gets right on its own.

**Name the identities, not the person.** A rule keys on one `source_key`, and people have several: Lohith commits under two git names from one address and also holds a Jira account; Shubham Jain has two corporate addresses plus a Jira account. Excluding one identity leaves the others on the roster under a different spelling, which reads as the rule having silently failed. The same trap catches source arms — three entities first ruled on as Jira-only turned out to have GitHub identities as well once the sweep widened from 195 repos to 299, and their Jira-keyed rules could never have reached those.


---

## 4. Planning context (BC-3 — Jira)

| Entity | Key fields | Relationships |
|---|---|---|
| `project` | `id`, `tenant_id`, `connection_id`, `external_key`, `name` | has many epics, sprints |
| `epic` | `id`, `tenant_id`, `project_id`, `external_key`, `title`, `status`, `target_date?` | has many stories |
| `story` | `id`, `tenant_id`, `project_id`, `epic_id?`, `external_key` (e.g. `PAY-2231`), `type` (story/bug/task/spike), `status`, `status_category`, `story_points?`, `assignee_developer_id?`, `releases[]`, `affects_releases[]`, `source_created_at?`, `created_at`, `resolved_at?` | has many subtasks; linked to PRs/commits via graph. `status_category` is the workflow-independent bucket (`new`/`indeterminate`/`done`) — status *names* are per-project and unbounded (a real site has `READY FOR ESTIMATION`, `Story has open defects`, `ACCEPTED IN UAT`…), so flow metrics classify on the category, never the name. **`source_created_at` (Jira's `fields.created`) is the item's real age; `created_at` is only when this row was inserted** — i.e. the backfill's run date. `lead_time` uses the former: measured from `created_at`, every item that existed before its first collection looks days old instead of months, and the resulting negative durations get silently filtered out rather than surfacing the error. Null for items collected before the field was requested, until the sync re-walks them — those are excluded from lead time and counted, never estimated. **`releases[]`** is Jira's `fixVersions` (where the item will be, or was, fixed) — the join target to `release.name`. **`affects_releases[]`** is Jira's `versions`, i.e. "Affects Version/s" — where a defect was *found*, a distinct question from `releases[]` that answers "bugs to be fixed in this RC" vs "bugs logged against this RC" while looking identical on screen if conflated (METRICS.md `release_candidate_scope`). Both empty (not null) on items collected before the corresponding field was requested, until the sync re-walks them. **`creator_login?` / `creator_name?`** (2026-11-23, ADR-0014) are Jira’s `creator` — who created the item, immutable at the source (unlike `reporter`), kept when a later event omits them; null until collected or backfilled. **`worklogs_collected_at?`** is when the item’s worklogs were last stored as a complete set — null means “never collected”, not “no worklogs”. |
| `subtask` | `id`, `tenant_id`, `story_id`, `external_key`, `status` | |
| `sprint` | `id`, `tenant_id`, `project_id`, `external_id`, `name`, `state`, `start_at`, `end_at` | has many stories (scope) |
| `release` | `id`, `tenant_id`, `connection_id`, `project_key`, `name` (Jira fixVersion name), `external_id?` (Jira version id), `released`, `start_at?`, `release_date?`, `archived`, `planned_release_at?`, `planned_set_by_user_id?`, `planned_set_at?` | Jira's project version (fixVersion) — implemented as `planning_release`, unique on `(tenant_id, project_key, name)`. **A Jira version carries exactly one date** (`release_date`, "expected to finish") and Jira overwrites it with the actual ship day the instant `released` flips true, destroying the plan at the exact moment "planned vs actual" becomes worth asking. `planned_release_at` is therefore **user input** — recorded via `PUT /api/dashboards/release-plan` (admin-only, audited, api/README.md §9) alongside who set it and when — and is the only write in an otherwise read-only feature. The source-owned columns (`external_id`, `start_at`, `release_date`, `released`, `archived`) are written exclusively by the `planning.version.upserted` projection; `planned_release_at`/`planned_set_by_user_id`/`planned_set_at` are written exclusively by the mutation above. The two paths write disjoint column sets on purpose, so a poll can never overwrite a plan Jira has no way to restore. `external_id` is null for a release first seen only as a bare fixVersion name on an issue (`Story.releases`), filled in once the version event for it arrives — a row can therefore exist before its dates do. **The `planning.version.upserted` projection still upserts on `(tenant_id, project_key, name)`, not on `external_id`** — re-keying it needs a migration and a uniqueness change, and has not been done. Consequently, renaming a Jira version's fixVersion name creates a NEW `planning_release` row rather than updating the existing one, orphaning the old row's `planned_release_at`/`planned_set_by_user_id`/`planned_set_at` (the recorded plan silently stops being read, since the RC panel resolves releases by current name). |
| `sprint_scope_change` | `id`, `tenant_id`, `connection_id`, `external_key`, `sprint_external_id`, `action` (added/removed), `changelog_id`, `changed_at`, `author_login?`, `author_name?` | **Basis for sprint_commitment_reliability and scope_creep.** Append-only sprint-membership timeline from Jira's own change log — implemented as `planning_sprint_scope_change`, replacing the interval-shaped `sprint_scope` design (`added_at`/`removed_at`/`committed` on one row): intervals must be *updated* on replay, which fights the replay-safe `createMany(skipDuplicates)` contract, so the event log is stored and membership-as-of-a-date is replayed at read time. One changelog entry touching several sprints (a move: removed A, added B) lands as one row per sprint, unique on `(tenant_id, connection_id, changelog_id, sprint_external_id)`. A story created directly into a sprint has no changelog entry — no `added` row plus current membership (or a later `removed` row) means "member since `story.source_created_at`". |
| `issue_status_history` | `id`, `tenant_id`, `connection_id`, `external_key`, `changelog_id`, `from_status?`, `to_status`, `transitioned_at`, `author_login?`, `author_name?` | **Basis for cycle/lead/blocked time.** Append-only. Implemented as `planning_issue_status_history`. |
| `worklog` | `id`, `tenant_id`, `connection_id`, `external_key`, `source_worklog_id`, `author_login?`, `author_name?`, `author_email?`, `started_at`, `time_spent_seconds`, `source_updated_at?`, `raw_event_id?` | Implemented as `planning_worklog` (2026-11-23, [ADR-0014](../ADR/0014-per-developer-jira-efforts.md)). Jira time logged against a work item, projected from `planning.issue.worklogs`. Unique on `(tenant_id, connection_id, source_worklog_id)`. **Not append-only:** worklogs are edited and deleted at the source, so a *complete* set from Jira replaces the issue’s rows (upsert present, delete absent) and an *incomplete* one only upserts — a partial read never deletes logged time. `started_at` is when the work was done as reported (it can be back-dated); `raw_event_id` is the lineage to the raw event the row was last written from. Keyed by Jira account, not by developer: attribution happens at read time. |

`external_key` (the Jira key) is the join target for correlation.

`issue_status_history` keys on `external_key` rather than a `story_id` foreign key, and carries the source system's own `changelog_id` instead of a `source_event_id`. Both follow from how the timeline is collected: transitions arrive attached to the issue in the same payload as the story itself, so keying on `(tenant_id, connection_id, changelog_id)` makes a backfill re-walk, a boundary re-poll, and a webhook for an already-polled transition all converge on one row. Inserting the same transition twice would silently inflate every duration derived from it, which is the failure mode this key exists to prevent.

---

## 5. Code context (BC-4 — Git)

| Entity | Key fields | Relationships |
|---|---|---|
| `repository` | `id`, `tenant_id`, `connection_id`, `external_id`, `full_name` (`acme/payments`), `default_branch` | has many PRs/commits/branches |
| `branch` | `id`, `tenant_id`, `repository_id`, `name`, `created_at`, `deleted_at?` | name parsed for issue keys |
| `pull_request` | `id`, `tenant_id`, `repository_id`, `external_number`, `title`, `state` (open/merged/closed), `author_developer_id`, `branch`, `base_branch`, `additions`, `deletions`, `changed_files`, `opened_at`, `first_review_at?`, `approved_at?`, `merged_at?`, `merged_by?`, `reviews_fetched_at?`, `commits_fetched_at?` | has many commits, reviews; **timestamps drive PR/review metrics**. `detail_fetched_at`, `reviews_fetched_at` and `commits_fetched_at` are **asked-about** markers, not filled-in markers — the distinction the unattended backfill sweep depends on (api/README.md §3.2). A PR with a genuinely empty diff stays at 0/0/0 and one merged by a since-deleted account has `merged_by` null forever; without a record that we already asked, both stay reconciler candidates permanently and get re-fetched every tick. `reviews_fetched_at` additionally separates "this PR genuinely had no reviews" from "we never asked" — the two are otherwise the same absence of `pr_review` rows, and conflating them reports incomplete collection as an alarming self-merge rate. `commits_fetched_at` does the same for `commit_messages`, which correlation reads as a Jira-key source: an empty list on a never-asked PR is collection absence disguised as "carries no key". Both stamped even when the fetch returned zero rows, because that is itself an answer. |
| `commit` | `id`, `tenant_id`, `repository_id`, `sha`, `message`, `author_developer_id`, `authored_at`, `additions`, `deletions`, `files_changed` | linked to PR & story via graph |
| `code_commit_branch` | `id`, `tenant_id`, `repo_full_name`, `branch`, `sha`, `first_seen_at`; unique (`tenant_id`, `repo_full_name`, `branch`, `sha`) | Which branches a commit has been seen on, merged or not (branch tracking, 2026-10-19, ADR-0010). Projected from `code.commit.branch_observed` by `CodeService` only; read only through `CodeService.branchesForCommits`. A commit on several branches has a row for each. A new branch is linked against the default branch, so a release branch and the branches cut from it carry earlier commits too: a row says the commit has been on the branch, not that it was made there. Ticket linkage therefore reads keys only from the branch with the earliest `first_seen_at` (2026-11-19, api/README.md §12 #72) |
| `pr_review` | `id`, `tenant_id`, `connection_id`, `repo_full_name`, `external_number`, `external_id`, `reviewer_login?`, `state` (approved/changes_requested/commented/dismissed), `comment_count`, `has_body`, `submitted_at` | review depth/latency/load. Implemented as `code_pr_review`. Addresses its PR by `(repo_full_name, external_number)` rather than a `pull_request_id` FK — external ids stay VARCHAR, matching every other fact here. Unique on `(tenant_id, external_id)` — GitHub's own review id — so a backfill re-walk and a later incremental poll converge on one row instead of inflating every count derived from it. Reviews are immutable once submitted, so there is nothing to update on conflict. `comment_count` is 0 until the inline-comments endpoint is collected (`review_depth` in METRICS.md); `has_body` is the available substantive signal and is **not** a substitute for it. |
| `copilot_usage_day` | `id`, `tenant_id`, `connection_id`, `org`, `day` (DATE, UTC), `github_user_id`, `login`, `interactions`, `generations`, `acceptances`, `loc_suggested_add`, `loc_suggested_delete`, `loc_added`, `loc_deleted`, `used_agent`, `used_chat`, `used_cli`, `used_coding_agent`, `ai_credits_used?`, `raw_event_id`, `collected_at` | Implemented as `code_copilot_usage_day` ([ADR-0012](../ADR/0012-per-developer-copilot-usage.md)). One user's Copilot activity on one UTC day, projected from `code.copilot.usage.reported`. Unique on `(tenant_id, org, day, github_user_id)`. **Last-wins by `collected_at`**: GitHub restates a day over ~3 days, and an older raw event replayed later must not overwrite a newer reading. GitHub lists a user only on days with activity, so absence means nothing was reported, never a zero GitHub asserted. Keyed by GitHub login/id, not by developer: attribution happens at read time through the identity index, the same as PR authors. `connection_id` holds the GitHub `tenant_configuration` id, because org-level metrics have no repo connection. The full source record stays in the raw event. |
| `copilot_report_day` | `id`, `tenant_id`, `connection_id`, `org`, `day`, `user_count`, `raw_event_id`, `collected_at` | Implemented as `code_copilot_report_day`. One row per UTC day whose users-1-day report was collected whole. This is what separates "nobody used Copilot" from "that day was never collected", and it is the freshness (`coveredThrough`) the Overview shows. A restated report deletes the `copilot_usage_day` rows of users it no longer lists. |
| `copilot_seat` | `id`, `tenant_id`, `connection_id`, `org`, `github_user_id`, `login`, `assigned_at?`, `last_activity_at?`, `last_activity_editor?`, `pending_cancellation_date?`, `observed_at`, `raw_event_id` | Implemented as `code_copilot_seat`. The org's current seat assignments, **replaced whole** on each `code.copilot.seats.observed` snapshot, so a removed seat disappears. Seats assigned to a team rather than a user are not stored. A truncated seat list is never ingested, because it would read as everyone past the cut-off losing their seat. |
| `file_change` | `id`, `tenant_id`, `commit_id`, `path`, `additions`, `deletions`, `change_type` | feeds hotspots/ownership |
| `code_owner` | `repository_id`, `path_pattern`, `developer_id` | CODEOWNERS for ownership analytics |

### 5.1 Repository identity (`repoId`, [ADR-0015](../ADR/0015-github-repository-identity.md))

A repository's name is not its identity (repos are deleted and recreated under the same name, and renamed). The GitHub repository id, a decimal string, is. Migration `20261130100000_github_repo_id_expand` adds `repoId TEXT` to:

| Table | Index added |
|---|---|
| `connections_connection` | `(tenantId, repoId)` |
| `code_pull_request` | `(tenantId, repoId, externalNumber)` |
| `code_pr_review` | `(tenantId, repoId, externalNumber)` |
| `code_commit` | `(tenantId, repoId, sha)` |
| `code_commit_branch` | `(tenantId, repoId, branch, sha)` |
| `collectors_github_ref_tip` | `(tenantId, repoId, ref)` |
| `collectors_github_push_range` | `(tenantId, repoId)` |

- **Nullable in A1.** New rows get the id from the envelope; history is filled by the backfill ([deployment/README.md §6.7](../deployment/README.md)). A repo confirmed unresolvable carries `legacy:{repoFullName}`.
- **Unique keys are unchanged in A1** and still name `repoFullName`. A2 makes `repoId` NOT NULL and moves the unique keys onto it, after which `repoFullName` is a display label only.
- A changed id on a connection means the repository was deleted and recreated: the connection's cursors are cleared and the walk restarts (`collectors.github_repo.regenerated`, audit-logged).

---

## 6. CI/CD context (BC-6)

| Entity | Key fields |
|---|---|
| `pipeline` | `id`, `tenant_id`, `connection_id`, `repository_id?`, `external_id`, `name` |
| `build` | `id`, `tenant_id`, `pipeline_id`, `external_id`, `status` (succeeded/failed), `commit_sha?`, `started_at`, `finished_at`, `duration_ms` |
| `deployment` | `id`, `tenant_id`, `environment`, `status`, `release_id?`, `commit_sha?`, `started_at`, `finished_at` |
| `release` | `id`, `tenant_id`, `repository_id?`, `version`, `published_at` |
| `environment` | `id`, `tenant_id`, `name`, `kind` (dev/stage/prod) |

DORA metrics derive from `deployment` (frequency, lead-time-to-deploy), `build`/`deployment` failure outcomes (change-failure-rate), and incident/restore signals (MTTR, future integration).

---

## 7. Quality & security context (BC-7)

| Entity | Key fields |
|---|---|
| `quality_scan` | `id`, `tenant_id`, `connection_id`, `repository_id?`, `commit_sha?`, `coverage`, `duplication`, `smells`, `complexity`, `scanned_at` |
| `quality_gate_result` | `id`, `tenant_id`, `scan_id`, `gate`, `status` (passed/failed), `conditions` (JSONB) |
| `security_finding` | `id`, `tenant_id`, `repository_id?`, `severity`, `rule`, `cve?`, `state` (open/resolved), `opened_at`, `resolved_at?`, `dependency?` |

---

## 8. The delivery graph (BC-5) ★

The graph is materialized as **nodes** (references to context entities) and **typed, scored edges**.

### 8.1 Nodes
A `graph_node` references an existing entity (no data duplication): `(node_id, tenant_id, node_type, entity_ref)` where `node_type ∈ {project, epic, story, subtask, sprint, repository, branch, pull_request, commit, build, deployment, release, developer}`.

### 8.2 Edges

| Edge | From → To | How derived | Carries |
|---|---|---|---|
| `commit_implements_story` | commit → story | Jira-key in commit message | `confidence`, `method`, `source_event_id` |
| `pr_implements_story` | pull_request → story | key in PR title/branch + member commits | `confidence`, `method` |
| `pr_contains_commit` | pull_request → commit | source link | structural (confidence 1.0) |
| `story_in_epic` | story → epic | planning data | structural |
| `epic_in_project` | epic → project | planning data | structural |
| `story_in_sprint` | story → sprint | sprint scope | structural + `committed` |
| `commit_in_repo` / `pr_in_repo` | → repository | structural | |
| `deployment_includes_commit` | deployment → commit | CI metadata | for lead-time-to-deploy & release scope |
| `developer_authored` | developer → commit/pr | identity resolution | `confidence` — **not materialized as a `correlation_link` row**; authorship is resolved at read time through `developer_identity` (§3) |
| `scan_covers_commit` | quality_scan → commit | commit_sha match | |

### 8.3 Correlation record & coverage

| Entity | Key fields | Purpose |
|---|---|---|
| `correlation_link` | `id`, `tenant_id`, `edge_type`, `from_node`, `to_node`, `confidence` (0–1), `method` (`regex`/`heuristic`/`ml`/`manual`/`structural`), `evidence` (JSONB), `source_event_id`, `created_at`, `superseded_by?` | The auditable backbone of every non-structural edge. Manual overrides supersede automatic links. |
| `orphan` | `id`, `tenant_id`, `node_type`, `node_ref`, `reason` (`no_key`/`ambiguous_key`/`unknown_project`/`ambiguous_repo`), `detected_at`, `resolved_at?` | PRs/commits/stories that could not be linked confidently — **surfaced**, never guessed. Powers linkage-coverage transparency. |

**PR refs are `{repoId}#{n}`** ([ADR-0015](../ADR/0015-github-repository-identity.md), §5.1): `correlation_link.fromId` for `pull_request` edges and `correlation_orphan.nodeRef` for `pull_request` orphans name the repo by its GitHub id, never its name — a name-keyed ref merged a deleted repo's PRs with its same-name recreation's. In-memory join keys follow the same rule (`{repoId}#{n}`, commits `{repoId}@{sha}`, built only by `backend/src/common/github-repo-ref.ts`). A filter by repo **name** maps the name to every repo id it has labelled (`CodeService.repoIdsByName`), so it covers every generation; API responses keep labelling PRs `{repoFullName}#{n}`. Stored name refs are rewritten by `github-repo-identity.ts --rekey-refs` (deployment/README.md §6.7); until then `reconcileOrphans` still resolves a name ref by name and treats two matches as `ambiguous_repo` (transitional).

**Jira-key extraction** runs `regex` (e.g. `[A-Z][A-Z0-9]+-\d+`) over branch, PR title, and commit messages, validates the project key against known `project.external_key`s, and falls back to heuristics/ML for near-misses. Confidence reflects match strength and validation. Coverage = linked / total per repo/team → a first-class **metric health** signal on dashboards.

---

## 9. Metrics context (BC-8)

| Entity | Key fields | Notes |
|---|---|---|
| `metric_definition` | `key`, `name`, `family`, `unit`, `window`, `formula_ref`, `dimensions` | Catalog of metrics (see architecture §8). |
| `metric_value` | `id`, `tenant_id`, `metric_key`, `scope_type` (developer/team/repo/project/org/sprint), `scope_id`, `period_start`, `period_end`, `value`, `sample_size`, `lineage` (event/link refs), `computed_at` | Time-series fact. `lineage` enables drill-to-evidence. |
| `composite_score` | `id`, `tenant_id`, `score_key` (sprint_health/repo_health/release_confidence/…), `scope`, `value` (0–100), `components` (JSONB weights+inputs), `period`, `computed_at` | Explainable: `components` shows exactly what drove the score. |
| `metrics_sprint_verification_run` (2026-12-21, [ADR-0017](../ADR/0017-sprint-metric-verification.md)) | `id` (ULID), `tenant_id`, `sprint_external_id`, `projects[]`, `scope_key`, `actor_user_id`, `status` (queued/running/match/discrepancies/incomplete/failed), `active_slot` ('active' while queued or running, else NULL), `requested_at`, `started_at`, `finished_at`, `as_of`, `window`, `definition_version`, `summary`, `items`, `unverified`, `coverage` (JSONB), `error` | One sprint verification run. **Derived evidence, not a domain entity**: identifiers and cause codes only — `items` are capped tuples `[metricsMask, code, ref, diffs?]` (≤ 5,000, most actionable first) whose ref is a commit (`owner/repo@sha`), PR (`owner/repo#n`), Jira key, or an unmapped Jira account id; no names, emails, logins, titles or messages. Unique `(tenant_id, sprint_external_id, scope_key, active_slot)` allows one active run per sprint and scope. **Retention: hard-deleted after `SPRINT_VERIFY_RETENTION_DAYS` (default 730)** by a daily worker job — the first time-based purge in the schema, allowed because the row is derived and every purge is audited. Measured size: ~50 KB per typical run, 15–50 MB per tenant over two years, ceiling ~0.4 GB. |
| `metric_health` | `tenant_id`, `scope`, `linkage_coverage`, `data_freshness`, `confidence`, `computed_at` | Trustworthiness shown alongside numbers. |

---

## 10. Rules, risk & recommendations (BC-9, BC-14)

| Entity | Key fields |
|---|---|
| `rule` | `id`, `tenant_id?` (null = platform default), `name`, `family`, `scope`, `condition` (expression), `severity_policy`, `recommendation_template`, `owner_role`, `enabled`, `suppression`, `escalation` |
| `rule_finding` | `id`, `tenant_id`, `rule_id`, `scope_type`, `scope_id`, `severity`, `evidence` (metric/link refs), `recommendation`, `owner_role`, `status` (open/ack/resolved/suppressed), `detected_at`, `dedupe_key`, `escalated_at?` |
| `recommendation` | `id`, `tenant_id`, `source` (rule/agent), `finding_id?`, `title`, `body`, `owner`, `state` (proposed/accepted/dismissed/snoozed/acted), `decided_by?`, `decided_at?`, `outcome` (improved/no_change/worsened/unknown), `effectiveness_score?` | The decision feedback loop. `outcome` is measured later → feeds agent memory. |

---

## 11. Analytics context (BC-10)

Materialized/derived views over the graph + history:

| Entity | Key fields |
|---|---|
| `repo_hotspot` | `tenant_id`, `repository_id`, `path`, `churn`, `complexity`, `defect_links`, `risk_score`, `period` |
| `code_ownership` | `tenant_id`, `repository_id`, `path`, `developer_id`, `ownership_pct`, `bus_factor` |
| `collaboration_edge` | `tenant_id`, `developer_a`, `developer_b`, `interaction_type` (co-review/co-commit), `weight`, `period` |
| `dependency_risk` | `tenant_id`, `repository_id`, `dependency`, `risk`, `reason` |
| `forecast` | `tenant_id`, `target_type` (epic/sprint/release), `target_id`, `predicted_date`, `confidence`, `method`, `computed_at` |

---

## 12. AI memory & knowledge (BC-12)

| Entity | Key fields |
|---|---|
| `embedding` | `id`, `tenant_id`, `object_type`, `object_ref`, `vector` (pgvector), `model`, `created_at` | RAG over graph/metrics/docs. Tenant-isolated. |
| `agent_memory` | `id`, `tenant_id`, `agent_key`, `memory_type` (episodic/semantic/decision/working), `scope`, `content`, `created_at` | Per-agent, per-tenant. Decision memory links to `recommendation.outcome`. |
| `agent_run` | `id`, `tenant_id`, `agent_key`, `trigger`, `inputs_ref`, `tools_called` (JSONB), `output_ref`, `tokens`, `cost`, `started_at`, `finished_at` | Governance + audit + cost tracking. |

---

## 13. Audit & lineage (BC-16)

| Entity | Key fields |
|---|---|
| `audit_log` | `id`, `tenant_id`, `actor_type` (user/agent/system), `actor_id`, `action`, `target_type`, `target_id`, `metadata`, `created_at` | All user **and agent** actions. |
| `lineage_link` | `derived_type` (metric_value/composite_score/rule_finding), `derived_id`, `source_type` (raw_event/correlation_link/metric_value), `source_id` | The chain that lets any dashboard number trace to source events. |

---

## 14. Notifications context (BC-15)

| Entity | Key fields | Notes |
|---|---|---|
| `dashboards_sprint_health_person` | `id`, `tenant_id`, `name`, `name_key`, `jira_account_id?`, `active`, `created_by_user_id`, `created_at`, `updated_at` | Sprint Health's own people list (2026-12-02, ADR-0014 amendment) — who the admin-only Efforts page shows; separate from `notification_tracked_developer` so editing one never changes the other. An entry is a **name** (`@@unique(tenant_id, name_key)`, `name_key = normalizeIdentityKey(name)`), matched to Jira accounts at read time by that key or by the admin-pinned `jira_account_id` — nothing about the match is persisted. `active` is soft-deleted. |
| `notification_tracked_developer` | `id`, `tenant_id`, `canonical_developer_id`, `added_as`, `active`, `note`, `created_by_user_id`, `created_at`, `updated_at` | The editable roster the daily commit digest evaluates (`@@unique(tenant_id, canonical_developer_id)`). Data rather than a code constant, for the same reason `DeveloperRole`/`IdentityOverride` are (§3.2): an admin adds a joiner without a deploy. `added_as` keeps the entry's original string verbatim, so a login that never resolves to a `DeveloperIdentity` stays displayable and diagnosable instead of reading as a developer who did nothing — those two states are otherwise indistinguishable, and one of them is a false accusation. `active` is soft-deleted (`false`, not a deleted row): removing someone from the roster is a recorded act, not a gap. |
| `notification_no_commit_run` | `id`, `tenant_id`, `reported_day`, `outcome`, `roster_count`, `flagged_count`, `flagged` (JSON), `unresolved` (JSON), `incomplete` (JSON), `detail`, `delivered_at`, `unattributed_commits`, `trigger`, `created_at` | One row per tenant per reported IST day (`@@unique(tenant_id, reported_day)`) — lineage for a message that names people ("why was I on Tuesday's list?" must stay answerable) and the idempotency primitive that stops two runners racing the same day from double-posting: `NotificationsService.runNoCommitDigest` claims this row with an INSERT **before** posting to Teams, and a losing concurrent INSERT (unique-violation `P2002`) means another runner already owns this day, so it returns without posting — the constraint alone does nothing if the row is written only after the send, which an upsert-after-post would do. `outcome` is one of `sent \| sent_all_clear \| withheld_stale_data \| withheld_truncated_read \| withheld_unevaluable \| withheld_implausible \| skipped_no_roster \| failed`. `flagged` is the exact list sent; `unresolved` and `incomplete` are reported but never counted as inactive. `delivered_at` is set whenever a card reached the channel — true for `sent`, `sent_all_clear`, and all four `withheld_*` outcomes, since a card posts for those too with only the names missing — and is `null` for `failed` and for `skipped_no_roster` (an empty roster — `roster.length === 0` — where `NotificationsService` deliberately posts no card at all, since there is nobody to report on; the row is still written so the run stays observable). `skipped_no_roster` is distinct from `withheld_unevaluable`: the latter requires a non-empty roster that resolved to nothing evaluable and still posts an explanatory card, while `skipped_no_roster` fires only when the roster itself is empty and posts nothing. `unattributed_commits` (`Int @default(0)`, migration `20260921120000_add_unattributed_commit_count`) is the count of the reported day's commits `attributeCommit` could not place against anyone — no known login, no known email, the ordinary GitHub case (api/README.md gap #52) rather than an exotic one. It is counter-evidence to a name on `flagged`, computed alongside the active set from commit rows `detect()` already reads (no extra query), and disclosed on the card whenever positive. **Disclosure, not a gate**: it never withholds, filters, or changes who is flagged — it only tells a reader there is reason to doubt the list. Zero for the two gates (`withheld_stale_data`, `withheld_truncated_read`) that return before the commit read runs. `trigger` (`String @default("manual")`, migration `20261030120000_digest_run_trigger`) records what started the run: `cron` for the unattended 09:30 IST weekday sweep, `manual` for an admin through the run endpoint. Rows before the migration default to `manual`, which is true of every one of them. Overwritten with the rest of the row on a re-run or `force`. |

Full behavior spec: [features/NOTIFICATIONS.md](../features/NOTIFICATIONS.md). Governance: [ADR-0009](../ADR/0009-attributed-commit-digest.md) — this is the second individual-attributed feature under CLAUDE.md's "Metrics are ethics-first" rule, after the Sprint Health board's `sprint_productivity_grade` (METRICS.md).

---

## 15. Cross-cutting rules (enforced in code & tests)

- **Tenant scope:** composite indexes lead with `tenant_id`; repository/query layer injects `tenant_id`; isolation tests assert no cross-tenant read path exists.
- **Soft lifecycle:** domain entities prefer state + history over destructive deletes; raw events are never deleted (retention policy archives, not drops). Derived evidence may be hard-deleted on a stated retention: `metrics_sprint_verification_run` after 730 days (§9).
- **No cross-context FK to another context's internal tables** — reference by internal ID through the owning context's interface/events, keeping contexts independently extractable.
- **Confidence & coverage are first-class** — never present a correlated number without access to its confidence/coverage.
- **Schema changes** follow Documentation-First: update this doc + the affected context, note migration impact, and add isolation/lineage tests (per `CLAUDE.md` / `AGENTS.md`).
