/**
 * GitHub repository lifecycle (ADR-0016): what the org audit log says
 * happened to a repository, and what a 404 on a connection's repository
 * therefore means. Pure — `GithubRepoLifecycleService` does the reading and
 * the writing.
 *
 * athmahealth deletes, recreates and renames repositories (memory of
 * 2026-11-27: `cssd` destroyed and recreated 19 s later, `aprm-app` destroyed
 * for good, `prr` renamed to `pas`). A 404 alone cannot tell those apart from
 * a token that lost access, so the latest audit-log event for the repository
 * decides, keyed by the immutable repo id first and the name only where the id
 * is unknown.
 */

export const REPO_LIFECYCLE_ACTIONS = [
  'repo.create',
  'repo.destroy',
  'repo.rename',
  'repo.transfer',
  'repo.archived',
  'repo.unarchived',
] as const;

export type RepoLifecycleAction = (typeof REPO_LIFECYCLE_ACTIONS)[number];

/** One lifecycle entry from an organisation's audit log. */
export interface RepoLifecycleRecord {
  /** The audit log's `_document_id` — the stable dedupe key. */
  documentId: string;
  organization: string;
  action: RepoLifecycleAction;
  /** GitHub's repository id; null only if the entry carried none. */
  repoId: string | null;
  /** The repository's full name AFTER the event (a rename's new name). */
  repoFullName: string;
  /** A rename's previous full name (`old_name` qualified with the org). */
  previousFullName: string | null;
  /** Login of who did it — recorded for a confirmed deletion (ADR-0016). */
  actor: string | null;
  occurredAt: Date;
}

const isAction = (v: unknown): v is RepoLifecycleAction =>
  typeof v === 'string' &&
  (REPO_LIFECYCLE_ACTIONS as readonly string[]).includes(v);

const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

/**
 * An audit-log entry → a lifecycle record, reading only the fields verified
 * against the live athmahealth log on 2026-11-30 (`repo`, `repo_id`,
 * `old_name`, `org`, `actor`, `@timestamp`, `_document_id`). Network and token
 * fields are never read, so they can never be stored. An entry with no stable
 * key, repo, timestamp or known action is dropped rather than keyed on
 * something invented.
 */
export function toLifecycleRecord(
  raw: Record<string, unknown>,
): RepoLifecycleRecord | null {
  const documentId = str(raw._document_id);
  const repoFullName = str(raw.repo) ?? str(raw.repository);
  const ms = raw['@timestamp'];
  if (!documentId || !repoFullName || typeof ms !== 'number') return null;
  if (!isAction(raw.action)) return null;
  const organization = str(raw.org) ?? repoFullName.split('/')[0];
  const repoId =
    typeof raw.repo_id === 'number' || typeof raw.repo_id === 'string'
      ? String(raw.repo_id)
      : null;
  const oldName = str(raw.old_name);
  return {
    documentId,
    organization,
    action: raw.action,
    repoId,
    repoFullName,
    previousFullName: oldName
      ? oldName.includes('/')
        ? oldName
        : `${organization}/${oldName}`
      : null,
    actor: str(raw.actor),
    occurredAt: new Date(ms),
  };
}

export type MissingRepoVerdict =
  /** The repository was destroyed: stop collecting, do not block the digest. */
  | { kind: 'deleted'; event: RepoLifecycleRecord }
  /** Renamed or transferred: collect under the new name. */
  | { kind: 'moved'; newFullName: string; event: RepoLifecycleRecord }
  /** Nothing explains the 404: keep the existing failure (it blocks the digest). */
  | { kind: 'unexplained'; reason: string; event?: RepoLifecycleRecord };

const same = (a: string | null, b: string): boolean =>
  a !== null && a.toLowerCase() === b.toLowerCase();

const newestFirst = (a: RepoLifecycleRecord, b: RepoLifecycleRecord) =>
  b.occurredAt.getTime() - a.occurredAt.getTime() ||
  b.documentId.localeCompare(a.documentId);

/**
 * What a 404 on this connection's repository means.
 *
 * With a known repo id, the latest event FOR THAT ID decides: a destroy is a
 * deletion — unless the name was created again later (a recreation the token
 * cannot see, which stays unexplained); a rename or transfer is a move to the
 * event's name; anything else (create, archive, unarchive) says the repo
 * should exist, so the 404 stays unexplained. Events for other ids under the
 * same name are someone else's repository and never mark this one deleted.
 *
 * With no id (a connection that never polled successfully since ADR-0015),
 * the latest event naming the connection's repo decides the same way.
 */
export function classifyMissingRepo(
  connection: { repoId: string | null; repoFullName: string },
  events: RepoLifecycleRecord[],
): MissingRepoVerdict {
  const name = connection.repoFullName;
  const byId = connection.repoId
    ? events.filter((e) => e.repoId === connection.repoId)
    : [];
  const byName = events.filter(
    (e) => same(e.repoFullName, name) || same(e.previousFullName, name),
  );
  const pool = connection.repoId && byId.length ? byId : byName;
  const latest = [...pool].sort(newestFirst)[0];
  if (!latest) {
    return {
      kind: 'unexplained',
      reason: 'no repository lifecycle event in the audit log',
    };
  }
  // Name-only evidence about a different repository id is not about ours.
  if (
    connection.repoId &&
    !byId.length &&
    latest.repoId !== null &&
    latest.repoId !== connection.repoId
  ) {
    return {
      kind: 'unexplained',
      reason: `the audit log's latest event for ${name} is ${latest.action} of another repository (id ${latest.repoId})`,
      event: latest,
    };
  }

  switch (latest.action) {
    case 'repo.destroy': {
      const recreated = byName
        .filter(
          (e) =>
            e.action === 'repo.create' &&
            e.repoId !== latest.repoId &&
            e.occurredAt.getTime() > latest.occurredAt.getTime(),
        )
        .sort(newestFirst)[0];
      if (recreated) {
        return {
          kind: 'unexplained',
          reason: `${name} was destroyed and recreated as repository ${recreated.repoId ?? '(unknown id)'}, which the collector token cannot see`,
          event: recreated,
        };
      }
      return { kind: 'deleted', event: latest };
    }
    case 'repo.rename':
    case 'repo.transfer':
      if (same(latest.repoFullName, name)) {
        return {
          kind: 'unexplained',
          reason: `${latest.action} gave the repository this name, yet it is not found`,
          event: latest,
        };
      }
      return { kind: 'moved', newFullName: latest.repoFullName, event: latest };
    default:
      return {
        kind: 'unexplained',
        reason: `the latest lifecycle event is ${latest.action}, so the repository should exist`,
        event: latest,
      };
  }
}
