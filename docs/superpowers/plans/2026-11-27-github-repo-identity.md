# GitHub Repository Identity by Repository ID — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Identify every GitHub repository by its immutable GitHub repository ID instead of its name, so a repo deleted and recreated under the same name (or renamed) never overwrites, merges or de-duplicates away another repo's PRs, reviews, commits or branch links.

**Architecture:** Expand → backfill → contract, shipped as two PRs. **PR A1 (expand)** adds a nullable `repoId` to the connection and every repo-keyed table, discovers the ID at org-sync and poll time, carries it on every canonical code event, and back-fills history with a report-first script; no key changes yet, so A1 is behaviour-neutral. **PR A2 (contract)** makes `repoId` the identity: unique constraints, idempotency keys, correlation refs and in-memory join keys move to the ID; the script re-keys stored raw events and refs, then replays the raw events of overwritten rows to restore them. `repoFullName` stays on every row as a display label.

**Tech Stack:** NestJS, Prisma 5 / PostgreSQL, Jest, GitHub REST + GraphQL + org audit-log API.

**Spec:** this conversation's decision record, summarised in *Background* below. Plan B (repository lifecycle: `repo.*` audit events, deleted/recreated/renamed handling, digest gate) is a **separate plan** that builds on this one.

## Background (why this exists)

- `athmahealth` deletes and recreates repos under the same name: `cssd` destroyed 2026-11-05T09:05:20Z (repo id `1359746320`) and recreated 19 s later (id `1446771523`); `prr-app` destroyed/recreated 2026-06-25 (`1274056659` → `1280047187`). `aprm-app` was destroyed for good 2026-11-26T06:40Z.
- `code_pull_request` is unique on `(tenantId, repoFullName, externalNumber)`, so the new `cssd` PR #1 (2026-11-06, Sanal-P) **overwrote** the old repo's PR #1, and the old repo's #2–#4 now read as the new repo's.
- PR idempotency keys are `github:{repoFullName}:pr:{number}:{eventType}`, so the new repo's PR #1 events whose type matched an old event were dropped as duplicates.
- Commits (`github:{repo}:commit:{sha}`, unique `(tenantId, repoFullName, sha)`), branch links and ref tips have the same name-keyed identity.
- The user chose **"repo ID everywhere"** (2026-11-27): keys and rows move to the ID and history is re-keyed, rather than a generation-suffix scheme.

## Global Constraints

- `repoId` is GitHub's numeric repository `id` / GraphQL `databaseId`, stored as a decimal **string** (e.g. `"1446771523"`). Never the GraphQL node id.
- A repo whose ID cannot be resolved from GitHub or the audit log gets `legacy:{repoFullName}` — never NULL after A2, never a guess. The script reports every such repo.
- Every query stays tenant-scoped (`tenantId` in every `where`); add an isolation assertion to each new spec that reads data.
- Raw-event **payloads** (`collectors_raw_event.envelope`) are never edited. Only the `idempotencyKey` column is re-keyed (A2), and that is recorded in the run report.
- Every write the script performs is report-first: default run prints the plan; `--apply` writes. Each apply run writes one `AuditLog` row (`action: 'collectors.github_repo_identity.backfill'`, counts in metadata).
- New event payload field is `repoId: string`; new envelope ref is `externalRefs.repo_id`.
- Key formats after A2 (exact): PR `github:{repoId}:pr:{number}:{eventType}`; commit `github:{repoId}:commit:{sha}`; branch link `github:{repoId}:branch:{branch}:commit:{sha}`. PR ref `{repoId}#{number}`; commit ref `{repoId}@{sha}`.
- Jest: `cd backend && npx jest <path>`; types: `cd backend && npx tsc --noEmit -p tsconfig.json`. Never `npm run build` against a running server (memory: nest build deletes dist).
- Migrations are applied by hand on 172.23.29.28 (`npx prisma migrate deploy`) — every migration must be listed in the PR body with its deploy order.
- Docs updated in the same PR as the behaviour (CLAUDE.md "Documentation First"); gap register `docs/api/README.md §12` gets an entry.

## File Structure

| File | Responsibility | Task |
|---|---|---|
| `backend/src/common/github-repo-ref.ts` (new) | The only place repo-scoped refs and GitHub idempotency keys are built/parsed | 1 |
| `backend/prisma/schema.prisma`, `backend/prisma/migrations/20261127100000_github_repo_id_expand/` (new) | Nullable `repoId` columns + indexes | 2 |
| `backend/src/collectors/sources/github/github.client.ts`, `github-graphql.client.ts`, `github-org-sync.service.ts`, `backend/src/modules/connections/connections.service.ts` | Discover repo IDs at org sync; store on connection | 3 |
| `backend/src/collectors/sources/github/github.collector.ts` | Resolve/verify repo ID each poll; record a new generation | 4 |
| `backend/src/common/events/contracts.ts`, `github-commit-envelope.ts`, `github.collector.ts`, `github-audit-sync.service.ts`, `backend/src/modules/code/code.service.ts` | Carry `repoId` on events; project it into rows | 5 |
| `backend/scripts/github-repo-identity.ts` (new), `backend/scripts/github-repo-identity/timeline.ts` (new) | Report-first backfill / re-key / repair tool | 6, 8, 9, 10 |
| `backend/prisma/migrations/20261128100000_github_repo_id_contract/` (new) | NOT NULL + unique keys on `repoId` | 7 |
| call sites listed in Task 9 | In-memory and persisted refs on `repoId` | 9 |
| `backend/src/collectors/ingestion/ingestion.service.ts` | `replay()` of a stored raw event with a payload patch | 10 |
| `docs/ADR/0015-github-repository-identity.md` (new), `docs/api/README.md`, `docs/architecture/DATA-MODEL.md`, `docs/deployment/` collector doc | Decision, contract, data model, deploy order | 11 |

---

# PR A1 — Expand (behaviour-neutral)

### Task 1: Repo-ref and key helpers

**Files:**
- Create: `backend/src/common/github-repo-ref.ts`
- Test: `backend/src/common/github-repo-ref.spec.ts`

**Interfaces:**
- Produces: `prRef(repoId, number)`, `commitRef(repoId, sha)`, `parsePrRef(ref)`, `prIdempotencyKey(repoId, number, eventType)`, `commitKey(repoId, sha)`, `commitBranchKey(repoId, branch, sha)`, `legacyRepoId(repoFullName)`, `isLegacyRepoId(id)`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/common/github-repo-ref.spec.ts
import {
  commitBranchKey,
  commitKey,
  commitRef,
  isLegacyRepoId,
  legacyRepoId,
  parsePrRef,
  prIdempotencyKey,
  prRef,
} from './github-repo-ref';

describe('github-repo-ref', () => {
  it('builds refs and keys from the repo id, never the name', () => {
    expect(prRef('1446771523', '1')).toBe('1446771523#1');
    expect(commitRef('1446771523', 'abc')).toBe('1446771523@abc');
    expect(prIdempotencyKey('1446771523', '1', 'code.pr.opened')).toBe(
      'github:1446771523:pr:1:code.pr.opened',
    );
    expect(commitKey('1446771523', 'abc')).toBe('github:1446771523:commit:abc');
    expect(commitBranchKey('1446771523', 'feat/x', 'abc')).toBe(
      'github:1446771523:branch:feat/x:commit:abc',
    );
  });

  it('keeps a deleted repo and its same-name recreation apart', () => {
    expect(prRef('1359746320', '1')).not.toBe(prRef('1446771523', '1'));
  });

  it('parses a PR ref, splitting on the last #', () => {
    expect(parsePrRef('1446771523#12')).toEqual({ repoId: '1446771523', externalNumber: '12' });
    expect(parsePrRef('legacy:acme/a#b#7')).toEqual({ repoId: 'legacy:acme/a#b', externalNumber: '7' });
    expect(parsePrRef('no-hash')).toBeNull();
    expect(parsePrRef('123#')).toBeNull();
  });

  it('marks unresolvable repos explicitly', () => {
    expect(legacyRepoId('athmahealth/aprm-app')).toBe('legacy:athmahealth/aprm-app');
    expect(isLegacyRepoId('legacy:athmahealth/aprm-app')).toBe(true);
    expect(isLegacyRepoId('1446771523')).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx jest src/common/github-repo-ref.spec.ts`
Expected: FAIL — `Cannot find module './github-repo-ref'`.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/common/github-repo-ref.ts
/**
 * Repo-scoped identity for GitHub data (ADR-0015). A repository is its GitHub
 * repository id, never its name: athmahealth deletes and recreates repos under
 * the same name, and a name-keyed ref merges the two repos' PRs and commits.
 * Every ref and idempotency key that names a repo is built here.
 */
const LEGACY = 'legacy:';

export const prRef = (repoId: string, externalNumber: string): string =>
  `${repoId}#${externalNumber}`;

export const commitRef = (repoId: string, sha: string): string =>
  `${repoId}@${sha}`;

export function parsePrRef(
  ref: string,
): { repoId: string; externalNumber: string } | null {
  const sep = ref.lastIndexOf('#');
  if (sep <= 0 || sep === ref.length - 1) return null;
  return { repoId: ref.slice(0, sep), externalNumber: ref.slice(sep + 1) };
}

export const prIdempotencyKey = (
  repoId: string,
  externalNumber: string,
  eventType: string,
): string => `github:${repoId}:pr:${externalNumber}:${eventType}`;

export const commitKey = (repoId: string, sha: string): string =>
  `github:${repoId}:commit:${sha}`;

export const commitBranchKey = (
  repoId: string,
  branch: string,
  sha: string,
): string => `github:${repoId}:branch:${branch}:commit:${sha}`;

/** For a repo whose id neither GitHub nor the audit log can supply. Reported, never guessed. */
export const legacyRepoId = (repoFullName: string): string =>
  `${LEGACY}${repoFullName}`;

export const isLegacyRepoId = (repoId: string): boolean =>
  repoId.startsWith(LEGACY);
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx jest src/common/github-repo-ref.spec.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/common/github-repo-ref.ts backend/src/common/github-repo-ref.spec.ts
git commit -m "feat(github): repo-id ref and idempotency-key helpers (ADR-0015)"
```

---

### Task 2: Expand schema — nullable `repoId`

**Files:**
- Modify: `backend/prisma/schema.prisma` (models `Connection` ~55, `GithubPushRange` ~288, `GithubRefTip` ~328, `PullRequest` ~597, `PrReview` ~676, `Commit` ~716, `CommitBranch` ~752)
- Create: `backend/prisma/migrations/20261127100000_github_repo_id_expand/migration.sql`

**Interfaces:**
- Produces: Prisma fields `repoId String?` on all seven models; indexes named below (A2 relies on them).

- [ ] **Step 1: Edit schema** — add to each model, directly under its `repoFullName` line (for `Connection`, under `name`):

```prisma
  /// GitHub repository id (decimal string) — the repo's identity (ADR-0015).
  /// `repoFullName` is a display label. Nullable until the A1 backfill runs;
  /// NOT NULL from migration 20261128100000.
  repoId       String?
```

and these indexes:

```prisma
// Connection
  @@index([tenantId, repoId])
// PullRequest
  @@index([tenantId, repoId, externalNumber])
// PrReview
  @@index([tenantId, repoId, externalNumber])
// Commit
  @@index([tenantId, repoId, sha])
// CommitBranch
  @@index([tenantId, repoId, branch, sha])
// GithubRefTip
  @@index([tenantId, repoId, ref])
// GithubPushRange
  @@index([tenantId, repoId])
```

- [ ] **Step 2: Generate the migration without applying it**

Run: `cd backend && npx prisma migrate dev --create-only --name github_repo_id_expand`
Then rename the created folder to `20261127100000_github_repo_id_expand`. Expected content: seven `ALTER TABLE ... ADD COLUMN "repoId" TEXT;` and seven `CREATE INDEX`. Nothing else — if Prisma emits any `DROP`, stop and reconcile the schema first.

- [ ] **Step 3: Apply locally and regenerate the client**

Run: `cd backend && npx prisma migrate deploy && npx prisma generate`
Expected: `1 migration applied`. (Stop the local backend first if `generate` fails with EPERM.)

- [ ] **Step 4: Type-check**

Run: `cd backend && npx tsc --noEmit -p tsconfig.json`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add backend/prisma/schema.prisma backend/prisma/migrations/20261127100000_github_repo_id_expand
git commit -m "feat(db): nullable repoId on GitHub connection and code tables (ADR-0015 expand)"
```

---

### Task 3: Discover repo IDs at org sync

**Files:**
- Modify: `backend/src/collectors/sources/github/github.client.ts:62-66` (`GithubRepo`)
- Modify: `backend/src/collectors/sources/github/github-graphql.client.ts:1314` (query) and `:356-363` (mapping), `:1401` (`RepoNode`)
- Modify: `backend/src/collectors/sources/github/github-org-sync.service.ts:77-107`
- Modify: `backend/src/modules/connections/connections.service.ts:192` (`create`) and `:836` (`updateConfig`)
- Test: `backend/src/collectors/sources/github/github-org-sync.service.spec.ts` (create if absent, following the fakes style of `github-audit-sync.fakes.ts`)

**Interfaces:**
- Consumes: Task 2 `Connection.repoId`.
- Produces: `GithubRepo.id: number`; `CreateConnectionInput.repoId?: string`; `updateConfig(id, { ..., repoId?: string })`.

- [ ] **Step 1: Write the failing test**

```ts
// github-org-sync.service.spec.ts (add this case)
it('stores the GitHub repository id on created and existing connections', async () => {
  const client = {
    listOrgReposPage: jest.fn().mockResolvedValue({
      items: [
        { id: 1446771523, full_name: 'athmahealth/cssd', archived: false, disabled: false },
        { id: 42, full_name: 'athmahealth/existing', archived: false, disabled: false },
      ],
      hasNextPage: false,
    }),
  };
  const connections = {
    findByTenantSourceAndName: jest.fn(async (_t: string, _s: string, name: string) =>
      name === 'athmahealth/existing' ? { id: 'c1', config: {}, webhookSecretRef: null } : null,
    ),
    create: jest.fn(),
    updateConfig: jest.fn(),
  };
  const svc = new GithubOrgSyncService(client as never, connections as never);
  await svc.syncOrgRepos('tenant_a', 'athmahealth', 'ref', 'tok', 90);

  expect(connections.create).toHaveBeenCalledWith(
    'tenant_a',
    expect.objectContaining({ name: 'athmahealth/cssd', repoId: '1446771523' }),
  );
  expect(connections.updateConfig).toHaveBeenCalledWith(
    'c1',
    expect.objectContaining({ repoId: '42' }),
  );
  // tenant isolation: every lookup carried the caller's tenant
  for (const call of connections.findByTenantSourceAndName.mock.calls) {
    expect(call[0]).toBe('tenant_a');
  }
});
```

(Adjust the constructor argument order to the real `GithubOrgSyncService` constructor — read lines 30-45 first.)

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx jest src/collectors/sources/github/github-org-sync.service.spec.ts`
Expected: FAIL — `repoId` missing from the `create`/`updateConfig` calls.

- [ ] **Step 3: Implement**

`github.client.ts`:
```ts
export interface GithubRepo {
  /** GitHub repository id — the repo's identity (ADR-0015). */
  id: number;
  full_name: string;
  archived: boolean;
  disabled: boolean;
}
```

`github-graphql.client.ts` query line 1314 → `nodes { databaseId nameWithOwner isArchived isDisabled }`; `RepoNode` gains `databaseId?: number | null;`; mapping:
```ts
        .map((n) => ({
          id: n.databaseId ?? 0,
          full_name: n.nameWithOwner,
          archived: Boolean(n.isArchived),
          disabled: Boolean(n.isDisabled),
        })),
```

`github-org-sync.service.ts` inside the repo loop:
```ts
        const repoId = repo.id ? String(repo.id) : undefined;
        ...
          await this.connections.updateConfig(existing.id, {
            config: (existing.config ?? {}) as Record<string, unknown>,
            secretRef,
            webhookSecretRef: existing.webhookSecretRef ?? undefined,
            status: 'active',
            ...(repoId ? { repoId } : {}),
          });
        ...
          await this.connections.create(tenantId, {
            sourceSystem: 'github',
            name: repo.full_name,
            config: { repoFullName: repo.full_name, backfillSince },
            secretRef,
            ...(repoId ? { repoId } : {}),
          });
```

Do **not** overwrite an existing connection's `repoId` with a *different* value here — that is a new generation and belongs to Task 4. In `updateConfig`, write `repoId` only when the stored value is NULL:

```ts
// connections.service.ts updateConfig — after the existing update
if (input.repoId) {
  await this.prisma.connection.updateMany({
    where: { id, repoId: null },
    data: { repoId: input.repoId },
  });
}
```

and in `create`, pass `repoId: input.repoId ?? null` into `data`.

- [ ] **Step 4: Run tests**

Run: `cd backend && npx jest src/collectors/sources/github src/modules/connections`
Expected: PASS. Fix any existing spec whose `GithubRepo` literal now lacks `id` by adding `id: 1`.

- [ ] **Step 5: Commit**

```bash
git add -A backend/src/collectors/sources/github backend/src/modules/connections
git commit -m "feat(github): org sync records each repo's GitHub id on its connection"
```

---

### Task 4: Resolve and verify the repo ID on every poll

**Files:**
- Modify: `backend/src/collectors/sources/github/github.client.ts` (add `getRepoIdentity` beside `getDefaultBranch` at ~821)
- Modify: `backend/src/collectors/sources/github/github.collector.ts:290-330` (`poll`)
- Modify: `backend/src/modules/connections/connections.service.ts` (add `recordRepoGeneration`)
- Test: `backend/src/collectors/sources/github/github.collector.spec.ts`

**Interfaces:**
- Consumes: Task 3 `Connection.repoId`.
- Produces: `GithubClient.getRepoIdentity(repoFullName, token): Promise<{ id: string; fullName: string; archived: boolean; rateLimit?: ... } | { failure: ... }>`; `ConnectionsService.recordRepoGeneration(connectionId: string, repoId: string, previousRepoId: string | null): Promise<void>`; inside `poll`, a local `repoId: string` passed to every envelope builder in Task 5.

- [ ] **Step 1: Write the failing tests**

```ts
// github.collector.spec.ts
describe('poll repo identity (ADR-0015)', () => {
  it('stores the repo id the first time it is seen', async () => {
    // connection.repoId = null; client.getRepoIdentity → { id: '1446771523', fullName: 'athmahealth/cssd', archived: false }
    // expect connections.recordRepoGeneration('conn1', '1446771523', null)
  });
  it('records a new generation and restarts the walk when the id changes', async () => {
    // connection.repoId = '1359746320'; getRepoIdentity → id '1446771523'
    // expect recordRepoGeneration('conn1', '1446771523', '1359746320')
    // expect the PR backfill (not incremental) path to run this pass
  });
  it('changes nothing when the id matches', async () => {
    // connection.repoId = '1446771523'; same id → recordRepoGeneration not called
  });
  it('keeps today\'s failure behaviour on 404 (lifecycle is Plan B)', async () => {
    // getRepoIdentity → { failure: 'not_found' } → poll returns failed: true, no envelopes
  });
});
```

Build the collector with the same fakes the existing `github.collector.spec.ts` uses (read its `beforeEach` first) and fill in each case with real assertions as commented.

- [ ] **Step 2: Run to verify failure**

Run: `cd backend && npx jest src/collectors/sources/github/github.collector.spec.ts -t "poll repo identity"`
Expected: FAIL — `getRepoIdentity` is not a function.

- [ ] **Step 3: Implement**

`github.client.ts`:
```ts
  /** `GET /repos/{repo}` — the repo's GitHub id (ADR-0015). One core request per poll. */
  async getRepoIdentity(repoFullName: string, token: string) {
    const res = await this.restGet(`${this.baseUrl}/repos/${repoFullName}`, token);
    if ('failure' in res) return res;
    const body = (await res.response.json()) as {
      id?: number;
      full_name?: string;
      archived?: boolean;
    };
    return {
      id: body.id != null ? String(body.id) : '',
      fullName: body.full_name ?? repoFullName,
      archived: body.archived === true,
      rateLimit: this.readRateLimit(res.response),
    };
  }
```

`connections.service.ts`:
```ts
  /**
   * The connection's repo id changed: GitHub now serves a different repository
   * under this name (deleted and recreated). The new repo shares nothing with
   * the old one, so its walk starts from scratch; the old repo's rows keep the
   * old id (ADR-0015).
   */
  async recordRepoGeneration(
    connectionId: string,
    repoId: string,
    previousRepoId: string | null,
  ): Promise<void> {
    if (previousRepoId === null) {
      await this.prisma.connection.updateMany({
        where: { id: connectionId, repoId: null },
        data: { repoId },
      });
      return;
    }
    await this.prisma.connection.update({
      where: { id: connectionId },
      data: { repoId },
    });
    await this.clearSyncProgress(connectionId);
  }
```
(`clearSyncProgress` already exists — see docs/api/README.md §3; check its exact name and signature before calling.)

`github.collector.ts` in `poll`, after the token is resolved and before `cursors` is built:
```ts
    const identity = await this.client.getRepoIdentity(repoFullName, token);
    if ('failure' in identity || !identity.id) {
      await this.connections.setSyncHealth(
        connection.id,
        'GitHub rejected a request. Common causes, in rough order: the query was too large or slow for GitHub to serve (large repos), a network interruption between here and GitHub, or token scope / repository access / a renamed repo. Check the collector log for this connection for the specific response.',
      );
      return { envelopes: [], failed: true };
    }
    const repoId = identity.id;
    if (connection.repoId !== repoId) {
      await this.connections.recordRepoGeneration(
        connection.id,
        repoId,
        connection.repoId ?? null,
      );
      if (connection.repoId) {
        this.logger.warn(
          `[tenant ${connection.tenantId}] ${repoFullName}: repository id changed ${connection.repoId} → ${repoId} (deleted and recreated); walking the new repository from scratch`,
        );
        return this.poll({ ...connection, repoId, syncCursors: {} }, options);
      }
    }
```
(Only `rateLimitedUntil`-style handling differs from the existing failure path: if `identity` carries a rate-limit failure, return `{ envelopes: [], skipped: 'rate-limited' }` exactly as the existing rate-limit branch does.)

Also write an `AuditLog` row for a generation change (`action: 'collectors.github_repo.regenerated'`, metadata `{ connectionId, repoFullName, previousRepoId, repoId }`) using the audit sink the collectors already use — find it with `grep -rn "AUDIT_SINK" backend/src/collectors`.

- [ ] **Step 4: Run tests**

Run: `cd backend && npx jest src/collectors/sources/github src/modules/connections`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A backend/src/collectors/sources/github backend/src/modules/connections
git commit -m "feat(github): verify the repository id each poll and restart the walk on a new generation"
```

---

### Task 5: Carry `repoId` on events and project it

**Files:**
- Modify: `backend/src/common/events/contracts.ts:34` (`CodePullRequestPayload`), `:82` (`CodeCommitPayload`), `:119` (`CodeCommitBranchObservedPayload`)
- Modify: `backend/src/collectors/sources/github/github-commit-envelope.ts` (both builders take `repoId`)
- Modify: `backend/src/collectors/sources/github/github.collector.ts:1091-1121` (`prEnvelope`) and every caller of `commitEnvelope`/`prEnvelope` (thread the poll's `repoId`)
- Modify: `backend/src/collectors/sources/github/github-audit-sync.service.ts` — the connection list it loads (`~1618`) gives `repoId`; pass it to `buildCommitEnvelope`/`buildCommitBranchEnvelope`; write `repoId` on `githubRefTip` upserts (`~2165`) and on created `githubPushRange` rows
- Modify: any other caller of the two builders (`grep -rn "buildCommitEnvelope\|buildCommitBranchEnvelope" backend/src`)
- Modify: `backend/src/modules/code/code.service.ts:101-160` (`handleBranchObserved`, `handleCommit`), `:163-243` (`handlePullRequest`), `:256-275` (`recordReviews`)
- Test: `backend/src/modules/code/code.service.spec.ts`, `github-commit-envelope.spec.ts`

**Interfaces:**
- Consumes: Task 4's `repoId` in `poll`.
- Produces: `repoId?: string` on the three payloads (optional in the type because raw events stored before A1 lack it); `externalRefs.repo_id` on every GitHub code envelope; `repoId` written on create **and** filled on update when the row's value is NULL.

- [ ] **Step 1: Write the failing tests**

```ts
// code.service.spec.ts
it('writes repoId on a new PR, its reviews, commits and branch links', async () => {
  await service.handle({ type: 'code.pr.opened', tenantId: 'tenant_a', connectionId: 'c1', sourceEventIds: ['r1'], occurredAt: new Date(),
    payload: { repoId: '1446771523', repoFullName: 'athmahealth/cssd', externalNumber: '1', title: 't', branch: 'b', state: 'open',
      reviews: [{ externalId: 'rv1', isBot: false, state: 'approved', hasBody: false, submittedAt: '2026-11-06T00:00:00Z' }] } });
  const pr = await prisma.pullRequest.findFirst({ where: { tenantId: 'tenant_a', externalNumber: '1' } });
  expect(pr?.repoId).toBe('1446771523');
  const rv = await prisma.prReview.findFirst({ where: { tenantId: 'tenant_a', externalId: 'rv1' } });
  expect(rv?.repoId).toBe('1446771523');
  // isolation: nothing written under another tenant
  expect(await prisma.pullRequest.count({ where: { tenantId: 'tenant_b' } })).toBe(0);
});
it('fills a NULL repoId on update but never replaces a set one', async () => { /* seed row repoId null → event → set; seed '1' → event with '2' → still '1' (A1 keys are still name-based; A2 makes this unreachable) */ });
```
```ts
// github-commit-envelope.spec.ts
it('puts repo_id on the envelope without changing the A1 key', () => {
  const e = buildCommitEnvelope({ connectionId: 'c', mode: 'poll', repoFullName: 'o/r', repoId: '9', payload: { repoFullName: 'o/r', repoId: '9', sha: 's', message: 'm', authoredAt: '2026-01-01T00:00:00Z' } });
  expect(e.externalRefs.repo_id).toBe('9');
  expect(e.idempotencyKey).toBe('github:o/r:commit:s'); // unchanged until A2
});
```
Use the existing spec's Prisma fake/test DB setup — read the top of `code.service.spec.ts` and mirror it; write the second case's assertions concretely.

- [ ] **Step 2: Run to verify failure**

Run: `cd backend && npx jest src/modules/code src/collectors/sources/github/github-commit-envelope.spec.ts`
Expected: FAIL — `repoId` undefined on rows / envelope.

- [ ] **Step 3: Implement**

Contracts — add to each of the three payloads:
```ts
  /**
   * GitHub repository id (ADR-0015) — the repo's identity; `repoFullName` is
   * its label. Optional only because raw events stored before 2026-11-27 lack
   * it; every collector sets it, and replays inject it (Task 10).
   */
  repoId?: string;
```

Envelope builders: add `repoId: string` to both `args` types, put `repoId: args.repoId` in the payload built by `buildCommitBranchEnvelope`, and `repo_id: args.repoId` in both `externalRefs`. `buildCommitEnvelope` callers already pass a payload — set `payload.repoId` at the call site. `prEnvelope` gains a `repoId: string` parameter, sets `externalRefs.repo_id` and `payload.repoId`.

`code.service.ts` — in `handleCommit` and `handlePullRequest`, add `repoId: c.repoId ?? null` / `repoId: p.repoId ?? null` to the `create` object, and after each upsert:
```ts
    if (p.repoId) {
      await this.prisma.pullRequest.updateMany({
        where: { tenantId: event.tenantId, repoFullName: p.repoFullName, externalNumber: p.externalNumber, repoId: null },
        data: { repoId: p.repoId },
      });
    }
```
(same shape for `commit` keyed by `sha`, and `commitBranch` keyed by `branch, sha`); `recordReviews` adds `repoId: p.repoId ?? null` to each row.

- [ ] **Step 4: Run tests and types**

Run: `cd backend && npx jest src/modules/code src/collectors && npx tsc --noEmit -p tsconfig.json`
Expected: PASS, no type errors.

- [ ] **Step 5: Commit**

```bash
git add -A backend/src
git commit -m "feat(github): carry the repository id on code events and project it into rows"
```

---

### Task 6: Report-first backfill of historical `repoId`

**Files:**
- Create: `backend/scripts/github-repo-identity/timeline.ts` (pure: builds and queries generation timelines)
- Create: `backend/scripts/github-repo-identity/timeline.spec.ts`
- Create: `backend/scripts/github-repo-identity.ts` (CLI: `--tenant`, `--apply`; later tasks add `--rekey`, `--repair`)
- Modify: `backend/package.json` — `"github:repo-identity": "ts-node scripts/github-repo-identity.ts"`

**Interfaces:**
- Produces:
  ```ts
  export interface RepoGeneration { repoId: string; from: Date | null; until: Date | null } // [from, until)
  export interface RepoTimeline { repoFullName: string; generations: RepoGeneration[] }
  export function buildTimeline(repoFullName: string, currentId: string | null,
    lifecycle: { action: 'repo.create' | 'repo.destroy'; repoId: string; at: Date }[]): RepoTimeline;
  export function generationAt(t: RepoTimeline, at: Date): string; // repoId, or legacyRepoId(name)
  ```

- [ ] **Step 1: Write the failing test (the real cssd history)**

```ts
// timeline.spec.ts
import { buildTimeline, generationAt } from './timeline';

const cssd = buildTimeline('athmahealth/cssd', '1446771523', [
  { action: 'repo.create', repoId: '1359746320', at: new Date('2026-09-07T04:26:05Z') },
  { action: 'repo.destroy', repoId: '1359746320', at: new Date('2026-11-05T09:05:20Z') },
  { action: 'repo.create', repoId: '1446771523', at: new Date('2026-11-05T09:05:39Z') },
]);

it('assigns collection times to the generation that existed then', () => {
  expect(generationAt(cssd, new Date('2026-10-01T00:00:00Z'))).toBe('1359746320');
  expect(generationAt(cssd, new Date('2026-11-06T00:00:00Z'))).toBe('1446771523');
});
it('a repo with no lifecycle events is one generation: its current id', () => {
  const t = buildTimeline('o/r', '7', []);
  expect(generationAt(t, new Date('2020-01-01T00:00:00Z'))).toBe('7');
});
it('a deleted repo with a known destroy keeps the destroyed id', () => {
  const t = buildTimeline('athmahealth/aprm-app', null, [
    { action: 'repo.destroy', repoId: '555', at: new Date('2026-11-26T06:40:12Z') },
  ]);
  expect(generationAt(t, new Date('2026-10-28T00:00:00Z'))).toBe('555');
});
it('an unresolvable repo is legacy, never a guess', () => {
  const t = buildTimeline('athmahealth/gone', null, []);
  expect(generationAt(t, new Date())).toBe('legacy:athmahealth/gone');
});
it('before the earliest known create, the earliest generation applies', () => {
  expect(generationAt(cssd, new Date('2026-01-01T00:00:00Z'))).toBe('1359746320');
});
```

- [ ] **Step 2: Run to verify failure**

Run: `cd backend && npx jest scripts/github-repo-identity/timeline.spec.ts`
Expected: FAIL — module not found. (If jest's `rootDir` excludes `scripts/`, add `"<rootDir>/../scripts"` to `roots` in the jest config, or move the pure module to `src/collectors/sources/github/repo-timeline.ts` and import it from the script — prefer the latter if `roots` would widen other test runs.)

- [ ] **Step 3: Implement `timeline.ts`**

```ts
import { legacyRepoId } from '../../src/common/github-repo-ref';

export interface RepoGeneration { repoId: string; from: Date | null; until: Date | null }
export interface RepoTimeline { repoFullName: string; generations: RepoGeneration[] }

export function buildTimeline(
  repoFullName: string,
  currentId: string | null,
  lifecycle: { action: 'repo.create' | 'repo.destroy'; repoId: string; at: Date }[],
): RepoTimeline {
  const byId = new Map<string, RepoGeneration>();
  for (const e of [...lifecycle].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const g = byId.get(e.repoId) ?? { repoId: e.repoId, from: null, until: null };
    if (e.action === 'repo.create') g.from = e.at;
    else g.until = e.at;
    byId.set(e.repoId, g);
  }
  if (currentId && !byId.has(currentId)) {
    byId.set(currentId, { repoId: currentId, from: null, until: null });
  }
  const generations = [...byId.values()].sort(
    (a, b) => (a.from?.getTime() ?? -Infinity) - (b.from?.getTime() ?? -Infinity),
  );
  return { repoFullName, generations };
}

export function generationAt(t: RepoTimeline, at: Date): string {
  if (t.generations.length === 0) return legacyRepoId(t.repoFullName);
  const ms = at.getTime();
  const hit = t.generations.find(
    (g) => (g.from === null || g.from.getTime() <= ms) && (g.until === null || ms < g.until.getTime()),
  );
  if (hit) return hit.repoId;
  // Before every known create → the earliest generation; after every destroy → the latest.
  const first = t.generations[0];
  if (first.from && ms < first.from.getTime()) return first.repoId;
  return t.generations[t.generations.length - 1].repoId;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx jest scripts/github-repo-identity/timeline.spec.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Implement the CLI (backfill mode)**

`scripts/github-repo-identity.ts` — structure (follow `scripts/seed-tracked-developers.ts` for dotenv/Prisma/arg handling):

1. Load the tenant's active **and inactive** GitHub connections, plus every distinct `repoFullName` in `code_pull_request`, `code_commit`, `code_commit_branch`, `collectors_github_ref_tip`, `collectors_github_push_range` (`SELECT DISTINCT "repoFullName" ... WHERE "tenantId" = $1`).
2. For each name: `GET /repos/{name}` with the collector token (resolve via the same secret ref the org config uses; read `scripts/apply-identity-overrides.ts` for how scripts resolve secrets) → `currentId` or null on 404.
3. Audit log, once per org (token `GITHUB_AUDIT_TOKEN` / the org's `auditLogTokenRef`): `GET /orgs/{org}/audit-log?phrase=action:repo.create action:repo.destroy&per_page=100`, following `Link rel="next"` verbatim; keep `{ action, repo, repo_id, '@timestamp' }`.
4. `buildTimeline` per name. A name is **single-generation** when its timeline has exactly one generation.
5. Single-generation names: one statement per table:
   `UPDATE code_pull_request SET "repoId" = $id WHERE "tenantId" = $t AND "repoFullName" = $name AND "repoId" IS NULL` (same for the other five tables and for `connections_connection` by `name`).
6. Multi-generation names: per row, find its raw events (`collectors_raw_event` where `tenantId = $t` and `envelope->'externalRefs'->>'repo' = $name` and `envelope->'externalRefs'->>'pr_number' = $n` — or `->>'sha' = $sha` for commits/branch links), take `max("collectedAt")`, assign `generationAt(timeline, thatTime)`. If the row's raw events span **more than one** generation, it was overwritten: still assign the latest generation (the row holds the latest upsert) and add it to the **collision list** written to `--out` (default `./github-repo-identity-report.json`) for Task 10.
7. Report (always printed): per name — generations, rows per table to fill, collisions, `legacy:` assignments. With `--apply`, run the updates in one transaction per name and write the `AuditLog` row.

- [ ] **Step 6: Dry-run locally and inspect**

Run: `cd backend && npm run github:repo-identity -- --tenant tenant_seed`
Expected: `athmahealth/cssd` shows 2 generations and at least one PR collision (#1); `athmahealth/prr-app` 2 generations; `athmahealth/aprm-app` resolved from its `repo.destroy` entry; every other repo single-generation. No writes.

- [ ] **Step 7: Commit**

```bash
git add backend/scripts backend/package.json
git commit -m "feat(github): report-first repo-id backfill with generation timelines"
```

---

### Task 6b: A1 docs and PR

- [ ] Add ADR-0015 (Task 11 content, status *Accepted — expand shipped*), the `repoId` columns to `docs/architecture/DATA-MODEL.md`, and `externalRefs.repo_id` / `payload.repoId` to the envelope section of `docs/api/README.md` (keys unchanged in A1 — say so).
- [ ] Run the full suite: `cd backend && npx jest` → all pass; `npx tsc --noEmit -p tsconfig.json` → clean.
- [ ] Commit, push, open PR A1. PR body lists: migration `20261127100000_github_repo_id_expand`; deploy order *migrate → restart → `npm run github:repo-identity -- --tenant <t>` (review) → `--apply`*.

---

# PR A2 — Contract (repo ID is the identity)

**Precondition:** A1 deployed on the target host and the backfill applied; `SELECT count(*) FROM code_pull_request WHERE "repoId" IS NULL` (and the other five tables) returns 0.

### Task 7: NOT NULL and unique constraints on `repoId`

**Files:**
- Modify: `backend/prisma/schema.prisma` (seven models)
- Create: `backend/prisma/migrations/20261128100000_github_repo_id_contract/migration.sql`
- Modify: `backend/src/modules/code/code.service.ts` (all three upserts), `backend/src/collectors/sources/github/github-audit-sync.service.ts:2165,2616` (`tenantId_repoFullName_ref` → `tenantId_repoId_ref`), `backend/src/collectors/sources/github/github-audit-sync.fakes.ts:144`, `backend/src/correlation/correlation.service.ts:262-268`
- Test: `code.service.spec.ts`

**Interfaces:**
- Produces: compound uniques `tenantId_repoId_externalNumber`, `tenantId_repoId_sha`, `tenantId_repoId_branch_sha`, `tenantId_repoId_ref`; `repoId String` (required) on the six code/collector tables. `Connection.repoId` stays nullable (a connection is created before its first poll).

- [ ] **Step 1: Failing test — the cssd case can no longer overwrite**

```ts
it('a recreated repo\'s PR #1 is a different row from the deleted repo\'s PR #1', async () => {
  const base = { repoFullName: 'athmahealth/cssd', externalNumber: '1', title: 'x', branch: 'b', state: 'open' as const };
  await service.handle(prEvent('tenant_a', { ...base, repoId: '1359746320', title: 'old' }));
  await service.handle(prEvent('tenant_a', { ...base, repoId: '1446771523', title: 'new' }));
  const rows = await prisma.pullRequest.findMany({ where: { tenantId: 'tenant_a', repoFullName: 'athmahealth/cssd', externalNumber: '1' }, orderBy: { repoId: 'asc' } });
  expect(rows.map((r) => [r.repoId, r.title])).toEqual([['1359746320', 'old'], ['1446771523', 'new']]);
});
it('rejects a code event without repoId', async () => {
  await expect(service.handle(prEvent('tenant_a', { repoFullName: 'o/r', externalNumber: '1', title: 'x', branch: 'b', state: 'open' })))
    .rejects.toThrow(/repoId/);
});
```
(`prEvent` = small local helper building the `DomainEvent`.)

- [ ] **Step 2: Run to verify failure** — `cd backend && npx jest src/modules/code` → FAIL (second upsert overwrites).

- [ ] **Step 3: Schema + migration**

In `schema.prisma`, on the six code/collector models: `repoId String` (drop `?`), replace each `@@unique([tenantId, repoFullName, …])` with the `repoId` equivalent, keep a plain `@@index([tenantId, repoFullName])` for name filters. Migration SQL (hand-written, guarded):

```sql
DO $$
DECLARE n bigint;
BEGIN
  SELECT (SELECT count(*) FROM code_pull_request WHERE "repoId" IS NULL)
       + (SELECT count(*) FROM code_pr_review WHERE "repoId" IS NULL)
       + (SELECT count(*) FROM code_commit WHERE "repoId" IS NULL)
       + (SELECT count(*) FROM code_commit_branch WHERE "repoId" IS NULL)
       + (SELECT count(*) FROM collectors_github_ref_tip WHERE "repoId" IS NULL)
       + (SELECT count(*) FROM collectors_github_push_range WHERE "repoId" IS NULL)
    INTO n;
  IF n > 0 THEN
    RAISE EXCEPTION 'repoId backfill incomplete: % rows NULL — run npm run github:repo-identity -- --apply first', n;
  END IF;
END $$;

ALTER TABLE code_pull_request ALTER COLUMN "repoId" SET NOT NULL;
-- … same for the other five tables …
DROP INDEX "code_pull_request_tenantId_repoFullName_externalNumber_key";
CREATE UNIQUE INDEX "code_pull_request_tenantId_repoId_externalNumber_key" ON code_pull_request("tenantId","repoId","externalNumber");
DROP INDEX "code_commit_tenantId_repoFullName_sha_key";
CREATE UNIQUE INDEX "code_commit_tenantId_repoId_sha_key" ON code_commit("tenantId","repoId","sha");
DROP INDEX "code_commit_branch_tenantId_repoFullName_branch_sha_key";
CREATE UNIQUE INDEX "code_commit_branch_tenantId_repoId_branch_sha_key" ON code_commit_branch("tenantId","repoId","branch","sha");
DROP INDEX "collectors_github_ref_tip_tenantId_repoFullName_ref_key";
CREATE UNIQUE INDEX "collectors_github_ref_tip_tenantId_repoId_ref_key" ON collectors_github_ref_tip("tenantId","repoId","ref");
```
Then run `npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url "$SHADOW_URL" --script` and confirm it prints nothing (schema and migration agree). Drop the A1 non-unique indexes that the new uniques duplicate.

- [ ] **Step 4: Code** — in `code.service.ts`, each upsert's `where` becomes e.g.
```ts
      where: { tenantId_repoId_externalNumber: { tenantId: event.tenantId, repoId, externalNumber: p.externalNumber } },
```
with, at the top of each handler:
```ts
    const repoId = p.repoId;
    if (!repoId) throw new Error(`code event without repoId (${p.repoFullName}) — every GitHub code event must carry it (ADR-0015)`);
```
`update` also sets `repoFullName: p.repoFullName` so a rename relabels the row. Remove the A1 "fill NULL" `updateMany` blocks. Audit-sync ref-tip upserts and the fake switch to `tenantId_repoId_ref`. `correlation.service.ts:262` switches to `tenantId_repoId_externalNumber` using `parsePrRef(orphan.nodeRef)` (Task 9 rewrites the stored refs).

- [ ] **Step 5: Run** — `cd backend && npx prisma migrate deploy && npx prisma generate && npx jest && npx tsc --noEmit -p tsconfig.json` → PASS.

- [ ] **Step 6: Commit** — `git commit -am "feat(github)!: repo id is the identity of PRs, reviews, commits, branch links and ref tips"` (add the migration folder).

---

### Task 8: Idempotency keys on `repoId` + re-key stored raw events

**Files:**
- Modify: `backend/src/collectors/sources/github/github-commit-envelope.ts` (use `commitKey`/`commitBranchKey`; delete the name-based `commitIdempotencyKey` and `commitBranchIdempotencyKey`, fixing their importers)
- Modify: `backend/src/collectors/sources/github/github.collector.ts:1105` → `prIdempotencyKey(repoId, number, eventType)`
- Modify: `backend/scripts/github-repo-identity.ts` (add `--rekey`)
- Test: `github-commit-envelope.spec.ts`, `github.collector.spec.ts`, timeline/rekey unit spec

**Interfaces:**
- Consumes: Task 1 key builders; Task 6 timelines.
- Produces: `rekeyFor(oldKey: string, collectedAt: Date, timelines: Map<string, RepoTimeline>): string | null` exported from `timeline.ts`.

- [ ] **Step 1: Failing tests**

```ts
// timeline.spec.ts
import { rekeyFor } from './timeline';
const tl = new Map([['athmahealth/cssd', cssd]]);
it('re-keys a name-based key to the generation that was live at collection', () => {
  expect(rekeyFor('github:athmahealth/cssd:pr:1:code.pr.opened', new Date('2026-09-20T00:00:00Z'), tl))
    .toBe('github:1359746320:pr:1:code.pr.opened');
  expect(rekeyFor('github:athmahealth/cssd:commit:abc', new Date('2026-11-06T00:00:00Z'), tl))
    .toBe('github:1446771523:commit:abc');
  expect(rekeyFor('github:athmahealth/cssd:branch:feat/a:b:commit:abc', new Date('2026-11-06T00:00:00Z'), tl))
    .toBe('github:1446771523:branch:feat/a:b:commit:abc');
});
it('leaves audit, copilot and already re-keyed keys alone', () => {
  expect(rekeyFor('github:audit:doc1', new Date(), tl)).toBeNull();
  expect(rekeyFor('github:copilot:athmahealth:2026-11-01:report:h', new Date(), tl)).toBeNull();
  expect(rekeyFor('github:1446771523:commit:abc', new Date(), tl)).toBeNull();
});
```
Plus: envelope spec expects `github:9:commit:s`; collector spec expects PR keys `github:{repoId}:pr:…`.

- [ ] **Step 2: Run to verify failure** — `cd backend && npx jest scripts/github-repo-identity src/collectors/sources/github` → FAIL.

- [ ] **Step 3: Implement `rekeyFor`**

```ts
const NAME_KEY = /^github:([^/:]+\/[^:]+):(pr|commit|branch):(.*)$/;

export function rekeyFor(
  oldKey: string,
  collectedAt: Date,
  timelines: Map<string, RepoTimeline>,
): string | null {
  const m = NAME_KEY.exec(oldKey);
  if (!m) return null; // audit:, copilot:, or already id-based (no '/')
  const [, repoFullName, kind, rest] = m;
  const t = timelines.get(repoFullName) ?? buildTimeline(repoFullName, null, []);
  return `github:${generationAt(t, collectedAt)}:${kind}:${rest}`;
}
```
(GitHub repo names cannot contain `:`, and a repo id contains no `/`, so the regex cannot match an already re-keyed key.)

Script `--rekey`: stream `collectors_raw_event` rows for the tenant with `"idempotencyKey" LIKE 'github:%/%'` in batches of 1,000 ordered by `id`; compute `rekeyFor`; `UPDATE ... SET "idempotencyKey" = $new WHERE id = $id`. A unique violation means the new code already ingested the same logical event under the new key after deploy: keep the **older** row (it is the lineage source) by deleting the newer duplicate only if its `envelope` is byte-identical apart from `eventId`/`collectedAt`; otherwise stop and report both ids. Report counts per repo.

- [ ] **Step 4: Run** — tests PASS; dry-run the script locally with `--rekey` and check the counts look like the raw-event total for GitHub code events.

- [ ] **Step 5: Commit** — `git commit -am "feat(github)!: idempotency keys on repo id; script re-keys stored raw events"`

---

### Task 9: Refs on `repoId` — persisted and in-memory

**Files (each line below is one edit; rule in brackets):**

Persisted refs (correlation, BC-5):
- `backend/src/correlation/correlation.service.ts:189` `prRef = \`${p.repoFullName}#${p.externalNumber}\`` → `prRef(p.repoId!, p.externalNumber)` [persisted]
- `correlation.service.ts:70`, `:177` — `link.fromId.split('#')[0]` compares to a **repo name** → map names to ids first: `const ids = await this.code.repoIdsByName(tenantId, repoNames)` and compare `parsePrRef(link.fromId)?.repoId` against that set [name filter → id set]
- `correlation.service.ts:254-268` → `parsePrRef(orphan.nodeRef)` + `tenantId_repoId_externalNumber` [persisted]

New read in the code context (cross-context via the service interface, not the table):
- `backend/src/modules/code/code.service.ts` add:
  ```ts
  /** Every repo id (all generations) ever labelled with these names, per name. */
  async repoIdsByName(tenantId: string, names: string[]): Promise<Map<string, string[]>> {
    const rows = await this.prisma.pullRequest.findMany({
      where: { tenantId, repoFullName: { in: names } },
      distinct: ['repoFullName', 'repoId'],
      select: { repoFullName: true, repoId: true },
    });
    const out = new Map<string, string[]>();
    for (const r of rows) out.set(r.repoFullName, [...(out.get(r.repoFullName) ?? []), r.repoId]);
    return out;
  }
  ```

In-memory keys **between DB rows** → `prRef(row.repoId, row.externalNumber)` / `commitRef(row.repoId, row.sha)`:
- `backend/src/metrics/insights.service.ts:1095` (also: `linkedRefs` now holds id-refs — drop the `.toLowerCase()`, ids are case-free), `:1155`, `:1159`, `:1168`, `:1267`, `:1277`, `:1283`
- `backend/src/metrics/developer-activity.service.ts:1077`
- `backend/src/metrics/developer-branches.ts:39`, `:51`
- `backend/src/metrics/developer-tickets.ts:85`
- `backend/src/modules/code/code.service.ts:364-420` (`listReviewsForPullRequests`, the `prs` arg becomes `{ repoId; externalNumber }[]`), `:502-525` (`findPullRequestsByNumbers`, same), `:1028-1036` (`parseRef` → delete; callers use `parsePrRef`)
- Every `select` feeding those maps must include `repoId` — add it where missing.

In-memory keys **pairing DB rows with a live GitHub response** (GitHub only speaks names, and only about the *current* repo):
- `backend/src/collectors/sources/github/github-activity-verify.service.ts:439`, `:458`, `:597`, `:1225` and `backend/src/metrics/activity-verification.reconcile.ts:795`, `:1154-1155` — keep `${repoFullName}#${number}` keys, but restrict the DB side to the current generation: filter DB PR/commit rows to `repoId = connection.repoId` (load `repoId` alongside the repo name; a repo whose connection has no `repoId` is skipped and reported, never compared) [live compare → current generation only].

- [ ] **Step 1: Failing tests** — add to `insights.service.spec.ts` (or the closest existing spec for each file) one case per file where two rows share `repoFullName`+`externalNumber` but differ in `repoId`, asserting they are counted as two PRs / their reviews are not cross-attached. For the activity-verify reconcile, assert an old-generation DB PR is **not** reported as "missing from GitHub". For correlation, assert `prRef` written is `1446771523#1` and the repo filter by name `athmahealth/cssd` returns links of both generations.

- [ ] **Step 2: Run to verify failure** — `cd backend && npx jest src/metrics src/correlation src/collectors/sources/github/github-activity-verify` → FAIL.

- [ ] **Step 3: Implement the edits listed above.** Then confirm nothing hand-builds a name ref any more:
  Run: `cd backend && grep -rnE '\$\{[a-zA-Z.]*repoFullName\}[#@]\$\{' src --include=*.ts | grep -v spec`
  Expected: only the activity-verify / reconcile lines kept on purpose (each with a comment `// live GitHub compare: current generation only (ADR-0015)`).

- [ ] **Step 4: Script `--rekey-refs`** — rewrite `correlation_link."fromId"` where `"fromType" = 'pull_request'` and `correlation_orphan."nodeRef"` where `"nodeType" = 'pull_request'`, from `name#n` to `repoId#n`: generation = `generationAt(timeline, rawEvent.collectedAt)` via `"sourceEventId"` (links) or `"detectedAt"` (orphans, and links without a source event). Same report-first / `--apply` / `AuditLog` contract. Unit-test the pure mapping in `timeline.spec.ts`:
  ```ts
  it('re-keys a name PR ref to an id PR ref', () => {
    expect(rerefFor('athmahealth/cssd#3', new Date('2026-11-04T00:00:00Z'), tl)).toBe('1359746320#3');
    expect(rerefFor('1446771523#1', new Date(), tl)).toBeNull();
  });
  ```
  with
  ```ts
  export function rerefFor(ref: string, at: Date, timelines: Map<string, RepoTimeline>): string | null {
    const p = parsePrRef(ref);
    if (!p || !p.repoId.includes('/')) return null;
    const t = timelines.get(p.repoId) ?? buildTimeline(p.repoId, null, []);
    return prRef(generationAt(t, at), p.externalNumber);
  }
  ```

- [ ] **Step 5: Run** — `cd backend && npx jest && npx tsc --noEmit -p tsconfig.json` → PASS. Also `cd frontend && npm run build` (the API keeps `repoFullName` on every response; confirm no type break).

- [ ] **Step 6: Commit** — `git commit -am "feat(correlation,metrics)!: PR and commit refs on repo id; correlation refs re-keyed"`

---

### Task 10: Repair overwritten rows by replaying their raw events

**Files:**
- Modify: `backend/src/collectors/ingestion/ingestion.service.ts` (add `replay`)
- Modify: `backend/scripts/github-repo-identity.ts` (add `--repair <report.json>`)
- Test: `backend/src/collectors/ingestion/ingestion.service.spec.ts`

**Interfaces:**
- Consumes: Task 6 collision list; Task 7 identity.
- Produces: `IngestionService.replay(tenantId: string, rawEventId: string, payloadPatch: Record<string, unknown>): Promise<void>` — republishes the stored envelope as a domain event with `sourceEventIds: [rawEventId]` and `payload: { ...envelope.data, ...payloadPatch }`; creates **no** raw row and never edits the stored envelope.

- [ ] **Step 1: Failing test**

```ts
it('replays a stored raw event with a payload patch, without writing a raw row', async () => {
  prisma.rawEvent.findFirst.mockResolvedValue({ id: 'r1', tenantId: 'tenant_a', connectionId: 'c1', occurredAt: new Date('2026-09-20T00:00:00Z'),
    envelope: { eventType: 'code.pr.opened', data: { repoFullName: 'athmahealth/cssd', externalNumber: '1' } } });
  await service.replay('tenant_a', 'r1', { repoId: '1359746320' });
  expect(prisma.rawEvent.findFirst).toHaveBeenCalledWith({ where: { id: 'r1', tenantId: 'tenant_a' } });
  expect(eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
    type: 'code.pr.opened', tenantId: 'tenant_a', sourceEventIds: ['r1'],
    payload: { repoFullName: 'athmahealth/cssd', externalNumber: '1', repoId: '1359746320' },
  }));
  expect(prisma.rawEvent.create).not.toHaveBeenCalled();
});
it('refuses a raw event from another tenant', async () => {
  prisma.rawEvent.findFirst.mockResolvedValue(null);
  await expect(service.replay('tenant_b', 'r1', {})).rejects.toThrow(/not found/);
});
```

- [ ] **Step 2: Run** — `cd backend && npx jest src/collectors/ingestion` → FAIL.

- [ ] **Step 3: Implement**

```ts
  /**
   * Re-publishes a stored raw event — the replay source of truth — with a
   * payload patch (ADR-0015 repair: inject the repo id raw events stored
   * before 2026-11-27 lack). Writes no raw row; the envelope is never edited.
   */
  async replay(tenantId: string, rawEventId: string, payloadPatch: Record<string, unknown>): Promise<void> {
    const raw = await this.prisma.rawEvent.findFirst({ where: { id: rawEventId, tenantId } });
    if (!raw) throw new Error(`raw event ${rawEventId} not found for tenant ${tenantId}`);
    const envelope = raw.envelope as unknown as CanonicalEnvelope;
    await this.eventBus.publish({
      type: envelope.eventType,
      tenantId,
      connectionId: raw.connectionId,
      sourceEventIds: [raw.id],
      occurredAt: raw.occurredAt,
      payload: { ...(envelope.data ?? {}), ...payloadPatch },
    });
  }
```

Script `--repair report.json`: boots a Nest application context (`NestFactory.createApplicationContext(AppModule)`, scheduler disabled via the existing env flag — find it with `grep -rn "roleRunsScheduler\|APP_ROLE" backend/src/config`), and for every collision row replays, **in `occurredAt` order**, each raw event of every non-latest generation with `{ repoId: <that generation> }`. Report rows restored per repo. Then runs `CorrelationService.reconcileOrphans` for the tenant.

- [ ] **Step 4: Verify on local data** — after `--apply`, `--rekey --apply`, `--rekey-refs --apply`, `--repair report.json`:
  `SELECT "repoId", "externalNumber", title FROM code_pull_request WHERE "tenantId"='tenant_seed' AND "repoFullName"='athmahealth/cssd' ORDER BY 1,2;`
  Expected: `1359746320` #1 (restored, old title) … #4, and `1446771523` #1 "Config/shared postgres".

- [ ] **Step 5: Commit** — `git commit -am "feat(github): replay raw events to restore rows a recreated repo overwrote"`

---

### Task 11: Docs, ADR, deploy runbook, PR A2

**Files:**
- Create: `docs/ADR/0015-github-repository-identity.md`
- Modify: `docs/api/README.md` — §5 idempotency key examples (`github:acme/payments:pr:4521:merged` → `github:{repoId}:pr:4521:merged`), line 96/98/99/100 key mentions, envelope `externalRefs.repo_id`, §12 gap register entry ("recreated repo overwrote/de-duplicated PRs — fixed by ADR-0015")
- Modify: `docs/architecture/DATA-MODEL.md` — identity of PR/review/commit/branch/ref-tip; `repoFullName` is a label; correlation PR ref format
- Modify: the collector deployment doc under `docs/deployment/` — A2 deploy order
- Modify: `docs/runbooks/` existing collector troubleshooting doc — "repository id changed" log line meaning

- [ ] **Step 1: ADR-0015** — Context (cssd/prr-app/aprm-app facts above), Decision (repo id everywhere; `legacy:` for unresolvable; raw payloads immutable, only keys re-keyed; replay for repair), Consequences (one extra `GET /repos` per poll; renames relabel instead of forking history; Plan B builds lifecycle on this), Alternatives (generation suffix — rejected 2026-11-27 by the user in favour of uniform identity).
- [ ] **Step 2: Deploy order (A2), written into the deployment doc and the PR body:**
  1. Stop the backend (and its `nest --watch`).
  2. `npx prisma migrate deploy` — the contract migration refuses to run if any `repoId` is NULL.
  3. `npm run github:repo-identity -- --tenant <t> --rekey` (review) → `--rekey --apply`.
  4. `... --rekey-refs` (review) → `--rekey-refs --apply`.
  5. `... --repair github-repo-identity-report.json`.
  6. Start the backend. Check Sync Status: no new failures; spot-check `athmahealth/cssd` PRs.
- [ ] **Step 3: Full verification** — `cd backend && npx jest && npx tsc --noEmit -p tsconfig.json`; `cd frontend && npm run build && npm run lint`.
- [ ] **Step 4: Commit, push, open PR A2** with the migration list and deploy order. End the body with the attribution line.

---

## Self-review notes

- **Coverage:** PR-dedup fix (Tasks 5, 7, 8), overwrite fix (7), history re-key (6, 8, 9), repair of cssd (10), docs/ADR (6b, 11). Lifecycle tracking, 404 handling and the digest gate are explicitly **Plan B**.
- **Ordering risk:** between A2 deploy and `--rekey`, the backend must be stopped (step 1), otherwise new-key duplicates of old events are ingested; Task 8's script handles that case anyway.
- **Names consistent:** `prRef`, `commitRef`, `parsePrRef`, `prIdempotencyKey`, `commitKey`, `commitBranchKey`, `legacyRepoId`, `buildTimeline`, `generationAt`, `rekeyFor`, `rerefFor`, `recordRepoGeneration`, `getRepoIdentity`, `repoIdsByName`, `replay` — used identically across tasks.
