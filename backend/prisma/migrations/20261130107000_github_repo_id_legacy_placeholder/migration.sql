-- ADR-0015: the repoId placeholder is per repository, `legacy:{repoFullName}`.
--
-- 20261130105000 (fill NULL) and 20261130106000 (re-key '0') write a per-row
-- placeholder: a row's own ULID id, its PR's id (reviews) or its commit's id
-- (commit-branch links). That splits one repository into as many repoIds as
-- it has rows. A database that ran PR #80's version of 20261130105000 may
-- also hold '0', shared by every unfilled repository, which collides on the
-- contract's (tenantId, repoId, …) unique keys.
--
-- This converts both to `'legacy:' || repoFullName`: the backfill's id for a
-- name it cannot resolve, already recognised by --rekey, --rekey-refs and
-- correlation. Every row of one repository shares it (reviews keep joining
-- their PR on repoId + number, branch links their commit on repoId + sha),
-- and it cannot collide on the unique keys: (tenantId, repoFullName, key) was
-- already unique before the contract.
--
-- A placeholder is a repoId that is '0', or neither all digits (a real GitHub
-- repository id) nor already `legacy:`. Row ids are ULIDs, which always
-- contain letters, so they never pass for a real id. Real ids and existing
-- `legacy:` ids are not touched; a no-op where no placeholder exists.
--
-- Ordered after 20261130106000 and before 20261130110000_github_repo_id_contract.
-- If the contract already applied, `migrate deploy` still applies this one
-- (it was never applied). connections_connection and
-- collectors_github_repo_lifecycle are not touched.

UPDATE "code_pull_request"            SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0' OR ("repoId" !~ '^[0-9]+$' AND "repoId" NOT LIKE 'legacy:%');
UPDATE "code_pr_review"               SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0' OR ("repoId" !~ '^[0-9]+$' AND "repoId" NOT LIKE 'legacy:%');
UPDATE "code_commit"                  SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0' OR ("repoId" !~ '^[0-9]+$' AND "repoId" NOT LIKE 'legacy:%');
UPDATE "code_commit_branch"           SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0' OR ("repoId" !~ '^[0-9]+$' AND "repoId" NOT LIKE 'legacy:%');
UPDATE "collectors_github_ref_tip"    SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0' OR ("repoId" !~ '^[0-9]+$' AND "repoId" NOT LIKE 'legacy:%');
UPDATE "collectors_github_push_range" SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0' OR ("repoId" !~ '^[0-9]+$' AND "repoId" NOT LIKE 'legacy:%');
