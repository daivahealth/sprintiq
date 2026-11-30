-- ADR-0015: fill any repoId the backfill left NULL with the placeholder '0',
-- so the 20261130110000 contract migration can make the column NOT NULL.
-- Runs after expand and before contract (ordered by name).
--
-- Rows set to '0' have no real repository id. All of a tenant's '0' rows share
-- one key space, so two repositories with the same PR number / commit sha /
-- branch+sha / ref would collide: the contract migration's duplicate guard
-- refuses in that case rather than creating the unique indexes.
-- connections_connection."repoId" and collectors_github_repo_lifecycle."repoId"
-- stay nullable and are not touched.

UPDATE "code_pull_request"            SET "repoId" = '0' WHERE "repoId" IS NULL;
UPDATE "code_pr_review"               SET "repoId" = '0' WHERE "repoId" IS NULL;
UPDATE "code_commit"                  SET "repoId" = '0' WHERE "repoId" IS NULL;
UPDATE "code_commit_branch"           SET "repoId" = '0' WHERE "repoId" IS NULL;
UPDATE "collectors_github_ref_tip"    SET "repoId" = '0' WHERE "repoId" IS NULL;
UPDATE "collectors_github_push_range" SET "repoId" = '0' WHERE "repoId" IS NULL;
