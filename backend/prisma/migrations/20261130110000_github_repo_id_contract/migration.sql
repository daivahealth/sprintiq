-- ADR-0015 contract: GitHub repository id is the identity of GitHub data.
-- Requires the 20261130100000 expand migration AND a completed backfill:
--   npm run github:repo-identity -- --tenant <t> --merge-aliases --apply
-- The guard refuses (nothing is changed) while any row is still NULL or any
-- (tenantId, repoId, key) group is duplicated (an un-merged renamed repo).
-- connections_connection."repoId" stays nullable: a connection exists before
-- its first poll resolves the id.

DO $$
DECLARE
  n_null bigint;
  n_dup bigint;
BEGIN
  SELECT (SELECT count(*) FROM code_pull_request WHERE "repoId" IS NULL)
       + (SELECT count(*) FROM code_pr_review WHERE "repoId" IS NULL)
       + (SELECT count(*) FROM code_commit WHERE "repoId" IS NULL)
       + (SELECT count(*) FROM code_commit_branch WHERE "repoId" IS NULL)
       + (SELECT count(*) FROM collectors_github_ref_tip WHERE "repoId" IS NULL)
       + (SELECT count(*) FROM collectors_github_push_range WHERE "repoId" IS NULL)
    INTO n_null;
  IF n_null > 0 THEN
    RAISE EXCEPTION 'repoId backfill incomplete: % rows NULL — run npm run github:repo-identity -- --tenant <t> --merge-aliases --apply first', n_null;
  END IF;

  SELECT (SELECT count(*) FROM (SELECT 1 FROM code_pull_request GROUP BY "tenantId", "repoId", "externalNumber" HAVING count(*) > 1) d1)
       + (SELECT count(*) FROM (SELECT 1 FROM code_commit GROUP BY "tenantId", "repoId", "sha" HAVING count(*) > 1) d2)
       + (SELECT count(*) FROM (SELECT 1 FROM code_commit_branch GROUP BY "tenantId", "repoId", "branch", "sha" HAVING count(*) > 1) d3)
       + (SELECT count(*) FROM (SELECT 1 FROM collectors_github_ref_tip GROUP BY "tenantId", "repoId", "ref" HAVING count(*) > 1) d4)
    INTO n_dup;
  IF n_dup > 0 THEN
    RAISE EXCEPTION 'repoId duplicates: % (tenantId, repoId, key) groups — run npm run github:repo-identity -- --tenant <t> --merge-aliases --apply first', n_dup;
  END IF;
END $$;

-- AlterTable
ALTER TABLE "code_pull_request" ALTER COLUMN "repoId" SET NOT NULL;
ALTER TABLE "code_pr_review" ALTER COLUMN "repoId" SET NOT NULL;
ALTER TABLE "code_commit" ALTER COLUMN "repoId" SET NOT NULL;
ALTER TABLE "code_commit_branch" ALTER COLUMN "repoId" SET NOT NULL;
ALTER TABLE "collectors_github_ref_tip" ALTER COLUMN "repoId" SET NOT NULL;
ALTER TABLE "collectors_github_push_range" ALTER COLUMN "repoId" SET NOT NULL;

-- DropIndex (name-keyed uniques and the A1 repoId indexes the new uniques make redundant)
DROP INDEX "code_pull_request_tenantId_repoFullName_externalNumber_key";
DROP INDEX "code_pull_request_tenantId_repoId_externalNumber_idx";
DROP INDEX "code_commit_tenantId_repoFullName_sha_key";
DROP INDEX "code_commit_tenantId_repoId_sha_idx";
DROP INDEX "code_commit_branch_tenantId_repoFullName_branch_sha_key";
DROP INDEX "code_commit_branch_tenantId_repoId_branch_sha_idx";
DROP INDEX "collectors_github_ref_tip_tenantId_repoFullName_ref_key";
DROP INDEX "collectors_github_ref_tip_tenantId_repoId_ref_idx";

-- CreateIndex
CREATE UNIQUE INDEX "code_pull_request_tenantId_repoId_externalNumber_key" ON "code_pull_request"("tenantId", "repoId", "externalNumber");
CREATE UNIQUE INDEX "code_commit_tenantId_repoId_sha_key" ON "code_commit"("tenantId", "repoId", "sha");
CREATE UNIQUE INDEX "code_commit_branch_tenantId_repoId_branch_sha_key" ON "code_commit_branch"("tenantId", "repoId", "branch", "sha");
CREATE UNIQUE INDEX "collectors_github_ref_tip_tenantId_repoId_ref_key" ON "collectors_github_ref_tip"("tenantId", "repoId", "ref");
CREATE INDEX "collectors_github_ref_tip_tenantId_repoFullName_idx" ON "collectors_github_ref_tip"("tenantId", "repoFullName");
