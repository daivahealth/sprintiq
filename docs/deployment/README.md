# SprintIQ Deployment & Collector Operations

Authoritative reference for how SprintIQ is deployed (Docker for dev, Kubernetes for staging/production) and how the **native collectors** are operated — public webhook ingress, scheduled pollers, secrets, scaling, and integration health.

> Context: [PRODUCT-ARCHITECTURE.md](../architecture/PRODUCT-ARCHITECTURE.md) (§11 Integration, §15 Microservice Boundaries), [ADR-0001](../ADR/0001-modular-monolith-first.md) (modular monolith first), [ADR-0003](../ADR/0003-native-collectors-replace-n8n.md) (native collectors), [api/README.md](../api/README.md) (webhook + polling contract), [security/AUTH-AND-RBAC.md](../security/AUTH-AND-RBAC.md) (secrets). Operational *procedures/troubleshooting* live in `docs/runbooks/`; this doc covers *topology and operational design*.

---

## 1. Topology overview

SprintIQ ships as a **modular monolith** (one NestJS deployable) plus its data stores. The same image runs in three roles via configuration, so the monolith can scale horizontally without being split prematurely (ADR-0001):

| Role | Process | Responsibility |
|---|---|---|
| **api** | NestJS HTTP | Dashboard BFF (BC-13), admin, auth — end-user traffic. |
| **collector** | NestJS HTTP + workers | Public webhook receivers (`/webhooks/{source}`) + ingestion pipeline (BC-1). |
| **worker** | NestJS (no public HTTP) | Scheduled pollers, rule sweeps, metric rollups, agent jobs, notifications (M17, BC-8/9/11/15). |

> In dev, all three roles run in **one process**. In production they are the **same image with different `APP_ROLE`** so they scale independently — the cheapest form of separation before true service extraction. Extraction order when pressure demands it: `collector-service` → `correlation-service` → `metrics-service` → `ai-agent-service` (architecture §15.2).

```
                 Internet
        ┌────────────┴─────────────┐
        ▼                          ▼
  Source webhooks            End users (browser)
  (Jira/GitHub/…)                  │
        │  TLS                     │ TLS
        ▼                          ▼
┌─────────────────┐        ┌─────────────────┐
│ Ingress / WAF   │        │ Ingress         │
│ /webhooks/*     │        │ /api/*          │
└───────┬─────────┘        └───────┬─────────┘
        ▼                          ▼
   collector pods               api pods
        │                          │
        └──────────┬───────────────┘
                   ▼
        ┌──────────────────────┐     ┌───────────────┐
        │ PostgreSQL (+pgvector)│     │ Redis         │
        │ raw events, domain,   │     │ queues, poll  │
        │ graph, metrics, vector│     │ sched, rate-  │
        └──────────────────────┘     │ limit, cache  │
                   ▲                  └───────────────┘
                   │
              worker pods  ── pollers/rollups/rules/agents/notify ──► source APIs + Slack/Teams/email
```

External egress (source API polling, background verification runs + outbound notifications) originates from **collector/worker** pods only. **One exception, decided 2026-12-21 ([ADR-0017](../ADR/0017-sprint-metric-verification.md)):** an admin-started, read-only verification read — the Developer page's "Verify against GitHub" and the sprint verification drill-down — may call GitHub and Jira from `api`. It reads, never writes, and is audit-logged before the call.

---

## 2. Dependencies

| Component | Purpose | Notes |
|---|---|---|
| **PostgreSQL 16+ with `pgvector`** | System of record for raw events, domain facts, delivery graph, metrics, embeddings | Single schema, table-prefix context boundaries + no cross-context FKs (ADR-0005) so contexts can still split to separate DBs later. |
| **Redis** | Queues (ingestion/normalize/agent jobs), poller scheduling locks, rate-limit budgets, cache | Required (not optional) once collectors run at scale — needed for distributed scheduling + rate-limit state. |
| **Secret store (Vault/KMS/cloud secrets)** | Source credentials, webhook secrets, JWT signing keys, LLM keys | Secrets referenced, never stored in DB columns or env files in prod. |
| **Object storage (optional)** | Report exports, large raw-payload overflow | Per cloud. |
| **LLM provider** | AI agents (BC-11) | Per-tenant cost governance; keys via secret store. |

---

## 3. Local development (Docker Compose)

```bash
docker compose up -d        # api (all roles in one), postgres (+pgvector), redis
# then:
cd backend && npm install && npm run start:dev    # or rely on the api container
cd frontend && npm install && npm run dev
```

Compose stack: `sprintiq-api` (runs all roles), `postgres` (pgvector image), `redis`. No external automation tool is part of the stack (collectors are native). The `api` service deliberately sets no `command:` — the image's own `CMD` already migrates before starting (§3.1), and a compose-level override would mean the boot sequence is defined in a place that doesn't travel with a deploy to anything but compose.

**Testing webhooks locally:** expose the collector port via a tunnel (e.g., a dev HTTPS tunnel) and register that URL as the webhook target in a Jira/GitHub sandbox, **or** drive the poller against a sandbox connection for pull-only testing. Per-provider signature secrets are set as dev env vars; never use production secrets locally.

---

## 3.1 Schema migrations: applied on boot, by the image itself

**The backend applies pending migrations when it starts.** `backend/Dockerfile`'s `CMD` is `npm run start:prod`, which is `prisma migrate deploy && node dist/main.js`.

This is deliberate, and it is the property that makes a deploy self-sufficient. The frontend, the API, and the database schema are three separate artifacts on three separate release paths — a merge to `main` moves code, and code alone never migrates a database. Any scheme that relies on someone remembering to run `prisma migrate deploy` by hand fails the first time nobody does, and the failure mode is the API 500ing on a table that does not exist.

Consequences worth knowing:

- **Ordering is automatic.** Migrations land before the process serves traffic, so the new code never queries a table that isn't there yet.
- **A failed migration stops the boot** (`&&`), so the container never comes up on a schema it can't use — the orchestrator keeps the previous version instead of serving a broken one.
- **Concurrent replicas are safe.** `migrate deploy` takes a Postgres advisory lock; whichever pod arrives first migrates, the rest wait and then find nothing to do. This holds across `APP_ROLE` values too — all three roles run the same image.
- **Migrations must stay fast and additive.** A long-running one now delays startup and can trip readiness probes. Anything expensive (a backfill, a large index build) belongs in a reconciler or a one-off job, not a migration.
- **Rollback is not automatic.** `migrate deploy` only rolls forward. Keep migrations backward-compatible with the previous release — add columns/tables, don't drop or rename in the same deploy that stops using them — so an old pod and a new pod can both run against the migrated schema during a rollout.

Two things the image needs for this to work at all, both easy to lose in a refactor:

- **`prisma/` is copied into the runtime stage,** not just the build stage. It carries `schema.prisma` *and* `migrations/`. Without it the image can only run against a database someone migrated by hand.
- **`openssl` is installed via `apk`.** Prisma's schema and query engines are native binaries that link against libssl, which `node:*-alpine` does not ship. Missing, the engine fails to load and reports it as a JSON parse error (`Could not parse schema engine response`) that names nothing relevant — and it breaks every query the app makes, not only migrations.

`prisma` (the CLI) is therefore a **runtime dependency**, not a dev one — `npm ci --omit=dev` must still install it.

If your platform runs the image's `CMD`, you get all of this for free. If it overrides the start command (a Procfile, a PaaS "start command" field, a systemd unit), that command must be `npm run start:prod` — not `node dist/main.js`, which skips the migration step.

---

## 3.2 Frontend API address and CORS (temporary fix)

> **Temporary fix.** The deployed frontend runs on the Vite dev server with `VITE_API_BASE_URL=` left blank, and relies on Vite's proxy to reach the API. The dev server is not meant for production; replace it with the reverse proxy below.

**Cause.** The backend does not enable CORS. If `VITE_API_BASE_URL` holds the backend's own address (for example `http://<host>:3000`), the page on `:5173` calls a different origin and the browser blocks every request.

**What to do now.** Leave the value blank in `frontend/.env` on the host, then restart the frontend. The browser calls `/api` on the page's own origin and Vite forwards it to `http://localhost:3000`, so the backend must run on the same machine. `.env` is not in git, so set it on each host, and check that no `.env.local` or environment variable overrides it.

**Permanent fix (not yet done).** Serve the built `frontend/dist` from a reverse proxy that also forwards the API. Keep `VITE_API_BASE_URL` blank when building; the value is baked into the bundle. For example, with nginx:

```nginx
location /api/   { proxy_pass http://localhost:3000; }
location /health { proxy_pass http://localhost:3000; }
location /       { root /path/to/frontend/dist; try_files $uri /index.html; }
```

---

## 4. Production (Kubernetes)

> **Status:** aspirational. `deploy/` currently contains only `pgadmin/servers.json` — there are no Helm/Kustomize manifests in the repo yet, and CI (`.github/workflows/ci.yml`) lints, builds and tests but does not deploy. Treat this section as the target shape, not a description of what runs today.

Manifests live under `deploy/` (Helm/Kustomize). Recommended shape:

- **Deployments:** `sprintiq-api`, `sprintiq-collector`, `sprintiq-worker` — same image, different `APP_ROLE`; independent HPA.
- **Ingress:**
  - `/webhooks/*` → collector service, fronted by **WAF + TLS**; tight body-size limits; per-source path routing; rate limiting at the edge (defense-in-depth — signature verification still happens in-app, see §6).
  - `/api/*` → api service, TLS, standard auth.
- **CronJobs / scheduler:** poller cadence, reconciliation, rollups, digests run in `worker` via the NestJS Scheduler. **There is no leader election today** — no Redis lock exists in the code, so every `worker` replica fires every cron. Jobs that must run once guard themselves in the database instead: the daily digest claims its `(tenant_id, reported_day)` run row before posting ([features/NOTIFICATIONS.md](../features/NOTIFICATIONS.md)), and the audit sync holds a per-tenant run claim. Until leader election exists, run one `worker` replica or confirm a job is self-guarding before scaling out.
- **Secrets:** mounted from the cluster secret store / external-secrets operator → references resolved at runtime. No plaintext source credentials in manifests or env.
- **Config:** `ConfigMap` for non-secret config; `Secret`/external-secret for credentials.
- **Network policy:** collector/worker pods may egress to the public internet (source APIs, Slack/Teams/email). `api` needs outbound HTTPS to the GitHub and Jira APIs only, for admin-started read-only verification reads ([ADR-0017](../ADR/0017-sprint-metric-verification.md)); `postgres` has no outbound internet need.
- **PodDisruptionBudgets + readiness/liveness** so the webhook receiver stays available during rollouts (missed webhooks are healed by pollers, but availability minimizes reliance on that).

### Scaling drivers (what to watch → what to scale)
| Signal | Scale |
|---|---|
| Webhook burst latency / 503s | `collector` replicas + ingestion queue consumers |
| Poll fan-out / backfill backlog | `worker` replicas; stagger poll schedules |
| Metric/rollup or rule-sweep lag | `worker` replicas; consider extracting metrics-service |
| AI cost/latency | isolate `ai-agent` workers; per-tenant budgets |
| DB CPU / connection pressure | read replicas for BFF; extract a context's prefixed tables to its own DB |

---

## 5. Configuration & secrets

Representative environment (names illustrative; resolve secrets by reference in prod):

```bash
APP_ROLE=collector|api|worker        # selects process responsibilities
DATABASE_URL=postgres://…            # per-env; pgvector enabled
REDIS_URL=redis://…
JWT_SIGNING_KEY_REF=secret://…       # BC-2
LLM_API_KEY_REF=secret://…           # BC-11, per-tenant budgets enforced in-app
PUBLIC_WEBHOOK_BASE_URL=https://hooks.sprintiq.io   # used when registering source webhooks
SECRETS_PROVIDER=vault|aws-kms|gcp-sm
DIGEST_CRON_ENABLED=                 # BC-15 daily digest cron kill switch — see table below
```

**Source credentials & webhook secrets** are **not** global env. Tenant-wide defaults/policy live in `tenant_configuration` (`values` + `secret_refs`); concrete collector registrations remain **per-tenant, per-connection** records in BC-0 (`connection.secret_ref`, `connection.webhook_secret_ref`) pointing into the secret store. Rotation updates the referenced secret without code change. See [security/AUTH-AND-RBAC.md §7](../security/AUTH-AND-RBAC.md).

| Variable | Values | Restart to take effect? | Purpose |
|---|---|---|---|
| `DIGEST_CRON_ENABLED` | unset/empty, `true`\|`1`\|`on`, `false`\|`0`\|`off` (case-insensitive) | **Yes** — parsed once into typed config at boot (`configuration.ts`) | Deployment-wide kill switch for the daily commit digest cron (§6.4, [features/NOTIFICATIONS.md](../features/NOTIFICATIONS.md)), layered on top of — never a replacement for — the per-tenant `dailyDigestEnabled` DB flag. Unset/empty is the no-change path: the per-tenant flag alone decides. Falsey disarms the sweep for every tenant regardless of the DB flag. Truthy still defers to the per-tenant flag — it does **not** force-enable every tenant; that asymmetry is deliberate (see the docblocks on `configuration.ts`'s `notifications.digestCronEnabled` and `NotificationSchedulerService.envArmed()`). An unrecognised value fails `validateEnv` at boot rather than silently arming the cron. The per-tenant `dailyDigestEnabled` flag remains the **live, no-restart control** — flip it in `admin/configuration` and it takes effect on the next sweep; this env var only takes effect on the next process boot. |

### 5.1 GitHub audit-log commit discovery (`GITHUB_AUDIT_*`, [ADR-0010](../ADR/0010-github-audit-log-commit-discovery.md))

All parsed in one place (`github-audit.config.ts`) and boot-validated — an out-of-range or misspelled value fails `validateEnv` rather than silently running at a default nobody chose. Every one takes effect only on the next restart (parsed once at boot, like the table above).

| Variable | Default | Range / values | Purpose |
|---|---|---|---|
| `GITHUB_AUDIT_SYNC_MODE` | `off` | `off` \| `shadow` \| `ingest` | Deployment-wide switch for the whole route. `off`: the scheduler and the admin run-now endpoint are no-ops. `shadow`: runs discovery and Compare, counts `wouldIngest`, writes no commit. `ingest`: writes commits, and on first switching to it, replays `shadowed` ranges from the last 7 days. |
| `GITHUB_AUDIT_SYNC_INTERVAL_MINUTES` | `5` | one of `5, 10, 15, 20, 30, 60` | Cron cadence for `GithubAuditSchedulerService`, built into the cron expression at module load. |
| `GITHUB_AUDIT_PAGE_SIZE` | `100` | integer `1–100` | `per_page` on the audit-log request. |
| `GITHUB_AUDIT_OVERLAP_MINUTES` | `15` | integer `0–120` | How far before the stored checkpoint each run re-reads, to catch audit events that surfaced late. |
| `GITHUB_AUDIT_COMPARE_CONCURRENCY` | `2` | integer `1–8` | Bounded concurrency for seeding, branch-tip diffing and range execution (`forEachBounded`). |
| `GITHUB_AUDIT_MAX_RANGE_ATTEMPTS` | `5` | integer `1–20` | Attempts a failing `pending` range must use before it can be given up on. Since 2026-10-19 it becomes `failed` only when this AND `GITHUB_AUDIT_RANGE_GIVEUP_HOURS` are both reached; between attempts it backs off (interval × 2ⁿ, capped at 1 hour). |
| `GITHUB_AUDIT_RANGE_GIVEUP_HOURS` (2026-10-19) | `24` | integer `1–168` | How long a range keeps retrying before it can become `failed`. A failed range holds back the digest until an admin retries or dismisses it on Sync Status. |
| `GITHUB_AUDIT_NEW_BRANCH_LOOKBACK_DAYS` (2026-10-19) | `30` | integer `1–90` | How far back a new branch's own history is read (branch tracking): new branches are read from their own commits rather than compared with the default branch, and this bounds the read so an imported old history is not swept in. Also bounds the fallback read of a moved branch whose old tip is gone. Remains the default for the first organisation; an organisation's own **Branch history lookback (days)** overrides it (2026-11-17). |
| `GITHUB_ORG_SYNC_HOURS` (2026-10-19) | `24` | one of `0, 6, 12, 24` (`0` = off) | Cadence of the scheduled whole-org repo sync (`GithubOrgSyncSchedulerService`, the same call as the admin "sync org" button). Runs whatever `GITHUB_AUDIT_SYNC_MODE` is, so a repo nobody registered is picked up within a day. |
| `GITHUB_AUDIT_MAX_PAGES` | `200` | integer `1–1000` | Runaway guard on audit-log pagination (200 × 100/page = 20,000 pushes). Hitting it **fails** the run rather than silently stopping. |
| `GITHUB_AUDIT_TOKEN` | *(none)* | an org-owner **classic** PAT with `read:audit_log`, SSO-authorized for the org | Resolved by `SecretsService` from the GitHub configuration's `auditLogTokenRef` secret ref (DB store, then env fallback). It is a **separate credential from the collector token** — used only for the audit-log call; Compare, `matching-refs` and commit-detail calls keep using the connection's own `secretRef`. Never store it in `values`; it is a credential, not configuration (see [security/AUTH-AND-RBAC.md §7](../security/AUTH-AND-RBAC.md)). |
| `GITHUB_AUDIT_LAG_WARN_MINUTES` (2026-10-12) | `30` | integer `5–1440` | The **effective** threshold is `max(GITHUB_AUDIT_LAG_WARN_MINUTES, 2 × GITHUB_AUDIT_SYNC_INTERVAL_MINUTES)` — at a 60-minute interval the checkpoint is legitimately up to an hour old before every run, so the default 30 would otherwise warn on every healthy run (60-minute interval ⇒ 120). The same effective value drives both the run warning and `status().behind`. A pre-run checkpoint older than the effective threshold logs a warning and prefixes `run.error` with "Audit sync is N minutes behind." Measured against the checkpoint as it stood *before* the run, so a cron that silently stopped firing still shows as behind (`GET .../audit-sync/status`'s `lagMinutes`/`behind`, §6.5). |
| `GITHUB_AUDIT_FULL_SWEEP_MINUTES` (2026-10-12) | `60` | one of `0, 30, 60, 120, 240` (`0` = off) | Cadence of the full branch sweep (`GithubAuditSchedulerService.sweepTick`): lists every registered repo's branches and plans ranges from the tip diff, independent of the audit log — the backstop for pushes the audit log never records (web/API pushes). **Quota cost:** about one `matching-refs` call (plus one per extra page of branches) per registered repo per interval, on the **collector token**'s `core` bucket, plus the Compare/detail calls for whatever moved — charged against the same run-level budget as the audit run, so it stops at `GITHUB_BACKFILL_RATE_RESERVE` rather than spending into it (unswept repos are named in the run's `error` and picked up next interval). On a large org, weigh this against the regular pollers before choosing `30`. Never reads the audit log and never moves `checkpointAt`/`seededAt`. Shares the per-tenant run claim with the audit cron; waits until the tenant's seeding has completed. Fires **2 minutes past** its slot (`30` ⇒ :02 and :32; `60` ⇒ :02 hourly; `120`/`240` ⇒ :02 every 2/4 hours) so it never lands in the same minute as an audit tick (every allowed audit interval fires on a multiple of 5 minutes) and never loses the shared claim to it. |
| `GITHUB_AUDIT_NEW_REPO_MAX_BRANCHES` (2026-10-12) | `50` | integer `0–500` | A repo the audit log shows a push to, with no GitHub connection at all in the tenant, is auto-registered (as the admin org sync would) and seeded; it is additionally given a `new_ref` range per non-default branch only when it has at most this many branches — above it, seeded only, noted in `run.error`. `0` means always seed only. Since 2026-10-26 the same cap governs reading the branch history of any repo the route sees for the first time in ingest mode (org-synced, added by hand, or re-read from Sync Status). Remains the default for the first organisation; an organisation's own **Max branches to read** overrides it, and an added organisation with none set uses 200 (2026-11-17). |

Execution also respects the existing `GITHUB_BACKFILL_RATE_RESERVE` ([api/README.md §3.2](../api/README.md)): Compare and detail calls are charged against a run-level `core` budget estimate (latest remaining minus the reserve), and exhausting it stops the run, leaving the remaining ranges `pending` for the next tick.
### 5.2 Copilot usage metrics (`GITHUB_COPILOT_*`, [ADR-0012](../ADR/0012-per-developer-copilot-usage.md))

| Variable | Default | Values | Purpose |
|---|---|---|---|
| `GITHUB_COPILOT_USAGE_SYNC` | off | unset, or `on`|`true`|`1` / `off`|`false`|`0` (case-insensitive) | Deployment-wide switch for the Copilot usage sync (api/README.md §3.3). Unset is **off**. Off makes the daily cron a no-op and the admin run-now endpoint return `400`. An unrecognised value fails `validateEnv` at boot. Read from the process environment, so a change needs a restart. |
| `GITHUB_COPILOT_BACKFILL_DAYS` | `28` | integer `1–365` | How far back the **first** run reaches. Later runs continue from the cursor, so raising this afterwards does not re-backfill. |
| *(token)* | none | `secretRefs.copilotMetricsTokenRef` on the `github` configuration | Its own credential, never the collector's `tokenRef`. Either an org owner's classic PAT with `read:org`, or a fine-grained token with "View organization Copilot metrics". It must be SSO-authorized for the org. Seat status (`Seat, not used` / `No seat`) needs the **org-owner** classic PAT, because GitHub restricts the seats endpoint to owners; a fine-grained token gets usage only. Resolved by `SecretsService` (DB store, then env fallback); never store it in `values`. |

**Prerequisite outside SprintIQ:** the org's (or enterprise's) **"Copilot usage metrics" policy must be enabled**. Otherwise GitHub refuses the report and the sync records `lastStatus: forbidden`.

### 5.4 Sprint verification (`SPRINT_VERIFY_*`, [ADR-0017](../ADR/0017-sprint-metric-verification.md), 2026-12-21)

| Variable | Default | Values | Purpose |
|---|---|---|---|
| `SPRINT_VERIFY_TIME_BUDGET_MS` | `900000` (15 min) | positive integer (ms) | Wall-clock ceiling for one run's GitHub and Jira reads. Whatever is unread when it expires is reported as not fully read, never as missing. A run still "running" 5 minutes past it is marked failed (abandoned). |
| `SPRINT_VERIFY_JIRA_MAX_REQUESTS` | `200` | positive integer | Jira search pages one run may request. The Jira side also stops at its first 429. |
| `SPRINT_VERIFY_RETENTION_DAYS` | `730` | positive integer (days) | Runs older than this are deleted by the daily purge (03:00, worker only), audited per tenant. |

Runs are claimed by a worker-only cron every minute, one at a time and never two for one tenant; the GitHub side keeps `GITHUB_BACKFILL_RATE_RESERVE` for scheduled collection, and waits out a throttle of up to two minutes. A run shares the collectors' hourly GitHub quota, so several runs in one hour can end Incomplete with `budget_reserved`; run it again after the reset the page names. **Migration:** `20261221100000_sprint_verification_run` adds one table and nothing else; apply it by hand on the host as usual (`npx prisma migrate deploy`), before the new build starts.

### 5.3 Developer activity verification (`GITHUB_VERIFY_*`, [DASHBOARDS.md §4.4.3](../features/DASHBOARDS.md))

| Variable | Default | Values | Purpose |
|---|---|---|---|
| `GITHUB_VERIFY_TIME_BUDGET_MS` (2026-10-29) | `120000` | positive integer (ms) | Wall-clock ceiling for one verification run's GitHub read. Whatever is still unread when it expires is reported as unverified (`time_budget`), never as missing. Keep it below any proxy/ingress timeout in front of the API, because the request is synchronous. |

A run always uses the **GraphQL** transport, whatever `GITHUB_COLLECTION_MODE` is, with each repository's own connection token. It draws on the GraphQL points bucket, which is separate from REST's `core` bucket. It stops at `GITHUB_BACKFILL_RATE_RESERVE` like the reconcilers, so verification cannot starve scheduled collection. By the query shapes, and not yet measured on the reference org, a run costs about one point per repository read plus one per 10 active branches. "Where they worked" reads only a developer's repositories. "All repositories" reads every collected one.

### 5.4 Multiple GitHub organisations ([ADR-0013](../ADR/0013-multiple-github-organisations.md))

Each GitHub organisation is its own `github` configuration row (`github/default` for the first, `github/<lowercased login>` for the rest). Procedure: [runbooks/add-github-organisation.md](../runbooks/add-github-organisation.md).

- **Token refs are per organisation, with inheritance.** `tokenRef`, `auditLogTokenRef` and `copilotMetricsTokenRef` left blank on an additional row resolve to the `default` row's ref. Set a ref on the additional row to override it.
- **A fine-grained PAT covers one organisation.** It is bound to a single resource owner. Use one fine-grained PAT per organisation under its own ref (for example `GITHUB_TOKEN_NHWEBSITE`), or one classic PAT SSO-authorized for every organisation.
- **The audit-log token must belong to an owner of each organisation** and be SSO-authorized for it (§5.1). Without that the organisation's audit run fails with a refused-token status; the other organisations are unaffected.
- **Env tunables apply to every organisation.** `GITHUB_ORG_SYNC_HOURS`, `GITHUB_AUDIT_*`, `GITHUB_BACKFILL_RATE_RESERVE` and `GITHUB_COPILOT_USAGE_SYNC` are global; there are no per-organisation values.
- **Migration `20261116100000_multi_github_org`** is applied by hand (`npx prisma migrate deploy`) before the new build starts, as for every migration (§3.1, §6.6). It adds a column and backfills it, but it also drops the unique index `collectors_github_audit_checkpoint_tenantId_key`, which the previous build's checkpoint `upsert({ where: { tenantId } })` relies on — so **rolling back the build is not a plain redeploy**. The preferred rollback is to disable the additional organisation's row (no code rollback). To roll back the build, first restore the index: `CREATE UNIQUE INDEX "collectors_github_audit_checkpoint_tenantId_key" ON "collectors_github_audit_checkpoint"("tenantId");` It only succeeds while each tenant has exactly one checkpoint row; otherwise first delete the additional organisations' checkpoint rows (`DELETE FROM "collectors_github_audit_checkpoint" WHERE "organization" <> '<default org login>';`). Runs written by the old build after a rollback carry a NULL `organization` and do not appear in per-organisation status after re-deploying.

---

## 6. Collector operations

### 6.1 Inbound webhooks
- **Public, signature-verified endpoints** `/webhooks/{source}`. Verification happens **in the application** (per-provider scheme — GitHub `X-Hub-Signature-256`, GitLab token, Jira/ADO secret/JWT, Sonar HMAC, Jenkins token); the WAF/edge rate-limit is defense-in-depth, not a substitute.
- **Ack after durable raw-persist** (`202`), then normalize asynchronously — keeps provider deliveries fast and within their timeout windows.
- **Idempotency** on `(tenant_id, idempotency_key)` so webhook + poller never double-count.
- **Dead-letter queue** for payloads that fail validation/processing, with alerting (BC-0/16) and replay from the raw store.

### 6.2 Scheduled pollers
- Run in `worker` on the NestJS Scheduler. Redis leader election is the target, not the current state (see §4): today each job that must fire once guards itself in the database.
- **Per-connection cursors** (BC-0 `sync_cursors`) advance each poll — saved by the scheduler only after the pass's events are all ingested, so a crash mid-ingestion re-reads rather than skips (api/README.md §12 #76); **rate-limit budgets** (Redis) prevent tripping source API limits; **backoff** on 429/secondary limits.
- **Cadence defaults:** high-churn entities (issues/PRs) minutes→hourly; full inventory (projects/repos) daily; reconciliation sweeps periodic. Stagger across tenants/connections to smooth load.
- **Backfill** on new connections runs as bounded, resumable paginated jobs.

### 6.3 Integration health
Surfaced from BC-0 → admin dashboard (architecture §9.7): connection status, last-sync, ingestion lag, linkage coverage, DLQ depth, rate-limit headroom, webhook delivery failures. Alerts fire on broken connections, lag thresholds, and DLQ growth.

### 6.4 Daily commit digest rollout (BC-15)

The tracked-roster inactivity digest to Microsoft Teams — full behavior spec [features/NOTIFICATIONS.md](../features/NOTIFICATIONS.md), governance [ADR-0009](../ADR/0009-attributed-commit-digest.md). It runs as a `worker`-role cron (§1): `NotificationSchedulerService.shouldSweep()` skips the sweep in production unless `appRole` is `worker`, since every role loads the same cron handler (§1's role-gating pattern) and outbound egress is collector/worker-only. That gate is scoped to production (`env === 'production'`) rather than the role alone, because dev's single process defaults `APP_ROLE` to `api` (`.env.example`, `docker-compose.yml`) and still needs the digest to fire — gating on role unconditionally would silently stop it running locally, which is not what "all three roles run in one process" (§1) means. It is the first attributed, individual-naming notification this platform ships, so its rollout is deliberately staged rather than "enable and forget."

1. **Apply the migration by hand first.** `20260918120000_add_commit_tracking_roster` adds `notification_tracked_developer` and `notification_no_commit_run` (DATA-MODEL.md §14). §3.1 above describes migrations applying automatically via the image's `CMD` (`prisma migrate deploy && node dist/main.js`) — but that only holds **if the host actually runs that `CMD`**. On a host whose start command overrides it to `node dist/main.js` directly (§3.1's own documented caveat), migrations do not run on deploy, and this one must be applied by hand: `npx prisma migrate status` first to confirm it is genuinely pending, then `npx prisma migrate deploy`.
2. **`rm -rf dist` before `nest build`.** A failed build with `deleteOutDir` leaves a running server with a gutted `dist` — it presents as an authentication failure, not a build failure, and is easy to misdiagnose as a token/quota problem instead.
3. **Run the roster seed in report-only mode first.** `npm run digest:roster` (`backend/scripts/seed-tracked-developers.ts`), no `--apply`. Its real output is the report: which of the roster's logins do not resolve to a known `DeveloperIdentity`. Some are expected not to — a renamed account, a login that never committed, someone whose identities need an `IdentityOverride` merge — and those need human review before they could ever reach a Teams message; an unresolved entry is never named, but a login typo that happens to resolve to the *wrong* person would be.
4. **Seed for real** — `npm run digest:roster -- --apply` — once the report from step 3 has been reviewed. Then build the Power Automate flow and paste its Workflows URL as the `teamsWebhookRef` secret value (never as a plaintext value in `values` — see [security/AUTH-AND-RBAC.md §7](../security/AUTH-AND-RBAC.md)). The payload (`buildDigestCard()`, [features/NOTIFICATIONS.md §7](../features/NOTIFICATIONS.md)) supports **either** of two flow shapes, built from the same webhook, and either keeps working regardless of which the other is set up for:
   - **"Post card in a chat or channel"** — reads `attachments[0].content` as the Adaptive Card body.
   - **"Post message in a chat or channel"** — reads a plain field, Message set to `@{triggerBody()?['text']}`, which the payload's top-level `text` field (HTML, `<br>`-separated lines) fills. If the flow's trigger ("When a Teams webhook request is received") has a **Request Body JSON Schema** set rather than left generic, that schema's top level needs a `text` string property — an object trigger schema that omits it can silently drop the field before the action ever runs, which reproduces the same empty-message-with-202 failure this field exists to fix.

   **Leave `dailyDigestEnabled` off for now** — it is the flag that makes the unattended cron pick this tenant up (`NotificationsService.tenantsToDigest()`), and it stays off until step 6, so nothing posts automatically before a human has verified the output.
5. **`dryRun` the digest and reconcile by hand.** `POST /admin/notifications/no-commit-digest/run` with `{ "dryRun": true }` — this needs only the seeded roster, not the webhook secret, since a dry run posts nothing. Compare its `flagged`/`unresolved`/`incomplete` output against the Activity Overview board (DASHBOARDS.md §4.4.1) for the same IST day. If the two disagree, stop and understand why before anything is posted — a disagreement here means the parity guarantee ADR-0009 depends on has broken. **The "Test the notification" panel** on `/engineering-activity/tracked-developers` (`frontend/src/modules/admin/NotificationTestPanel.tsx`) is the UI alternative to the curl above — its **Preview** button sends the same `{ dryRun: true }` request and renders the reporting day, outcome, flagged names, and non-zero unresolved/incomplete/unattributed counts, without needing a terminal.
6. **One deliberate live post, then flip `dailyDigestEnabled` on.** With the webhook secret already set (step 4), `POST .../run` **without** `dryRun` sends one real card to the channel — this works regardless of `dailyDigestEnabled`, since that flag only gates the cron sweep, not a manual admin-triggered run. Confirm the card actually landed in the target Teams channel and reads correctly (the mandatory rule line included, §7 of the feature doc) before turning `dailyDigestEnabled` on. Only after that does the 09:30 IST Monday–Friday cron take over unattended. The same panel's **"Send to Teams now"** button performs this step (behind its own confirmation naming the reporting day and the developers to be named); if the day already sent, the panel surfaces the resulting 400 as an "already sent" state with a separate, separately-confirmed **"Send again anyway"** action rather than a generic error, mirroring `force: true` on the endpoint.
7. **(2026-10-30) Make sure the hosted process is one that fires.** The send is 09:30 IST, Monday to Friday. On the hosted site, a process started with `NODE_ENV=production` sends only if `APP_ROLE=worker`. The `.env.example` default is `api`, which **collects data normally but never sends the digest**: the collector pollers are not role-gated, so nothing else looks wrong. Run a single-process host either as `worker` or with a non-`production` `NODE_ENV`, and leave `DIGEST_CRON_ENABLED` unset.

   **Deploy in this order** on a host that runs `node dist/main` (often under `nest start --watch`), where nothing applies migrations:
   1. Stop the backend, including the watcher, so it doesn't restart into new code mid-deploy and `prisma generate` can replace the engine DLL.
   2. Check out the code, then `cd backend && npm ci`.
   3. `npx prisma migrate status`, then `npx prisma migrate deploy`. This applies `20261030120000_digest_run_trigger`, which is additive and safe to apply before the code.
   4. `npx prisma generate`. Without it, the build fails type-checking on the new `trigger` field.
   5. `rm -rf dist && npm run build` (step 2's caveat), then build and deploy the frontend for the runs panel.
   6. Start the backend.

   **Skipping step 3 fails silently** (reproduced 2026-10-30): the 09:30 run computes the list, then `noCommitDigestRun.create` throws "The column `trigger` does not exist". Nothing is posted and **no run row is written**. The only trace is one `Daily digest failed for <tenant>` ERROR line, and `/health` stays `ok`.

   Then check the startup log for `Daily digest cron armed: 09:30 IST, Mon–Fri`. If it says `will not fire in this process` or `disarmed`, fix that before relying on the automation. There is no catch-up: a process that is down at 09:30 sends nothing that day, and the day is sent by hand from the panel.
8. **Confirm the first unattended morning.** After 09:30 IST on the next weekday, "Recent digest runs" on `/engineering-activity/tracked-developers` (or `GET /admin/notifications/no-commit-digest/runs`) should show the previous working day with **Automatic (09:30 IST)**, and the card should be in the channel. No row at all means the cron did not fire. Check the host was up, the boot log line, and `dailyDigestEnabled`, in that order.

### 6.4.1 `DIGEST_CRON_ENABLED`: the deployment-wide kill switch

On top of `dailyDigestEnabled`, `NotificationSchedulerService` also checks the `DIGEST_CRON_ENABLED` environment variable (parsed into `notifications.digestCronEnabled` in `configuration.ts`, tri-state `boolean | undefined`) before it sweeps, alongside the existing role/environment gate (`shouldSweep()`, §1). It exists to let an operator arm and disarm the *entire deployment's* cron without touching per-tenant DB state — an incident, a maintenance window, or "we are not confident in this yet and want to hold every tenant back at once."

- **Unset/empty** (the default — leave it this way in normal operation): identical to today. The per-tenant `dailyDigestEnabled` flag alone decides who gets swept.
- **Falsey** (`false`/`0`/`off`, case-insensitive): the sweep does not run **at all**, for any tenant, no matter what any tenant's `dailyDigestEnabled` says. The scheduler logs one clear line (`Daily digest cron disabled by DIGEST_CRON_ENABLED environment variable...`) so a quiet channel is diagnosable from the log rather than assumed to be a bug.
- **Truthy** (`true`/`1`/`on`, case-insensitive): still just permission to run — the per-tenant flag still decides who is actually swept. **It does not force-enable any tenant.** This is deliberate and asymmetric: a symmetric switch that could turn on notifications for every tenant with a webhook configured would let one env edit start naming people in Teams channels belonging to tenants who never opted in, which is exactly what CLAUDE.md's multi-tenant isolation and ethics-first rules forbid. Do not "simplify" this into a force-enable switch.

**Takes effect only on restart.** `configuration.ts` parses `process.env.DIGEST_CRON_ENABLED` once at process boot; changing it in a running deployment's environment has no effect until the affected `worker` pods restart. The per-tenant `dailyDigestEnabled` flag has no such lag — it is read fresh on every sweep from `tenantsToDigest()`, so it remains the **live, no-restart control** for day-to-day per-tenant enable/disable.

### 6.5 GitHub audit-log commit discovery rollout ([ADR-0010](../ADR/0010-github-audit-log-commit-discovery.md))

The third commit-discovery route — org audit log → branch-tip diff → Compare, feeding the existing ingestion pipeline. Full behaviour: [api/README.md §3](../api/README.md), env vars: §5.1 above.

1. **Apply migrations `20261006120000_add_github_audit_sync` and `20261012120000_audit_sync_hardening` by hand.** Same caveat as §6.4 step 1 — on a host whose start command doesn't run `prisma migrate deploy` automatically, this is not optional. `npx prisma migrate status` first to confirm which are genuinely pending, then `npx prisma migrate deploy` (it applies both, in order). **Until the second (`20261012120000_audit_sync_hardening`) is applied, the 2026-10-12 code cannot run:** every audit and sweep run fails, `GET .../audit-sync/status` errors, and — once the route is in `ingest` mode with the full sweep enabled — the digest withholds names on every day (gate 1b reads the new `trigger` column and fails closed when coverage cannot be checked). A host that applied only the first migration before 2026-10-12 must apply the second before deploying this code. Stop the backend before the subsequent `npx prisma generate` and `rm -rf dist && nest build` (§6.4 step 2's caveat applies here too).
2. **Set the audit credential.** Put the org-owner classic PAT (`read:audit_log`, SSO-authorized) in `backend/.env` as `GITHUB_AUDIT_TOKEN` (or whatever env var the secret ref will point to), then in Admin → Configuration → GitHub save **"Audit-log token secret ref"** (`auditLogTokenRef`) with that env var's name — never the token value itself.
3. **Deploy in `shadow` first.** Set `GITHUB_AUDIT_SYNC_MODE=shadow`, restart (`rm -rf dist`, rebuild, restart). The very first run for a tenant is the **seeding pass**: two calls per active repo (default branch + branch tips), no Compare at all — it only captures today's branch tips as the diff baseline. It stops at the rate reserve and resumes next run if the quota runs short; repos GitHub answers 404/403 for are skipped and named in the run's `error` (`reposUnseedable`) rather than blocking seeding. If you trigger it by hand (`POST /admin/configurations/github/audit-sync/run`), the request is synchronous and the seeding pass can take **minutes** on a large org — let it finish; a second run for the same tenant (cron or manual) meanwhile returns `skipped` (one run per tenant at a time). In production the cron runs only on the `worker` pod.
4. **Watch shadow mode for several days.** Check `GET /admin/configurations/github/audit-commit-report?day=YYYY-MM-DD` ([api/README.md §9](../api/README.md)) daily against independent ground truth (design spec §9) before trusting the route. Its `rangeDetails` lists every range created that day with the SHAs it processed and each one's outcome (`wouldIngest` / `alreadyPresent`, and `ingested` once in `ingest` mode), so the comparison with ground truth is SHA-by-SHA, not just counts. **Auto-registration behaves differently by mode** (2026-10-12): in `shadow` mode, a push to a repo with no GitHub connection at all is only *reported* — `reposWouldRegister`, named in `run.error` — and nothing is created; shadow must never make the regular collectors start backfilling a repo it hasn't verified yet. Only in `ingest` mode is the connection actually created (`reposRegistered`, org-sync shape, seeded, `new_ref` ranges up to `GITHUB_AUDIT_NEW_REPO_MAX_BRANCHES`), audit-logged as `connection.auto_registered`.
5. **Switch to `ingest` and restart.** Ranges that completed in `shadow` mode within the last 7 days are replayed and actually ingested. **Historical figures move** when this happens — branch-only commits appear for days already shown on dashboards — so announce it before flipping the switch, don't let people discover it.
   **Then fill in branch history** (2026-10-26). Ranges from the initial seeding pass covered only pushes made after it, so older branches are missing from Developer pages. Run `POST /admin/configurations/github/audit-sync/backfill-branch-links` until `done`, then press **Re-read branch history…** on Sync Status (`POST …/audit-sync/reread-branch-history`). The next branch sweep reads every branch back `GITHUB_AUDIT_NEW_BRANCH_LOOKBACK_DAYS`. Expect the digest to stay withheld until those ranges finish, and `coreRateRemaining` to dip.
6. **Rollback is just `off`.** Set `GITHUB_AUDIT_SYNC_MODE=off` and restart. Commits already ingested stay (idempotent keys, full lineage) — turning the route off only stops new discovery, it never un-ingests anything.
7. **Signals to watch**, in the scheduler/sync log line and the day report: `status` and any `Retention risk` warning (logged at error level once the checkpoint is over 6 days old), `failedRanges`, `pendingRanges` growth over time, `truncatedRanges`, `coreRateRemaining` / `auditRateRemaining`, and run `durationMs`. **(2026-10-12)** `GET /admin/configurations/github/audit-sync/status` ([api/README.md §9](../api/README.md)) is the single place to check all of this live without reading logs: `lagMinutes`/`behind` (alarmed past `max(GITHUB_AUDIT_LAG_WARN_MINUTES, 2 × interval)`, default 30 minutes at the default 5-minute interval — well inside the 7-day retention window), `pendingRanges`/`failedRanges`, `lastRunAt`/`lastStatus`/`lastError`, and `lastFullSweep` (the most recent full-branch-sweep run, or `null` if the sweep has never run for the tenant).
8. **The full branch sweep runs independently once seeding has completed** (2026-10-12) — `GithubAuditSchedulerService.sweepTick`, `GITHUB_AUDIT_FULL_SWEEP_MINUTES` (default 60; `0` turns it off). It lists every registered repo's branches and plans ranges from the tip diff exactly like discovery, with no audit evidence attached, closing the audit log's web/API-push blind spot (#58) to within one sweep interval. It shares the per-tenant run claim with the audit cron (the two never run at once for a tenant), and it never reads the audit log or moves `checkpointAt`/`seededAt` — a healthy sweep does not make an unhealthy audit cron look caught up. No separate rollout step is needed: it starts on its own cadence as soon as the tenant is seeded.
9. **Keep `dailyDigestEnabled` off** until the route's acceptance (design spec §9) has passed — the digest must not name people off figures this route hasn't yet been verified against. Once live in `ingest` mode with an audit-log token ref configured, the digest additionally gates on this route's own coverage of the reported day (gate 1b, [features/NOTIFICATIONS.md §4](../features/NOTIFICATIONS.md)) — if a morning's card comes back `withheld_stale_data` and gate 1's own connections all look healthy, check `GET .../audit-sync/status` next: a `lagMinutes` past threshold, a pending/failed range — or a `shadowed` range still inside the 7-day replay window — created since the reported day began, or (with the sweep enabled) no successful `ingest`-mode `lastFullSweep` that started after the day ended, are the three things gate 1b itself checks, in that order. A pending, failed or not-yet-replayed shadowed range withholds the digest for its creation day and every earlier reported day until it completes or an admin resolves it; it never affects a later day. A `failed` range does not clear on its own — resolve it (re-run the sync so it retries, or accept the gap) before the digest will name anyone for a day it affects.

An unrecognised value (e.g. `DIGEST_CRON_ENABLED=flase`) fails `validateEnv` at boot rather than being silently treated as unset — a typo here has an unusually bad failure mode (a real person's name reaching a channel because an operator believed the cron was disarmed), so it fails loudly instead of guessing.

**Does not affect `POST /admin/notifications/no-commit-digest/run`.** The manual endpoint calls `NotificationsService.runNoCommitDigest()` directly and never passes through the scheduler, so it keeps working regardless of `DIGEST_CRON_ENABLED` — including with the cron disarmed. This is how step 5's `dryRun` and step 6's one deliberate live post are performed, and it must keep working precisely when an operator has reason to hold the unattended cron back.

### 6.6 Copilot usage sync rollout (BC-1, [ADR-0012](../ADR/0012-per-developer-copilot-usage.md))

1. **Apply the migration by hand.** `20261015120000_add_copilot_usage` is additive only: `collectors_github_copilot_sync`, `code_copilot_usage_day`, `code_copilot_report_day` and `code_copilot_seat`. Run `prisma migrate status` first, as for every migration here. Then stop the backend before `prisma generate` (the engine DLL is locked while it runs), `rm -rf dist`, build, and restart.
2. **Check access before turning anything on.** With the intended token, `GET /orgs/{org}/copilot/metrics/reports/users-1-day?day=<3 days ago>` (header `X-GitHub-Api-Version: 2026-03-10`) must return `200` with `download_links`. A `403` means scope, SSO authorization, or the "Copilot usage metrics" policy.
3. **Configure.**
   - Store the token under a ref, e.g. `GITHUB_COPILOT_TOKEN`.
   - Set `copilotMetricsTokenRef` on the active `github` configuration.
   - Set `GITHUB_COPILOT_USAGE_SYNC=on` on the worker, and restart.
4. **First run.** `POST /api/admin/configurations/github/copilot-sync` backfills `GITHUB_COPILOT_BACKFILL_DAYS`. Then check `GET .../copilot-sync/status`: `lastStatus: ok`, and `lastCompleteDay` about 2 days ago.
5. **Spot-check two developers.** Compare their Overview cells against the downloaded NDJSON for the same days. The column appears on the Overview only once a report day exists.

The cron runs daily at **04:30 UTC** on the worker role (`GithubCopilotSchedulerService`). Every run is audit-logged (`collector.copilot_usage_sync`). To turn the sync off, set `GITHUB_COPILOT_USAGE_SYNC=off` and restart. Data already collected stays, and the column keeps showing it with its data date.

---

### 6.6 Merge-commit parent-count backfill (one-off, 2026-10-15)

Migration `20261015130000_add_commit_parent_count` adds `code_commit.parentCount`. New commits carry it from collection; history needs one backfill, after which merge commits drop out of every commit-based count and LOC figure (METRICS.md §0):

1. Apply the migration (on the host: `npx prisma migrate deploy` by hand — it does not self-apply; see §3.1).
2. Deploy the backend, then call `POST /api/admin/configurations/github/reconcile-commit-parents` as an admin, passing each response's `nextCursor` back as `?after=` until `done: true` (api/README.md §9). On the GraphQL transport each 5,000-commit pass costs about 50 GraphQL points; the reference tenant took 15 passes.
3. Expect activity LOC to fall sharply (43% on the reference tenant) the moment the backfill lands. That is the correction, not a regression — every view states how many merges it left out.

Until the backfill finishes, un-backfilled commits count as ordinary commits, so figures move gradually toward the corrected value; nothing is ever over-excluded.

### 6.7 GitHub repository identity and lifecycle ([ADR-0015](../ADR/0015-github-repository-identity.md), [ADR-0016](../ADR/0016-github-repository-lifecycle.md))

Migration `20261130100000_github_repo_id_expand` adds nullable `repoId` columns (DATA-MODEL.md §5.1). New collection fills them; history is filled once by `backend/scripts/github-repo-identity.ts`, run from `backend/` with the tenant's secrets in the environment (`SECRETS_ENCRYPTION_KEY`, token env vars).

**Deploy order on the host (ADR-0015 A1 + A2 and ADR-0016, one release, 2026-11-30).** The identity change was planned as two deploys and ships as one, so the expand migration is applied on its own first. `migrate deploy` would otherwise run the contract migration straight after it, before the backfill, and its guard would refuse. That leaves a failed migration that blocks every later deploy. **The backend and worker stay stopped from step 1 to step 8**: the new code's writes need the repo-id unique keys that only the contract migration creates. Run everything from `backend/` with the tenant's secrets in the environment. Do each dry run, read it, then apply.

1. Stop the backend and worker (and any `nest --watch`).
2. `npx prisma migrate status`. Expect pending: `20261127100000_remove_aprm_app_connection` (unless PR #78 was already applied), `20261130100000_github_repo_id_expand`, `20261130105000_github_repo_id_fill_null`, `20261130106000_github_repo_id_rekey_zero_placeholder`, `20261130107000_github_repo_id_legacy_placeholder`, `20261130110000_github_repo_id_contract`, `20261130120000_github_repo_lifecycle`.
3. Apply **only** the expand migration (and the aprm-app one, if pending, first), by hand: for each, `npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/<name>/migration.sql` then `npx prisma migrate resolve --applied <name>`.
4. Backfill: `npm run github:repo-identity -- --tenant <t>` (dry run), then `--apply`.
5. Alias merge: `... --merge-aliases`, then `--merge-aliases --apply`.
6. `npx prisma migrate deploy`. This applies the three placeholder migrations, then the contract migration and the lifecycle migration. **Every `repoId` the backfill left NULL ends up as the per-repository placeholder `legacy:{repoFullName}`** in the six row tables (not connections or the lifecycle table). This is the same ID the backfill gives a name it cannot resolve, and `--rekey`, `--rekey-refs` and correlation already recognise it. Every row of one repository shares it, so reviews stay joined to their PR and branch links to their commit. It cannot collide on the contract's unique keys, because `(tenantId, repoFullName, key)` was already unique. Repository renames are treated as out of scope, so one name means one repository. It is not the real repository ID, though: a later poll of that repository writes under its real ID, beside the placeholder rows. So check that the backfill left nothing NULL you could have resolved first.
   - **How it gets there.** The fill (`20261130105000`) first shipped with a shared `'0'` (PR #80, which collides) and was then changed to a per-row ID: the row's own ULID, its PR's ID or its commit's ID (PR #81, which splits a repository). A host may have applied either version.
   - `20261130106000` turns any `'0'` into per-row IDs.
   - `20261130107000_github_repo_id_legacy_placeholder` then turns any `'0'`, and any `repoId` that is neither all digits nor already `legacy:`, into `legacy:{repoFullName}`. Real IDs and existing `legacy:` IDs are untouched.
   - Each is a no-op where there is nothing to convert, and `migrate deploy` applies them even if the contract already ran.

   If a contract run already failed, clear it first: `npx prisma migrate resolve --rolled-back 20261130110000_github_repo_id_contract`.
7. Re-key raw events: `... --rekey`, then `--rekey --apply`. Re-key correlation refs: `... --rekey-refs`, then `--rekey-refs --apply`. Repair overwritten rows: `... --repair`, then `--repair --apply`.
8. Rebuild (`rm -rf dist` first) and start the backend and worker.
9. Verify: the checks under each step below; Sync Status shows no new failures; `athmahealth/cssd` shows PR #1 twice (one per repository id); within one audit tick `collectors_github_repo_lifecycle` has rows for each organisation with an audit-log token.

**Backfill (steps 4–5).** The default run is report-only and writes nothing to the database. It resolves each repo name (every connection and every name on a GitHub row) with `GET /repos/{name}` and reads each organisation's audit log for `repo.create` / `repo.destroy`, which together give the name's generation timeline. A single-generation name gives every row its id. For a name with several generations each PR, commit and branch link is placed by its own raw events' collection time, reviews follow their PR, and ref tips and push ranges (no raw events) are placed by their own timestamp. Rows whose raw events span more than one generation were overwritten by the later repo: they get the latest generation and are listed under `collisions`. A name that GitHub 404s, whose audit log was read and has no entry, gets `legacy:{repoFullName}` and is listed under `legacy`. `--apply` fills only rows whose `repoId IS NULL`, one transaction per name; raw-event payloads are never edited.

- `--apply` **refuses** (exit 1, nothing written) when evidence is incomplete: an organisation's audit log could not be read (no `auditLogTokenRef`, empty token, HTTP error, rate limit) or a name's `GET /repos` failed with anything but a 404 (no token, 403, rate limit, 5xx). A filled row is never revisited, so incomplete evidence is never guessed.
- `--allow-partial` (only with `--apply`) overrides the refusal: blocked names are skipped, left NULL and listed under `blocked`; everything else is filled. Re-run after fixing the cause to pick the skipped names up.
- Report: `./github-repo-identity-report.json` in the working directory, or `--out <path>`. It holds the orgs read, `blocked`, per-table totals, per-repo generations and decisions, `collisions` and `legacy`. The path is also recorded in the audit row.
- Audit: every `--apply` writes one `collectors.github_repo_identity.backfill` row (outcome, rows updated per table, names completed and skipped, collision and legacy counts), including a failed run, since transactions commit per name.

**Alias merge (steps 6–7).** A renamed repo (`prr` → `pas`) holds the same PRs and commits under both names. `--merge-aliases` finds every repo id held under more than one `repoFullName`, takes GitHub's current `full_name` as canonical (the lookup must return that same id), and, per table, deletes alias rows that duplicate a canonical row (copying fields the canonical row lacks) and relabels the rest onto the canonical name. Push ranges are relabelled, never deleted. Only domain projections are touched: raw events and connections are not. The mode runs after the backfill, so the repo-id unique keys can be created in A2.

- A repo id is **blocked** (listed, not written) when no alias resolves to a canonical name, or when a relabel would collide with canonical-name rows of a different or NULL `repoId`. `--apply` refuses while any is blocked unless `--allow-partial` is passed to merge the rest.
- Alias connections keep polling, so rows can reappear under the alias name after the merge. The apply re-checks counts and reports `leftoverAliasRows`; re-run to pick them up. Since ADR-0016 the daily organisation sync retires alias connections (status `moved`), which stops this.
- Audit: every `--apply` writes one `collectors.github_repo_identity.merge_aliases` row (counts per table, `leftoverAliasRows`, repo ids completed and skipped).

**Re-key raw events (part of the A2 deploy).** Run as step 7 of the deploy order above, with collectors still stopped. Keeping collectors stopped until the re-key is applied is what avoids duplicates; `#pre-a2` below is only the safety net if they ran early. From A2 on, the collector keys code events on the id: PR `github:{repoId}:pr:{n}:{eventType}`, commit `github:{repoId}:commit:{sha}`, branch link `github:{repoId}:branch:{branch}:commit:{sha}`. Stored raw events still carry the old name-based keys, so a re-collected event would not be recognised as seen. `npm run github:repo-identity -- --tenant <t> --rekey` (dry run), then `--rekey --apply`, rewrites only the `collectors_raw_event.idempotencyKey` column, using each event's `collectedAt` and the name's generation timeline (same GitHub evidence and refusal rules as the backfill, including `--allow-partial`). Payloads are never edited and raw events are never deleted. When a re-keyed key is already held by a row from another name of the same repo id (a renamed repo's alias, `prr` / `pas`), the holder keeps the canonical key and the row being re-keyed gets `<key>#alias:<oldRepoFullName>`, whichever is older. If collectors ran after the A2 deploy but before this script, they re-collected events already stored under their name; where the id-keyed holder has the SAME name and is newer, the name-keyed row gets `<key>#pre-a2` (the safety net; the row is kept, lineage intact). Any other collision (same name with an older holder, a holder with no name, or the suffixed key itself taken) is written nowhere and listed under `unresolvedCollisions`; `--apply` exits non-zero after its audit row while any remain. Audit: `collectors.github_repo_identity.rekey`. Audit-log (`github:audit:`) and Copilot (`github:copilot:`) keys are not repo-scoped and are untouched. Verify: `SELECT count(*) FROM collectors_raw_event WHERE "idempotencyKey" ~ '^github:[^/:]+/[^:]+:(pr|commit|branch):'` is 0.

**Re-key correlation refs (A2, after `--rekey --apply`).** From A2 on, correlation writes PR refs as `{repoId}#{n}` and every reader joins on the repo id; stored edges and orphans still say `{owner/repo}#{n}`, and until they are rewritten the project rollups, traceability and Sprint Health ticket PRs find nothing for them. `npm run github:repo-identity -- --tenant <t> --rekey-refs` (dry run), then `--rekey-refs --apply`, rewrites `correlation_link."fromId"` (`"fromType" = 'pull_request'`) and `correlation_orphan."nodeRef"` (`"nodeType" = 'pull_request'`) using the generation the name pointed at: a link by its source raw event's `collectedAt` (no source event → its `createdAt`), an orphan by its `detectedAt`. Both names of a renamed repo become its one id (`prr#5` and `pas#5` → `1271020243#5`); an unresolvable name becomes `legacy:{name}#{n}`. The rows this makes identical are collapsed — links identical in (edgeType, fromId, toId) keep the oldest; orphans identical in nodeRef keep the oldest unresolved, else the oldest. That is the only deletion, and only of derived graph rows correlation rebuilds; raw events are untouched. Same evidence and refusal rules as `--rekey` (including `--allow-partial`); one transaction; audit `collectors.github_repo_identity.rekey_refs` (planned and applied counts). Verify: `SELECT count(*) FROM correlation_link WHERE "fromType" = 'pull_request' AND "fromId" LIKE '%/%' AND "fromId" NOT LIKE 'legacy:%'` is 0, the same for `correlation_orphan."nodeRef"`, and no duplicate groups remain. Reference run (tenant_seed clone): 24,268 links and 11,250 orphans rewritten (24,000 placed by source event, 268 by own timestamp; 0 legacy), 13 links and 283 orphans collapsed — the 13 links were the renamed `prr`/`pas` duplicates.

**Repair overwritten rows (after `--rekey-refs --apply`).** Before A2, a recreated repository's events overwrote the deleted one's row of the same key (`cssd` PR #1). `npm run github:repo-identity -- --tenant <t> --repair` (dry run), then `--repair --apply`, restores them from the raw events: for every name with several generations it places each raw event on the generation that held the name when it was collected and, where that generation has no PR / commit / branch-link row for it, replays it (`IngestionService.replay`) with that generation's `repoId`, oldest first. Review rows those PR events carried are re-pointed to the restored PR, and PR orphans are reconciled at the end. It needs no earlier report, and a second run plans nothing. Same evidence and refusal rules as `--rekey` (including `--allow-partial`). Report: `./github-repo-identity-repair.json` (or `--out`). Audit: `collectors.github_repo_identity.repair` (rows planned, restored, missing, reviews moved), also on failure. Raw events are never written or edited. Reference run (tenant_seed clone): 1 row restored (`cssd` PR #1 of `1359746320`), 1 review re-pointed.

**Before A2:** `SELECT count(*) FROM <table> WHERE "repoId" IS NULL` must be 0 for `code_pull_request`, `code_pr_review`, `code_commit`, `code_commit_branch`, `collectors_github_ref_tip` and `collectors_github_push_range`.

**Ongoing:** a connection whose repo was deleted and recreated restarts its walk and writes the audit action `collectors.github_repo.regenerated` (api/README.md §3).

**Repository lifecycle ([ADR-0016](../ADR/0016-github-repository-lifecycle.md)).** Needs nothing beyond the migration: the audit scheduler reads each organisation's `repo.*` entries every tick (same `GITHUB_AUDIT_*` settings and `auditLogTokenRef` as the push sync), and the 24-hour organisation sync (`GITHUB_ORG_SYNC_HOURS`) reconciles connections. A connection retired as `deleted` or `moved` shows on Sync Status with when and by whom, and stops counting as failing. To see what happened: `SELECT action, "createdAt", metadata FROM audit_log WHERE action LIKE 'collectors.github_repo.%' ORDER BY "createdAt" DESC`. An organisation without an audit-log token gets no lifecycle handling, so its 404s still fail and still withhold the digest.

## 7. Data, backup & retention

- **PostgreSQL:** automated backups + PITR; the **raw-event store is the replay source of truth** — protect it (it lets you recompute graph/metrics after logic changes). No time-based retention exists in code for domain data or raw events; the one purge is for derived evidence — sprint verification runs, deleted after `SPRINT_VERIFY_RETENTION_DAYS` (default 730, §5.4). A per-tenant retention/archival policy is not implemented.
- **Redis:** treated as ephemeral (queues / cache / rate-limit state); durable cursors live in PostgreSQL (BC-0), so Redis loss degrades throughput but does not lose data.
- **pgvector embeddings:** rebuildable from source content; backed up with the DB.
- **Tenant data residency:** single-tenant / regional deployments available for enterprise (architecture §17) — same image, isolated stack per region.

---

## 8. Security posture (deployment-level)

- TLS everywhere; WAF on the public webhook ingress; tight body-size and rate limits.
- Egress restricted to collector/worker pods (network policy).
- Secrets by reference (Vault/KMS); rotation without redeploy; never logged.
- Per-provider webhook signature verification enforced in-app (never trust the edge alone).
- All collected events and outbound deliveries audit-logged (BC-16); no secrets/PII in logs.

---

## 9. Change policy

Any change to deployment topology, the role split, ingress/webhook routing, secret handling, poller scheduling, or scaling model **must** update this document in the same change (Documentation-First per `CLAUDE.md`/`AGENTS.md`), and warrants an ADR if it alters the collector boundary or the monolith→services extraction plan. Operational step-by-step procedures belong in `docs/runbooks/`.
