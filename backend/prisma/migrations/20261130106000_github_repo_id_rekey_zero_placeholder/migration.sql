-- ADR-0015 follow-up to 20261130105000_github_repo_id_fill_null.
-- That migration first shipped (PR #80) filling NULL repoIds with a shared
-- '0', which collides on the contract's (tenantId, repoId, …) unique keys
-- whenever two unfilled repositories share a PR number / sha / ref. It now
-- fills them with the per-repository placeholder `legacy:{repoFullName}`, but
-- a database that already applied the '0' version does not re-run it. This
-- migration converts any '0' left behind to that same placeholder.
--
-- Ordered before 20261130110000_github_repo_id_contract. If the contract
-- already applied, `migrate deploy` still applies this one (it was never
-- applied). A no-op where no repoId is '0' (GitHub never issues id 0).

UPDATE "code_pull_request"            SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0';
UPDATE "code_pr_review"               SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0';
UPDATE "code_commit"                  SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0';
UPDATE "code_commit_branch"           SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0';
UPDATE "collectors_github_ref_tip"    SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0';
UPDATE "collectors_github_push_range" SET "repoId" = 'legacy:' || "repoFullName" WHERE "repoId" = '0';
