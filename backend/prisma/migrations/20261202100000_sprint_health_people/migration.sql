-- Sprint Health's own list of people (2026-12-02, ADR-0014 amendment): who the
-- admin-only Efforts page shows. Additive only — one new table, nothing else
-- changes. Rows are added by admins on Sprint Health → People.

-- CreateTable
CREATE TABLE "dashboards_sprint_health_person" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "jiraAccountId" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dashboards_sprint_health_person_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dashboards_sprint_health_person_tenantId_active_idx" ON "dashboards_sprint_health_person"("tenantId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "dashboards_sprint_health_person_tenantId_nameKey_key" ON "dashboards_sprint_health_person"("tenantId", "nameKey");
