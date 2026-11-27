import { legacyRepoId } from '../../../common/github-repo-ref';

/**
 * Which GitHub repository (by id) a repo NAME pointed at, over time (ADR-0015).
 *
 * athmahealth deletes and recreates repos under the same name, so a name is
 * not an identity: `athmahealth/cssd` was repo 1359746320 until
 * 2026-11-05T09:05:20Z and repo 1446771523 from 19 s later. A timeline built
 * from the org audit log's `repo.create` / `repo.destroy` entries plus the
 * repo's current id answers "which repo was this name when we collected
 * this?". Pure — the backfill CLI (`scripts/github-repo-identity.ts`) does the
 * reading.
 */

/** One repo that held the name, over `[from, until)`. `null` = unbounded / unknown. */
export interface RepoGeneration {
  repoId: string;
  from: Date | null;
  until: Date | null;
}

export interface RepoTimeline {
  repoFullName: string;
  /** Oldest first. Empty = unresolvable (neither GitHub nor the audit log knows it). */
  generations: RepoGeneration[];
}

export interface RepoLifecycleEvent {
  action: 'repo.create' | 'repo.destroy';
  repoId: string;
  at: Date;
}

const ms = (d: Date | null, unknown: number): number =>
  d === null ? unknown : d.getTime();

export function buildTimeline(
  repoFullName: string,
  currentId: string | null,
  lifecycle: RepoLifecycleEvent[],
): RepoTimeline {
  const byId = new Map<string, RepoGeneration>();
  for (const e of [...lifecycle].sort(
    (a, b) => a.at.getTime() - b.at.getTime(),
  )) {
    const g = byId.get(e.repoId) ?? {
      repoId: e.repoId,
      from: null,
      until: null,
    };
    if (e.action === 'repo.create') g.from = e.at;
    else g.until = e.at;
    byId.set(e.repoId, g);
  }
  if (currentId) {
    const current = byId.get(currentId) ?? {
      repoId: currentId,
      from: null,
      until: null,
    };
    // Two repos cannot hold one name at once, so the live repo was created
    // after every other generation was destroyed — even when its own create
    // has aged out of the audit log.
    if (current.from === null) {
      const lastDestroy = [...byId.values()]
        .filter((g) => g.repoId !== currentId && g.until !== null)
        .reduce<Date | null>(
          (latest, g) =>
            latest === null || g.until!.getTime() > latest.getTime()
              ? g.until
              : latest,
          null,
        );
      current.from = lastDestroy;
    }
    byId.set(currentId, current);
  }
  const generations = [...byId.values()].sort(
    (a, b) =>
      ms(a.from, -Infinity) - ms(b.from, -Infinity) ||
      ms(a.until, Infinity) - ms(b.until, Infinity),
  );
  return { repoFullName, generations };
}

/**
 * A name-based code-event key: `github:{owner/repo}:{pr|commit|branch}:{rest}`.
 * GitHub repo names cannot contain `:` and a repo id contains no `/`, so an
 * id-based key (or an audit / copilot key) can never match.
 */
const NAME_KEY = /^github:([^/:]+\/[^:]+):(pr|commit|branch):(.*)$/;

/**
 * The id-based key for a stored name-based raw-event key, from the generation
 * the name pointed at when the event was collected. `null` = not a name-based
 * code-event key (leave it alone). A name with no timeline is `legacy:{name}`.
 */
export function rekeyFor(
  oldKey: string,
  collectedAt: Date,
  timelines: Map<string, RepoTimeline>,
): string | null {
  const m = NAME_KEY.exec(oldKey);
  if (!m) return null;
  const [, repoFullName, kind, rest] = m;
  const t =
    timelines.get(repoFullName) ?? buildTimeline(repoFullName, null, []);
  return `github:${generationAt(t, collectedAt)}:${kind}:${rest}`;
}

/**
 * The key for a re-keyed row whose canonical key is already held by a row from
 * another name of the same repo id (a renamed repo's alias). Lineage stays on
 * the row; the canonical key stays with the other one.
 */
export const aliasKey = (newKey: string, oldRepoFullName: string): string =>
  `${newKey}#alias:${oldRepoFullName}`;

/** The repo id the name pointed at `at`, or `legacy:{name}` when unresolvable. Never a guess. */
export function generationAt(t: RepoTimeline, at: Date): string {
  if (t.generations.length === 0) return legacyRepoId(t.repoFullName);
  const when = at.getTime();
  const hit = t.generations.find(
    (g) =>
      (g.from === null || g.from.getTime() <= when) &&
      (g.until === null || when < g.until.getTime()),
  );
  if (hit) return hit.repoId;
  // Before every known create → the earliest generation; after every
  // destroy, or in the seconds between a destroy and a recreate → the latest.
  const first = t.generations[0];
  if (first.from && when < first.from.getTime()) return first.repoId;
  return t.generations[t.generations.length - 1].repoId;
}
