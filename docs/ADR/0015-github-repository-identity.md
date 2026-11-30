# ADR-0015: The GitHub repository id is the identity of GitHub data

- **Status:** Accepted — expand (A1) and contract (A2) implemented, shipped together with [ADR-0016](0016-github-repository-lifecycle.md) (2026-11-30)
- **Date:** 2026-11-27
- **Deciders:** Product owner, engineering
- **Related:** [ADR-0008](0008-github-graphql-over-webhooks.md), [ADR-0010](0010-github-audit-log-commit-discovery.md), [ADR-0013](0013-multiple-github-organisations.md), [DATA-MODEL.md §5.1](../architecture/DATA-MODEL.md), [api/README.md §3, §4, §5, §12 #74](../api/README.md), [deployment/README.md §6.7](../deployment/README.md), [ADR-0016](0016-github-repository-lifecycle.md) (repository lifecycle, built on this)

## Context

A repository's name is not its identity. athmahealth deletes and recreates repositories under the same name, and renames them:

- `athmahealth/cssd`: id `1359746320` destroyed 2026-11-05T09:05:20Z, recreated 19 seconds later as `1446771523`.
- `athmahealth/prr-app`: `1274056659` replaced by `1280047187` on 2026-06-25.
- `athmahealth/aprm-app`: `1399417367` destroyed 2026-11-26T06:40Z.
- `athmahealth/prr` renamed to `athmahealth/pas` (id `1271020243`). Both connections still poll, because GitHub redirects the old name.

Everything GitHub-sourced is keyed on the name. `code_pull_request` is unique on `(tenantId, repoFullName, externalNumber)` and the PR idempotency key is `github:{repo}:pr:{n}:{eventType}`. So the recreated `cssd`'s PR #1 overwrote the old repository's PR #1, and its new events were de-duplicated away as already seen. A renamed repository is collected twice, once per name.

## Decision

**The repository id (GitHub's numeric `id`, stored as a decimal string) is the identity of every GitHub row, event and cursor.** The user decided this on 2026-11-27, replacing the generation-suffix scheme proposed first.

1. **`repoId` everywhere.** The id is carried on the canonical envelope (`externalRefs.repo_id`, payload `repoId`) and stored on connections, PRs, reviews, commits, branch links, ref tips and push ranges ([DATA-MODEL.md §5.1](../architecture/DATA-MODEL.md)). `repoFullName` becomes a display label.
2. **`legacy:{repoFullName}` only for a confirmed-unresolvable repository.** A name whose lookup is a clean 404, whose organisation's audit log was read and holds no entry for it, gets `legacy:{name}`. Anything less complete is blocked and left NULL, never guessed.
3. **Raw events are never edited.** `collectors_raw_event` payloads stay as collected; A2 re-keys only the key column.
4. **Expand, backfill, contract.** Three steps, so no step has to be atomic with a deploy:
   - **A1, expand.** Nullable `repoId` columns and indexes (migration `20261130100000_github_repo_id_expand`); the collector resolves the id every poll and records it; envelopes carry it; a report-first script backfills history and merges renamed-repo duplicates. **Idempotency keys and unique constraints are unchanged.**
   - **Backfill.** `npm run github:repo-identity` ([deployment/README.md §6.7](../deployment/README.md)). Required before A2.
   - **A2, contract.** `repoId` NOT NULL, unique keys and idempotency keys move to the id (`github:{repoId}:pr:{n}:{eventType}`), `repoFullName` demoted to a label (migration `20261130110000_github_repo_id_contract`). Precondition: no `repoId IS NULL` row in any of the six row tables; the migration's guard refuses otherwise.
   - **Shipped as one change (2026-11-30).** A1 and A2 were planned as two deploys but ship in one PR, so the host applies the expand migration on its own first, runs the backfill, and only then lets `migrate deploy` apply the contract ([deployment/README.md §6.7](../deployment/README.md)).

## Consequences

**One extra request per poll.** The collector calls `GET /repos/{repo}` (REST) or a GraphQL `repository { databaseId }` query before walking, every poll, so a deletion and recreation is noticed within one cycle.

**A changed id restarts that connection from scratch.** The stored cursors, backfill completion and collected-through watermark are cleared and the walk begins again against the new repository. The run writes the audit action `collectors.github_repo.regenerated` (previous and new id). Old rows keep the old id.

**Webhooks** take the id from `repository.id`, falling back to the connection's stored id; it is never invented.

**Renamed repositories are merged onto GitHub's canonical name.** The backfill's `--merge-aliases` mode folds alias rows (`prr`) into the canonical name (`pas`) so the id-keyed unique constraints can be created. It blocks rather than collides.

**Alias connections are retired by ADR-0016.** Merging touches domain rows only; the `prr` connection keeps polling through GitHub's redirect until the daily reconciliation of [ADR-0016](0016-github-repository-lifecycle.md) finds its repo id listed under `pas` and retires it (status `moved`). Rows it wrote in between are picked up by a re-run of `--merge-aliases`.

**The backfill is deliberately conservative.** A filled row is never revisited, so `--apply` refuses on incomplete evidence (unreadable organisation audit log, failed repository lookup, missing token, rate limit) unless `--allow-partial` is passed, which leaves the affected names NULL. For a name with several generations, a row whose raw events span more than one generation was overwritten by the later repository: it is given the latest generation and listed as a collision.

**Raw-event keys are re-keyed, not rewritten.** The backfill's `--rekey` mode moves `collectors_raw_event.idempotencyKey` from the name to the id of the generation live at `collectedAt`. Deploy order for A2: stop the backend and worker (collectors) → `prisma migrate deploy` → `--rekey` dry run → `--rekey --apply` → start. For a renamed repo's alias, a key already held by the other name's row leaves the holder canonical and the re-keyed row becomes `<key>#alias:<oldRepoFullName>`, so lineage survives. If collectors ran early and a newer id-keyed row of the same name holds the key, the name-keyed row becomes `<key>#pre-a2` (safety net). Any other collision is reported (`unresolvedCollisions`) and left unwritten. Raw events are never deleted. The poller labels a renamed repo's envelopes with GitHub's canonical `full_name`, so both alias connections converge on one label as well as one key.

**Correlation refs are on the id too (A2).** PR refs in the delivery graph (`correlation_link.fromId`, `correlation_orphan.nodeRef`) are `{repoId}#{n}`, and every in-memory join between stored PRs, reviews, commits and branch links keys on `{repoId}#{n}` / `{repoId}@{sha}` ([DATA-MODEL.md §8.3](../architecture/DATA-MODEL.md)). A filter by repo name covers every repo id the name has labelled. `--rekey-refs` rewrites stored refs by the generation live when each was made and collapses the duplicates that leaves (a renamed repo's `prr#5` and `pas#5` become one `1271020243#5`); it runs after `--rekey --apply` in the A2 deploy. Comparisons against live GitHub (activity verification) still pair on names, because GitHub only speaks names and only about the current repo, so they compare only rows of the connection's current id; a connection with no id is not compared and is reported. API responses keep `repoFullName` labels.

**Overwritten rows are restored by replay.** A row a recreated repository overwrote before A2 (`cssd` PR #1 of `1359746320`) is not lost: its raw events are. `--repair` places each raw event of a multi-generation name on the generation that held the name when it was collected and, where that generation has no row for the event's key, re-publishes the event through `IngestionService.replay` with that generation's id, oldest first. Review rows those PR events carried are re-pointed to the restored generation. It derives its work from the data, so it needs no earlier report and a second run plans nothing. Verified on the reference clone: it restores `1359746320` PR #1 and its review beside `1446771523` PR #1.

**Lineage is preserved.** Raw events keep the name they were collected under; the id is recoverable from the audit log timeline and the backfill report, and every run is audit-logged.

## Alternatives considered

- **Generation-suffixed names** (`athmahealth/cssd#2`). Rejected by the user on 2026-11-27: it keeps the name as identity and invents a second, local notion of generation that GitHub does not have.
- **Do nothing; dedupe by timestamps.** Cannot tell a recreated repository's PR #1 from the old one's.
