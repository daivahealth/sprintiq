-- Sprint verification runs (2026-12-21, ADR-0017): one admin-started,
-- read-only check of a sprint's Code Commit Activity tiles against Jira and
-- GitHub. Additive only — one new table, nothing else changes. Rows hold
-- identifiers and cause codes, never names, and are deleted after
-- SPRINT_VERIFY_RETENTION_DAYS (default 730).

-- CreateTable
CREATE TABLE "metrics_sprint_verification_run" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "sprintExternalId" TEXT NOT NULL,
    "projects" TEXT[],
    "scopeKey" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "activeSlot" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "asOf" TIMESTAMP(3),
    "window" JSONB,
    "definitionVersion" TEXT NOT NULL,
    "summary" JSONB,
    "items" JSONB,
    "unverified" JSONB,
    "coverage" JSONB,
    "error" TEXT,

    CONSTRAINT "metrics_sprint_verification_run_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "metrics_sprint_verification_run_tenantId_sprintExternalId_r_idx" ON "metrics_sprint_verification_run"("tenantId", "sprintExternalId", "requestedAt");

-- CreateIndex
CREATE INDEX "metrics_sprint_verification_run_tenantId_requestedAt_idx" ON "metrics_sprint_verification_run"("tenantId", "requestedAt");

-- CreateIndex
CREATE INDEX "metrics_sprint_verification_run_status_requestedAt_idx" ON "metrics_sprint_verification_run"("status", "requestedAt");

-- CreateIndex
CREATE UNIQUE INDEX "metrics_sprint_verification_run_tenantId_sprintExternalId_s_key" ON "metrics_sprint_verification_run"("tenantId", "sprintExternalId", "scopeKey", "activeSlot");
