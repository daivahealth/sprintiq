# Authentication, RBAC & Multi-Tenancy

Authoritative reference for how SprintIQ authenticates callers, authorizes actions, isolates tenants, and audits everything — for both **human users** and **AI agents**.

> See [PRODUCT-ARCHITECTURE.md](../architecture/PRODUCT-ARCHITECTURE.md) (BC-2 Identity/Tenancy, BC-16 Audit) and [api/README.md](../api/README.md) (ingestion auth). This document is the security contract; it does not restate architecture.

---

## 1. Identity planes

SprintIQ has three distinct authentication planes — keep them separate:

| Plane | Who | Mechanism | Resolves to |
|---|---|---|---|
| **Application** | Human users (dashboards, chat) | JWT (login or SSO/SAML/OIDC) | `tenant_id` + `user_id` + roles |
| **Inbound webhooks** | Source systems (machine) | Per-provider signature verification on `/webhooks/{source}` ([api](../api/README.md) §2.2) | `tenant_id` + `connection_id` |
| **Source API access** | SprintIQ collectors → source systems | OAuth app / GitHub App install / PAT (secret by reference) | per-connection source authZ |
| **Outbound delivery** | SprintIQ → Slack/Teams/email | Provider tokens/incoming webhooks (secret by reference) | channel delivery |

A credential on one plane grants nothing on another. A source's webhook secret cannot read dashboards; a user JWT cannot drive a collector; outbound delivery tokens cannot call ingestion.

---

## 2. Application authentication

- **AuthN:** JWT (short-lived access token + refresh). Enterprise tenants use **SSO via SAML/OIDC**; the IdP subject maps to a `user.sso_subject`.
- **Login is email + password only — no tenant id.** Email is globally unique; a user belongs to exactly one tenant, so the server resolves the tenant from the user and mints a token carrying it (ADR-0006). `GET /api/auth/me` returns the current user + active tenant for the SPA to validate the session on load.
- **Token claims:** `sub` (user_id), `tenant_id`, `roles`, `exp`. Tenant and roles come from the **signed token** and are re-validated server-side — **never** trusted from request bodies or client-supplied headers (e.g. `X-Tenant-Id` is not honored; that would be spoofable and enable cross-tenant reads). The token is the secure carrier of "which tenant / which user" on every request.
- **Password auth** (non-SSO tenants): bcrypt hashing; standard lockout/rate-limit on login.
- **Session/audit:** every login, refresh, and logout is audit-logged (BC-16).

---

## 3. RBAC model

Authorization is **role-based**, evaluated per request against `tenant_id` + scope.

### Roles

| Role | Sees | Can do |
|---|---|---|
| `developer` | Own flow + team-level metrics | Personal dashboard, ask agent, act on own recommendations |
| `team_lead` | Their team(s) | Team dashboards, manage team recommendations, trigger notifications |
| `scrum_master` | Their team(s)/sprints | Sprint dashboards, generate standup/retro, flag risk |
| `eng_manager` | Their org/teams | EM dashboards, accept/assign recommendations, set thresholds/goals |
| `product_owner` | Their products/epics | PO dashboards, forecasts |
| `cto` | Org-wide | CTO dashboards, all teams, exec briefings |
| `exec` | Portfolio (read) | Executive dashboard & briefings (read-mostly) |
| `admin` | Tenant config | Connections, users/roles, budgets, audit; **no** elevated cross-tenant access |

### Enforcement
- **Permission checks** at the controller/resolver layer (guards), plus **scope checks** (does this role have access to *this team/repo/project*?).
- **Default deny.** New endpoints declare required role + scope explicitly.
- Roles are tenant-local; there is **no super-role that crosses tenants** in the application plane. Platform operations use separate, audited, break-glass tooling outside normal RBAC.
- Tenant admins manage application roles through the tenant-scoped admin API/UI. `GET /api/admin/users` lists only users in the caller's tenant, `GET /api/admin/roles` exposes the allowed role catalog, and `PATCH /api/admin/users/{id}/roles` updates a tenant user's role set. The API rejects cross-tenant user ids and prevents removing the tenant's last `admin`.

---

## 4. Multi-tenancy & isolation

The central guarantee: **no cross-tenant read, ever.**

- **`tenant_id` on every row, event, query, metric, embedding, memory, and agent action.** Composite indexes lead with `tenant_id`.
- **Tenant context is injected centrally** (middleware/guard) from the authenticated credential and threaded through the request; the repository layer applies the `tenant_id` filter so individual queries can't forget it.
- **Isolation is tested, not assumed.** Every new data path ships with a test asserting a tenant cannot read another tenant's data.
- **AI isolation:** RAG retrieval, embeddings, and agent memory are tenant-partitioned. Prompts never include cross-tenant data; per-tenant cost/rate budgets are enforced (BC-11 guardrails).
- **Enterprise option:** single-tenant / regional deployment for data-residency needs (architecture §17).

---

## 5. Metric-access ethics (RBAC-enforced)

SprintIQ is not a surveillance tool — and RBAC enforces it:

- **Individual-level metrics default to team/aggregate presentation.** Drill-into-individual is gated by role and framed for *support*, not ranking.
- **No leaderboards or individual performance scores** are exposed via any role.
- A developer sees their *own* detail; managers see team aggregates and supportive (not punitive) individual context where role-appropriate.
- Anti-vanity by design: e.g., LOC is never surfaced as a productivity score — except on the one admin-only table in §5.4, by recorded decision.

### 5.1 The Watchlist, and its exclusions

Engineering Activity §Watchlist (DASHBOARDS.md §4.4.2) is the one surface that names individuals for a manager's attention, so it carries constraints the other boards do not:

- **It reports recency, not volume.** Cards show the last signal's type and when — never a commit count, which would invite the comparison between two named people that §5 forbids.
- **It states its own thresholds, and it states its own blind spot.** Absence of a tracked signal is not absence of work; pairing, design, support and review outside GitHub all leave nothing behind. The guardrail banner saying so is part of the page's specification, not decoration on it.
- **Ordering is alphabetical.** Every bucket, always.

**Exclusions are an explicit human statement.** SprintIQ has no HR feed, so approved leave, a first week and a secondment are invisible to it and render identically to disengagement (api/README.md §12 #44). Rather than infer them, `watchlist_exclusion` records an admin's statement with a reason from a closed set, **who entered it**, and a **mandatory expiry capped at 180 days** — an open-ended exclusion is how a person drops off the roster permanently without anyone deciding to.

`{GET,PUT,DELETE} /api/dashboards/watchlist-exclusions[/{developer}]` is **admin-only** and audited by the global mutating-request interceptor (§8), so both the exclusion and its author are on the record. Two properties keep this from becoming quiet filtering:

1. **An exclusion suppresses one thing only** — appearing in an attention bucket. The developer keeps counting in every commit, PR and metric figure.
2. **The exclusion list is published on the board, with reasons.** A shortened roster whose filter is invisible is how a review loses the person it should have surfaced. With none configured the page says exactly that, rather than implying leave was checked.

**Developer roles are the same shape of statement** (added 2026-09-10). `{PUT,DELETE} /api/dashboards/developer-roles/{developer}` classify a developer as `DEV`, `QA` or `OTH` and are **admin-only**, audited by the same interceptor, and stored with `setByUserId` so the judgement carries a name. `GET` is open to any dashboard user, because the boards render the role beside every name and hiding it would leave a column nobody could read.

The write gate lives on the server. The Overview control is rendered only for admins, but that is presentational courtesy so a non-admin is not offered an action that would 403 — a non-admin request is rejected by `@Roles(ADMIN)` regardless of what the client chose to draw.

Nothing infers a role. SprintIQ cannot distinguish a QA engineer from a backend developer in the delivery graph, and deriving one from file paths or commit messages would be a guess presented as a fact about a named person. Absence of a classification is reported as `null` and never as `OTH` — the difference between nobody having decided and somebody deciding "none of these".

### 5.2 The daily commit digest

The tracked-roster inactivity digest to Microsoft Teams (BC-15, [features/NOTIFICATIONS.md](../features/NOTIFICATIONS.md)) is the second exception to §5, decided independently under [ADR-0009](../ADR/0009-attributed-commit-digest.md) — it does not inherit the Watchlist's or the Sprint Health board's cover, and its own decision does not extend to any other notification.

- **`{GET,PUT,DELETE} /dashboards/tracked-developers[/{developer}]`** — admin-only, audited by the global mutating-request interceptor, same pattern as watchlist exclusions and developer roles above. `DELETE` deactivates rather than deletes, for the same accountability reason: a roster with no record of who removed an entry, and when, is unauditable.
- **`POST /admin/notifications/no-commit-digest/run`** — admin-only. Triggers detection (and, unless `dryRun`, delivery) for the caller's own tenant only; the tenant is taken from the JWT, never a request field. Since 2026-10-30 the run's own `notification.no_commit_digest.*` audit entry names the calling admin (`actorType: 'user'`, `actorId`); only the unattended cron audits as `system`.
- **`GET /admin/notifications/no-commit-digest/runs`** (2026-10-30) — admin-only, caller's tenant only. Run outcomes and counts, **no names** — which is why, like other admin reads, it is not separately audit-logged.
- **`GET /dashboards/developer-activity/watchlist/previous-day`** (2026-10-19) — admin-only. The digest's list for one day, in the app (ADR-0009 amendment). Read-only, and every view is audit-logged (`dashboards.watchlist.previous_day.view`), since unlike the routes above it is a read that names people.
- **`GET /admin/notifications/no-commit-digest/commit-report`** (2026-12-02) — admin-only. The digest's list for every weekday in a From–To window (at most 31 days, not before the audit coverage floor) as an Excel file (ADR-0009 amendment). Read-only. Because it names people and the file can leave the app, every download is audit-logged (`notification.commit_report.download`) before the file is produced, and a failed audit write returns no file. Its `…/bounds` companion names nobody.
- All five routes are guarded server-side by `@Roles(Role.ADMIN)`, the same enforcement point as every other admin-only route in this document — no client-side gate is trusted.

### 5.3 Sprint Health → Efforts

The per-developer Jira efforts page (hours logged per day, [features/DASHBOARDS.md §4.1.5](../features/DASHBOARDS.md)) is a further, independent exception to §5, decided under [ADR-0014](../ADR/0014-per-developer-jira-efforts.md) on 2026-11-23. It inherits none of the earlier ones.

- **`GET /dashboards/sprint-health/efforts`** — admin-only (`@Roles(Role.ADMIN)`, enforced server-side; the nav entry and the `RequireRole` route are conveniences, not the gate). Caller's tenant only: the tenant comes from the request context and every read — Sprint Health's people list, exclusions, stories, worklogs, identities — filters on it.
- **Every view is audit-logged** (`dashboards.sprint_health.efforts.view`, target the sprint, metadata the day range and the names shown), because it is a read that names people — the same treatment as the Watchlist previous-day view in §5.2. A `404` for an unknown sprint writes no row.
- **`GET /dashboards/sprint-health/efforts/export`** (2026-12-08, ADR-0014 amendment) — the same view as a CSV download, admin-only. **Every download is audit-logged before the file is produced** (`dashboards.sprint_health.efforts.export`, target the sprint, metadata the format, day range and names shown): written with `AuditService#recordStrict`, which rejects where the best-effort `record` would swallow the failure — so a failed audit write yields no file, and the endpoint refuses (`503`) when no strict-capable sink is wired. Tenant-scoped through the same service read as the view. Text cells a spreadsheet would execute as a formula are prefixed with `'`, since list names are admin-typed.
- **`GET /dashboards/sprint-health/efforts/sprints`** — the page's sprint picker, admin-only like the page. Sprint names and dates only, so not audited.
- **`/dashboards/sprint-health/verifications`** (2026-12-21, [ADR-0017](../ADR/0017-sprint-metric-verification.md)) — the sprint verification. Admin-only on every route (`@Roles(Role.ADMIN)`), tenant from the JWT, rows read by `{ id, tenantId }`. Every call is audit-logged: `dashboards.sprint_health.verification.start | list | view | items.view` (best effort), `…verification.source` **strictly, before any Jira or GitHub call** (`recordStrict`; `503` without a strict sink), and the system rows `…verification.finish` and `…verification.purge`. The drill-down reads only refs the run itself recorded, so it is not a general proxy to the sources. Runs store no names; the drill-down may show the people behind a discrepancy to admins (CLAUDE.md, ADR-0017 exception).
- **`POST /dashboards/developer-activity/verify`** (2026-10-29) — the Developer page's "Verify against GitHub". Admin-only; audited after the run (`dashboards.developer_activity.verify`, metadata the range, status and counts). Calls GitHub from the api pod (deployment README §1, ADR-0017).
- **`/dashboards/sprint-health/people`** (2026-12-02) — the list Efforts shows. Admin-only on every verb (`@Roles(Role.ADMIN)`), tenant-scoped (writes filter on `{ id, tenantId }`, so another tenant's id is a `404`), every mutation audited by the global `AuditInterceptor`, removal soft.
- People are listed A–Z, never ranked; suppressions (bots, admin exclusions, live Watchlist exclusions) apply before anyone is named. A listed name with no settled Jira account is shown as a gap, never guessed.

### 5.4 Sprint Health → productivity table

A named per-developer table rated by lines added against the team median, decided under [ADR-0018](../ADR/0018-sprint-productivity-loc-rating.md) on 2026-12-24.

- **`GET /team-activity/productivity`** — open to every board viewer for the two figure-only cards, but `rows` is `null` unless the caller is an admin. The check is in the controller, on the JWT's roles, because one route serves both; the names never leave the server for anyone else. Caller's tenant only.
- **Every admin view is audit-logged before the names are returned** (`team_activity.productivity.view`, target the sprint, metadata the projects and names shown), with `recordStrict`: a failed audit write returns no names, and `503` when no strict sink is wired.
- The table was removed from `GET /dashboards/sprint-health`, which every role can read.

---

## 6. Agent authorization & governance

AI agents are first-class actors with their own constraints:

- **Read-mostly.** Agents read the delivery graph/metrics via tools; they do not mutate domain data.
- **Governed actions.** Any state-changing or outbound action (e.g., create a recommendation, post a notification) requires **human-in-the-loop approval** and is **audit-logged** with inputs, tools called, output, and cost (`agent_run`).
- **Grounding.** Agents cannot originate quantitative facts; numbers come from the Metrics Engine and are cited.
- **Untrusted input.** Ingested text (PR/commit/comment bodies) is treated as untrusted — prompt-injection defenses apply; tool outputs are validated.
- **Cost governance.** Per-tenant model tier + token budgets; overages throttled.

---

## 7. Collector (ingestion & outbound) security

Summarized here; full contract in [api/README.md](../api/README.md):

- **Inbound webhooks:** per-provider signature verification on `/webhooks/{source}` (GitHub `X-Hub-Signature-256` HMAC, GitLab token, Jira/ADO secret/JWT, Sonar HMAC, Jenkins token); replay/timestamp guard where supported; resolve `tenant_id`/`connection_id` from the connection registry; idempotency key; default-deny on failure (`401`/`404`/`409`); rate-limit/abuse controls. Public endpoints are a real attack surface — treat unverified payloads as hostile.
- **Source API access (pollers/clients):** OAuth app / GitHub App installation / PAT per connection; least-privilege scopes; automatic token refresh; rate-limit backoff.
  - **The Copilot metrics token is its own credential** (`secretRefs.copilotMetricsTokenRef`, [ADR-0012](../ADR/0012-per-developer-copilot-usage.md)). The sync never borrows the collector token, so the org-level `read:org` / "View organization Copilot metrics" access stays visible as one named ref. Its report downloads go to GitHub-signed URLs **without** the token, only on `copilot-reports.github.com`, and the URL is logged with its query (the signature) redacted.
- **Outbound delivery:** native delivery to Slack/Teams/email via provider tokens/incoming-webhooks. SprintIQ decides *whether* to notify (preferences/throttle/quiet-hours); the delivery client decides only *how*. Delivery results are audit-logged.
  - **The Teams webhook URL is a secret ref, resolved and used only inside `TeamsClient` (`backend/src/collectors/delivery/teams.client.ts`), and is never logged at any level** — not on success, not on a retry, not on final failure. A Power Automate Workflows URL carries its credential in the query string (`&sig=…`), unlike the retired O365 connector's path-only webhook; logging the URL is equivalent to logging a bearer token, and would grant channel-post rights to anyone with log access. Failure logs record the HTTP status and the response body only. The ref *name* itself (`secretRefs.teamsWebhookRef` on the tenant's `notifications` configuration row) is not a secret and may appear in configuration reads; the value it points to is what `SecretsService.resolve` returns and what must never be logged.
- **Secrets:** all source credentials and webhook secrets stored via a secret reference (vault/KMS), never in plaintext columns, never logged; rotation supported. The secret store today is `SecretsService` (BC-0): a per-tenant encrypted table (`connections_tenant_secret`, AES-256-GCM, app-level master key `SECRETS_ENCRYPTION_KEY`) that resolution checks first, falling back to `process.env[ref]` — an admin pasting a real token in `admin/configuration` and an operator setting a deploy-time env var are two entry points to the same reference-based model, not competing ones. Values are write-only from the admin UI (never echoed back by any response) and never appear in audit metadata — only which ref *keys* changed. Swapping in a real vault/KMS later only changes `SecretsService`'s internals, not callers (`resolve(tenantId, ref)`), or the `tenant_configuration` contract below.
- **Tenant configuration:** admin-managed GitHub, Jira, LLM, notification, metric, and security settings are stored in `tenant_configuration`. Plain settings go in JSON `values`; secret material is never stored directly and must be represented as `secretRefs` pointing to the secret store — the ref name is a `values`-adjacent identifier, never the secret itself, regardless of whether the underlying value came from the DB store or an env var.

---

## 8. Audit logging

- **All user and agent actions are audit-logged** (BC-16): login/logout, view, query, recommendation decisions, agent runs, outbound notifications, admin/config changes, connection changes.
- Audit records carry `tenant_id`, actor type/id, action, target, metadata, timestamp.
- Audit logs are **append-only** and tenant-scoped; admins see only their tenant's audit trail.
- Secrets and full PII payloads are never written to audit logs.

---

## 9. Change policy

Any change to authentication, RBAC roles/permissions, tenancy enforcement, agent governance, or audit behavior **must** update this document in the same change and add/extend isolation tests (per Documentation-First in `CLAUDE.md` / `AGENTS.md`). Boundary-level changes also warrant an [ADR](../ADR/README.md).
