-- ADR-0016: GitHub repository lifecycle.
-- Additive only. The org audit log's repo.* entries are stored per tenant,
-- and a connection whose repository was confirmed destroyed records who
-- deleted it, when, and which audit entry proved it (status 'deleted').

-- AlterTable
ALTER TABLE "connections_connection" ADD COLUMN "deletedAt" TIMESTAMP(3),
ADD COLUMN "deletedBy" TEXT,
ADD COLUMN "deletionAuditEventId" TEXT;

-- CreateTable
CREATE TABLE "collectors_github_repo_lifecycle" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "organization" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "repoId" TEXT,
    "repoFullName" TEXT NOT NULL,
    "previousFullName" TEXT,
    "actor" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "rawEventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "collectors_github_repo_lifecycle_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "collectors_github_repo_lifecycle_tenantId_repoId_occurredAt_idx" ON "collectors_github_repo_lifecycle"("tenantId", "repoId", "occurredAt");

-- CreateIndex
CREATE INDEX "collectors_github_repo_lifecycle_tenantId_repoFullName_occu_idx" ON "collectors_github_repo_lifecycle"("tenantId", "repoFullName", "occurredAt");

-- CreateIndex
CREATE INDEX "collectors_github_repo_lifecycle_tenantId_organization_occu_idx" ON "collectors_github_repo_lifecycle"("tenantId", "organization", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "collectors_github_repo_lifecycle_tenantId_documentId_key" ON "collectors_github_repo_lifecycle"("tenantId", "documentId");
