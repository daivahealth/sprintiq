-- ADR-0015: fill any repoId the backfill left NULL so the 20261130110000
-- contract migration can make the column NOT NULL. Runs after expand and
-- before contract (ordered by name).
--
-- A row with no resolvable repository gets its own primary key as the
-- placeholder repoId. That id is unique, so no two unfilled rows can collide
-- on the contract's (tenantId, repoId, …) unique keys. Rows that are joined
-- by repoId keep their join:
--   - a PR review takes its PR's id (reviews join PRs on repoId + number);
--   - a commit-branch link takes its commit's id (joined on repoId + sha).
-- Those are filled first, while the PR / commit repoId is still NULL, using
-- the pre-contract unique keys (tenantId, repoFullName, number|sha).
-- connections_connection."repoId" and collectors_github_repo_lifecycle."repoId"
-- stay nullable and are not touched.

-- Reviews of an unfilled PR → that PR's id.
UPDATE "code_pr_review" r
   SET "repoId" = p.id
  FROM "code_pull_request" p
 WHERE r."repoId" IS NULL
   AND p."repoId" IS NULL
   AND p."tenantId" = r."tenantId"
   AND p."repoFullName" = r."repoFullName"
   AND p."externalNumber" = r."externalNumber";

-- Branch links of an unfilled commit → that commit's id.
UPDATE "code_commit_branch" b
   SET "repoId" = c.id
  FROM "code_commit" c
 WHERE b."repoId" IS NULL
   AND c."repoId" IS NULL
   AND c."tenantId" = b."tenantId"
   AND c."repoFullName" = b."repoFullName"
   AND c.sha = b.sha;

-- Everything else → the row's own id.
UPDATE "code_pull_request"            SET "repoId" = id WHERE "repoId" IS NULL;
UPDATE "code_pr_review"               SET "repoId" = id WHERE "repoId" IS NULL;
UPDATE "code_commit"                  SET "repoId" = id WHERE "repoId" IS NULL;
UPDATE "code_commit_branch"           SET "repoId" = id WHERE "repoId" IS NULL;
UPDATE "collectors_github_ref_tip"    SET "repoId" = id WHERE "repoId" IS NULL;
UPDATE "collectors_github_push_range" SET "repoId" = id WHERE "repoId" IS NULL;
