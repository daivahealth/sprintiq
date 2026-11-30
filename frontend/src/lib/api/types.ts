export interface AuthUser {
  id: string;
  email: string;
  roles: string[];
}

export type UserRole =
  | "developer"
  | "team_lead"
  | "scrum_master"
  | "eng_manager"
  | "product_owner"
  | "cto"
  | "exec"
  | "admin";

export interface Tenant {
  id: string;
  name: string;
}

export interface LoginResponse {
  accessToken: string;
  user: AuthUser;
  tenant: Tenant | null;
}

/** GET /api/auth/me — current identity + active tenant. */
export interface MeResponse {
  user: AuthUser;
  tenant: Tenant | null;
}

export interface AdminRole {
  key: UserRole;
  label: string;
}

export interface AdminUser {
  id: string;
  email: string;
  displayName: string;
  roles: UserRole[];
  status: string;
}

/**
 * GET /api/dashboards/tracked-developers — the daily no-activity digest's
 * roster. `developer` is the canonical id (a GitHub login) and the key every
 * mutation is addressed by; `addedAs` is what was typed/selected when the row
 * was created, kept verbatim even if it never resolves. `resolved` mirrors
 * the backend's own definition (a key of the attribution index) so this page
 * and the digest never disagree about who is unresolved.
 */
export interface TrackedDeveloper {
  developer: string;
  addedAs: string;
  displayName: string;
  resolved: boolean;
  note: string | null;
  createdByUserId: string;
  createdAt: string;
}

/**
 * `RunDigestResult.outcome` — mirrors backend `DigestOutcome`
 * (`backend/src/metrics/no-commit-detection.service.ts`). Keep this union in
 * sync with the backend type; it is not imported directly because the
 * frontend does not depend on backend source.
 */
export type DigestOutcome =
  | "sent"
  | "sent_all_clear"
  | "withheld_stale_data"
  | "withheld_truncated_read"
  | "withheld_unevaluable"
  | "withheld_implausible"
  | "skipped_no_roster"
  | "failed";

/** POST /api/admin/notifications/no-commit-digest/run body. */
export interface RunDigestPayload {
  /** IST day key. Defaults to the previous working day. */
  day?: string;
  /** Compute and return without posting or recording anything. */
  dryRun?: boolean;
  /** Re-run a day whose run already succeeded. */
  force?: boolean;
}

/**
 * POST /api/admin/notifications/no-commit-digest/run response — mirrors
 * backend `RunDigestResult` (`backend/src/modules/notifications/
 * notifications.service.ts`).
 */
export interface RunDigestResult {
  reportedDay: string;
  outcome: DigestOutcome;
  flagged: { developer: string; displayName: string }[];
  unresolved: { developer: string; addedAs: string }[];
  incomplete: { developer: string; displayName: string }[];
  detail: string | null;
  dryRun: boolean;
  /** Active Tracked Developers entries. Absent from an older API. */
  rosterCount?: number;
  /** Tracked developers with a signal; null when the run withheld before evaluating anyone. Absent from an older API. */
  activeCount?: number | null;
  unattributedCommits: number;
}

/** What started a digest run — mirrors backend `DigestTrigger`. */
export type DigestTrigger = "cron" | "manual";

/**
 * One row of GET /api/admin/notifications/no-commit-digest/runs — mirrors
 * backend `DigestRunSummary`. Carries no names by design.
 */
export interface DigestRunSummary {
  reportedDay: string;
  outcome: DigestOutcome;
  trigger: DigestTrigger;
  rosterCount: number;
  flaggedCount: number;
  deliveredAt: string | null;
  createdAt: string;
  detail: string | null;
}

export type ConfigurationNamespace =
  | "github"
  | "jira"
  | "llm"
  | "notifications"
  | "metrics"
  | "security";

export type ConfigurationFieldKind =
  | "text"
  | "number"
  | "boolean"
  | "secret-ref";

export interface ConfigurationField {
  key: string;
  label: string;
  kind: ConfigurationFieldKind;
  required?: boolean;
  helper?: string;
  /** Regex SOURCE (not a RegExp — sent as JSON, reconstruct with `new RegExp()`). */
  pattern?: string;
  patternHint?: string;
}

export interface ConfigurationSection {
  namespace: ConfigurationNamespace;
  label: string;
  description: string;
  fields: ConfigurationField[];
}

/** GET /api/admin/configurations/catalog */
export interface ConfigurationCatalogResponse {
  secretRefHint: string;
  secretRefPattern: string;
  /** Whether pasting a secret value will actually work server-side (SECRETS_ENCRYPTION_KEY configured). */
  secretsStoreEnabled: boolean;
  sections: ConfigurationSection[];
}

/**
 * Whether this namespace is actually collecting data (a real BC-0 Connection
 * exists), not just saved. `null` for config-only namespaces (llm/notifications/
 * metrics/security) that have no underlying connection to speak of.
 */
export interface ConfigurationConnectionSummary {
  linked: boolean;
  status?: "active" | "disabled";
  lastSyncAt?: string | null;
  syncLagSeconds?: number;
  /** Why the last pass was rejected, if it was — zero events alone can't say. */
  lastError?: string | null;
  lastErrorAt?: string | null;
}

export interface TenantConfiguration {
  id: string;
  namespace: ConfigurationNamespace;
  key: string;
  values: Record<string, unknown>;
  secretRefs: Record<string, unknown>;
  status: "active" | "disabled";
  updatedAt: string;
  connection: ConfigurationConnectionSummary | null;
  /** Per secret-ref field key: whether a value is stored in the encrypted DB store. */
  secretsConfigured: Record<string, boolean>;
}

/** PUT /api/admin/configurations body. */
export interface UpsertConfigurationPayload {
  namespace: ConfigurationNamespace;
  key?: string;
  values: Record<string, unknown>;
  secretRefs: Record<string, unknown>;
  /** Actual secret values to store (encrypted server-side). Omit a field to leave it untouched. */
  secretValues?: Record<string, unknown>;
  /** Field keys whose stored secret value should be deleted. */
  clearSecrets?: string[];
  status: "active" | "disabled";
  /** Optimistic-concurrency token: the updatedAt this draft was based on. */
  expectedUpdatedAt?: string;
}

/** Response of GET /api/dashboards/pr-cycle-time (BC-13 → BC-8). */
export interface PrCycleTime {
  metric: "pr_cycle_time";
  repo: string;
  sampleSize: number;
  p50Hours: number | null;
  p85Hours: number | null;
  computedAt: string;
}

/** GET /api/catalog/projects | /api/catalog/repos */
export interface ProjectCatalog {
  items: { key: string }[];
}
export interface RepoCatalog {
  items: { name: string }[];
  crossFiltered: boolean;
}

/** GET /api/dashboards/metrics — the batch scope endpoint. */
export interface MetricCell {
  sampleSize: number;
  value?: number | null;
  p50Hours: number | null;
  p85Hours: number | null;
  additions?: number;
  deletions?: number;
  netChanged?: number;
}
export interface MetricRow {
  key: string;
  metrics: Record<string, MetricCell>;
}
export interface BatchMetricsResponse {
  groupBy: "repo" | "project" | "developer" | "day";
  scope: { repos: string[]; projects: string[]; from?: string; to?: string };
  rows: MetricRow[];
  computedAt: string;
}

/** GET /api/admin/connections/sync-status */
export interface ConnectionSyncStatus {
  id: string;
  sourceSystem: string;
  name: string;
  status: string;
  syncIntervalMinutes: number;
  backfillSince: string | null;
  backfillCompletedAt: string | null;
  /** When this connection last REACHED its source — liveness, not coverage. */
  lastSyncAt: string | null;
  /** Source time this connection is complete through — coverage. Null while backfilling. */
  collectedThroughAt: string | null;
  /** Queued for the next sweep by an admin, ahead of the regular queue. */
  syncRequestedAt: string | null;
  nextSyncDueAt: string;
  eventsIngested: number;
  earliestEventAt: string | null;
  latestEventAt: string | null;
  rateLimitedUntil: string | null;
  /** Why the last pass didn't reach the source, if it didn't. */
  lastError: string | null;
  lastErrorAt: string | null;
  /** status `deleted` (ADR-0016): destroyed on GitHub — when, by whom, and the audit entry that proved it. */
  deletedAt: string | null;
  deletedBy: string | null;
  deletionAuditEventId: string | null;
}
export interface SyncRunHistoryEntry {
  id: string;
  connectionId: string;
  connectionName: string;
  startedAt: string;
  finishedAt: string | null;
  eventsFetched: number;
  eventsIngested: number;
  status: string;
  errorMessage: string | null;
}
export interface SourceSyncStatus {
  sourceSystem: string;
  /** Oldest completeness across this source's active connections; null while any is backfilling. */
  collectedThroughAt: string | null;
  /** Active connections of this source still backfilling. */
  incomplete: number;
  tick: {
    running: boolean;
    startedAt: string | null;
    finishedAt: string | null;
    totalConnections: number;
    connectionsProcessed: number;
    etaSeconds: number | null;
  };
  inProgress: ConnectionSyncStatus[];
  completedRuns: ConnectionSyncStatus[];
  history: SyncRunHistoryEntry[];
}
/** `GET /api/admin/configurations/collection-progress` — the convergence answer. */
export interface CollectionProgressResponse {
  reconcilers: {
    key: string;
    label: string;
    remaining: number;
    perTick: number;
    ticksRemaining: number;
  }[];
  caughtUp: boolean;
  /** Best-case minutes until the last queue drains; null when caught up. */
  estimatedMinutesRemaining: number | null;
  /** Always true — rate limits mean the projection is a floor, not a prediction. */
  estimateIsBestCase: boolean;
}

export interface SyncStatusResponse {
  summary: {
    totalConnections: number;
    backfillComplete: number;
    backfillInProgress: number;
    totalEventsIngested: number;
    /** Connections whose last pass failed — empty means every source is reachable. */
    failing: {
      sourceSystem: string;
      name: string;
      error: string;
      lastErrorAt: string | null;
    }[];
    /** Connections paused in a rate-limit cooldown — expected during deep backfills, not a failure. */
    rateLimited: number;
  };
  sources: SourceSyncStatus[];
}

/** `GET /api/admin/configurations/github/organizations` (ADR-0013). */
export interface GithubOrganization {
  key: string;
  organization: string;
  status: 'active' | 'disabled';
  isDefault: boolean;
  values: Record<string, unknown>;
  /** Effective ref names — never values. */
  secretRefs: Record<string, string>;
  inheritedRefs: string[];
  /** Window values (backfillDays, syncIntervalMinutes) taken from the default organisation. */
  inheritedValues: string[];
  audit: {
    organization: string | null;
    mode: string;
    enabled: boolean;
    lagMinutes: number | null;
    behind: boolean;
    lastRunAt: string | null;
    lastStatus: string | null;
    lastError: string | null;
    pendingRanges: number;
    failedRanges: number;
  };
  digest: 'included' | 'collecting' | 'disabled';
}
