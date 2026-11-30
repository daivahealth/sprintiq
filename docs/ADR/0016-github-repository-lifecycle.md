# ADR-0016: GitHub repository lifecycle explains a missing repository

- **Status:** Accepted — implemented 2026-11-30, shipped with [ADR-0015](0015-github-repository-identity.md)
- **Date:** 2026-11-30
- **Deciders:** Product owner, engineering
- **Related:** [ADR-0009](0009-attributed-commit-digest.md) (digest gate), [ADR-0010](0010-github-audit-log-commit-discovery.md) (audit log), [ADR-0013](0013-multiple-github-organisations.md), [ADR-0015](0015-github-repository-identity.md), [DATA-MODEL.md §2, §5.1](../architecture/DATA-MODEL.md), [api/README.md §3, §7.1, §12 #75](../api/README.md), [NOTIFICATIONS.md](../features/NOTIFICATIONS.md)

## Context

A GitHub connection polls one repository. When that repository answers 404, the poll fails and the connection records `lastError`. The daily commit digest's first gate refuses to name anyone while **any** active connection is failing (`withheld_stale_data`), because a failing collector could make an active developer look inactive.

A 404 does not say why. On athmahealth it has meant four different things:

- **Deleted.** `athmahealth/aprm-app` (id `1399417367`) was destroyed 2026-11-26T06:40Z. Its connection failed every poll and withheld the digest for the whole tenant until a data migration deleted it by hand (`20261127100000_remove_aprm_app_connection`, gap #75).
- **Recreated.** `athmahealth/cssd` was destroyed and recreated 19 seconds later under a new id (ADR-0015).
- **Renamed.** `athmahealth/prr` became `athmahealth/pas`. GitHub redirects the old name, so its connection never 404s. Instead it collects the same repository twice.
- **Access lost.** A token that loses access to a repository also gets a 404. That is a real failure and must keep blocking.

The organisation audit log records the first three (`repo.destroy`, `repo.create`, `repo.rename`, `repo.transfer`, plus `repo.archived` / `repo.unarchived`), with the repository id, the actor and a stable `_document_id`. Field shapes were verified against the live athmahealth log on 2026-11-30: a rename carries the new full name in `repo` and the old bare name in `old_name`.

## Decision

**A 404 is explained by the repository's latest audit-log lifecycle event, decided by repository id. A confirmed deletion retires the connection; anything unexplained stays a failure.**

1. **Collect the lifecycle.** Every audit tick (the same per-organisation cadence and audit-log token as ADR-0010), each organisation's `repo.*` entries are read from a day before the newest stored entry and ingested through the single pipeline. The idempotency key is `github:audit:{documentId}` and the event type is `code.repo.lifecycle`. A projector stores them in `collectors_github_repo_lifecycle`, keeping the raw event as lineage. An organisation without an audit-log token has no lifecycle data, and its 404s keep today's behaviour.
2. **Classify a 404 by id.** The latest event *for the connection's repo id* decides:
   - `repo.destroy` → **deleted**, unless the name was created again later (a recreation the token cannot see, which stays unexplained).
   - `repo.rename` / `repo.transfer` → **moved** to the event's name.
   - Anything else → **unexplained**.

   Events for another id under the same name never mark this repository deleted. A connection whose id was never resolved is decided by name. When stored data explains nothing, the organisation's log is read once more before deciding, since a deletion minutes old may not have been synced yet.
3. **Act.**
   - **Deleted:** the connection gets status `deleted`, with `deletedAt`, `deletedBy` (GitHub login) and `deletionAuditEventId`. Its `lastError` is cleared and polling stops. The audit row `collectors.github_repo.deleted` records the gap between the last successful sync and the deletion (`syncGapSeconds`), because anything pushed in that window was never collected.
   - **Moved:** the connection is renamed and re-polled once. If another connection already holds the new name, this one is retired as status `moved` instead (`collectors.github_repo.moved`).
   - **Unexplained:** nothing changes. The existing failure stands and still blocks the digest.
4. **Recreation brings it back.** A `repo.create` for a deleted connection's name after its deletion, or the name reappearing in the organisation listing, reactivates the connection (`collectors.github_repo.reactivated`). ADR-0015's id check then restarts the walk on the new repository.
5. **Daily reconciliation.** The 24-hour organisation sync, after a **complete** listing, checks every active connection of the organisation:
   - Its id listed under another name (a renamed repo's alias, which GitHub's redirect hides) → moved or retired.
   - Neither its name nor its id listed → one `GET /repos` confirms the 404, and the same classification decides.

   An incomplete listing (rate limit, page budget) reconciles nothing.

## Consequences

**The digest is no longer held hostage by a deleted repository.** The digest gate reads active connections only, so a `deleted` connection leaves it, while an unexplained 404 still withholds names. No rule of the digest changes: the gate, its order and its run records are as ADR-0009 left them.

**One audit-log request per organisation per audit tick**, in the audit log's own rate bucket (1,750/h), plus one more when a 404 needs a fresh read. A first read takes everything the log still holds (60 entries on athmahealth).

**Retired connections stay visible.** Sync Status shows "deleted on GitHub" (when and by whom) or "moved", never "failing", and hides "Sync now" for them. Collected history stays, with its lineage.

**The PR #78 workaround is superseded.** Its migration already removed `aprm-app` on the host and stays in history. A future deletion is handled without one.

**Archive does not retire.** An archived repository still answers 200, so archiving changes nothing. Org sync's existing skip of archived repos for *new* connections is unchanged.

## Alternatives considered

- **Treat every 404 as a deletion.** Rejected: a token that lost access would silently stop collecting and release the digest on incomplete data. That is the failure the gate exists to catch.
- **Delete the connection row on deletion** (the PR #78 workaround). Rejected as the general rule: it loses the explanation (who, when, which audit entry), and a recreation under the same name would start from nothing.
- **Decide by name alone.** Rejected: `cssd`'s destroy belongs to repository `1359746320`, and it must not retire a connection that has already moved on to `1446771523`.
