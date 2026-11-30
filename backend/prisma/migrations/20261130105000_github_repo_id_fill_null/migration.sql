-- ADR-0015: fill any repoId the backfill left NULL so the 20261130110000
-- contract migration can make the column NOT NULL. Runs after expand and
-- before contract (ordered by name).
--
-- A row with no resolved repository gets the per-repository placeholder
-- `legacy:{repoFullName}` — the same id the backfill gives a name GitHub and
-- the audit log cannot resolve, and which the re-key, ref re-key and
-- correlation code already recognise. Every row of one repository shares it
-- (so PR reviews still join their PR on repoId + number, and branch links
-- their commit on repoId + sha), and it cannot collide on the contract's
-- (tenantId, repoId, …) unique keys: (tenantId, repoFullName, number|sha|ref)
-- was already unique before the contract.
-- connections_connection."repoId" and collectors_github_repo_lifecycle."repoId"
-- stay nullable and are not touched.

UPDATE "code_pull_request"            SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" IS NULL;
UPDATE "code_pr_review"               SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" IS NULL;
UPDATE "code_commit"                  SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" IS NULL;
UPDATE "code_commit_branch"           SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" IS NULL;
UPDATE "collectors_github_ref_tip"    SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" IS NULL;
UPDATE "collectors_github_push_range" SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" IS NULL;
