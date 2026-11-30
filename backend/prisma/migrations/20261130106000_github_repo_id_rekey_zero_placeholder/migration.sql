-- ADR-0015 follow-up to 20261130105000_github_repo_id_fill_null.
-- That migration first shipped (PR #80) filling NULL repoIds with a shared
-- '0', which collides on the contract's (tenantId, repoId, …) unique keys
-- whenever two unfilled repositories share a PR number / sha / ref. It was
-- then changed (PR #81) to give each row a unique placeholder, but a database
-- that already applied the '0' version does not re-run it. This migration
-- converts any '0' left behind to the same unique placeholders:
--   - a PR review takes its PR's id (reviews join PRs on repoId + number);
--   - a commit-branch link takes its commit's id (joined on repoId + sha);
--   - every other row takes its own id.
-- Reviews and branch links are matched by (tenantId, repoFullName, number|sha)
-- among '0' rows, which is unique whether or not the contract has applied.
--
-- Ordered before 20261130110000_github_repo_id_contract. If the contract
-- already applied, `migrate deploy` still applies this one (it was never
-- applied). A no-op where no repoId is '0' (GitHub never issues id 0).

-- Reviews of a '0' PR → that PR's id.
UPDATE "code_pr_review" r
   SET "repoId" = p.id
  FROM "code_pull_request" p
 WHERE r."repoId" = '0'
   AND p."repoId" = '0'
   AND p."tenantId" = r."tenantId"
   AND p."repoFullName" = r."repoFullName"
   AND p."externalNumber" = r."externalNumber";

-- Branch links of a '0' commit → that commit's id.
UPDATE "code_commit_branch" b
   SET "repoId" = c.id
  FROM "code_commit" c
 WHERE b."repoId" = '0'
   AND c."repoId" = '0'
   AND c."tenantId" = b."tenantId"
   AND c."repoFullName" = b."repoFullName"
   AND c.sha = b.sha;

-- Everything else still '0' → the row's own id.
UPDATE "code_pull_request"            SET "repoId" = id WHERE "repoId" = '0';
UPDATE "code_pr_review"               SET "repoId" = id WHERE "repoId" = '0';
UPDATE "code_commit"                  SET "repoId" = id WHERE "repoId" = '0';
UPDATE "code_commit_branch"           SET "repoId" = id WHERE "repoId" = '0';
UPDATE "collectors_github_ref_tip"    SET "repoId" = id WHERE "repoId" = '0';
UPDATE "collectors_github_push_range" SET "repoId" = id WHERE "repoId" = '0';
