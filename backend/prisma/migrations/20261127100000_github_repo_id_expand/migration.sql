-- ADR-0015 expand: GitHub repository id becomes the identity of GitHub data.
-- Nullable until the backfill runs; NOT NULL follows in 20261128100000.

-- AlterTable
ALTER TABLE "connections_connection" ADD COLUMN "repoId" TEXT;
ALTER TABLE "collectors_github_push_range" ADD COLUMN "repoId" TEXT;
ALTER TABLE "collectors_github_ref_tip" ADD COLUMN "repoId" TEXT;
ALTER TABLE "code_pull_request" ADD COLUMN "repoId" TEXT;
ALTER TABLE "code_pr_review" ADD COLUMN "repoId" TEXT;
ALTER TABLE "code_commit" ADD COLUMN "repoId" TEXT;
ALTER TABLE "code_commit_branch" ADD COLUMN "repoId" TEXT;

-- CreateIndex
CREATE INDEX "connections_connection_tenantId_repoId_idx" ON "connections_connection"("tenantId", "repoId");
CREATE INDEX "collectors_github_push_range_tenantId_repoId_idx" ON "collectors_github_push_range"("tenantId", "repoId");
CREATE INDEX "collectors_github_ref_tip_tenantId_repoId_ref_idx" ON "collectors_github_ref_tip"("tenantId", "repoId", "ref");
CREATE INDEX "code_pull_request_tenantId_repoId_externalNumber_idx" ON "code_pull_request"("tenantId", "repoId", "externalNumber");
CREATE INDEX "code_pr_review_tenantId_repoId_externalNumber_idx" ON "code_pr_review"("tenantId", "repoId", "externalNumber");
CREATE INDEX "code_commit_tenantId_repoId_sha_idx" ON "code_commit"("tenantId", "repoId", "sha");
CREATE INDEX "code_commit_branch_tenantId_repoId_branch_sha_idx" ON "code_commit_branch"("tenantId", "repoId", "branch", "sha");
