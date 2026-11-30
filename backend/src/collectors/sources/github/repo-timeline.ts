import {
  isLegacyRepoId,
  legacyRepoId,
  parsePrRef,
  prRef,
} from '../../../common/github-repo-ref';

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
 * The id-based correlation ref (`{repoId}#{n}`) for a stored name-based one
 * (`{owner/repo}#{n}`), from the generation the name pointed at `at` (the
 * link's source raw event's `collectedAt`, else the row's own timestamp).
 * Both names of a renamed repo resolve to its one id. `null` = already an id
 * ref, a `legacy:{name}` ref, or not a PR ref at all (leave it alone). A name
 * with no timeline becomes `legacy:{name}#{n}` — reported, never guessed.
 */
export function rerefFor(
  ref: string,
  at: Date,
  timelines: Map<string, RepoTimeline>,
): string | null {
  const p = parsePrRef(ref);
  if (!p || !p.repoId.includes('/') || isLegacyRepoId(p.repoId)) return null;
  const t = timelines.get(p.repoId) ?? buildTimeline(p.repoId, null, []);
  return prRef(generationAt(t, at), p.externalNumber);
}

/**
 * The key for a re-keyed row whose canonical key is already held by a row from
 * another name of the same repo id (a renamed repo's alias). Lineage stays on
 * the row; the canonical key stays with the other one.
 */
export const aliasKey = (newKey: string, oldRepoFullName: string): string =>
  `${newKey}#alias:${oldRepoFullName}`;

/**
 * The key for a name-keyed row whose canonical key was already taken by a
 * LATER id-keyed row of the same name: collectors ran after the A2 deploy but
 * before `--rekey`, and re-collected an event already stored under its name.
 * The newer row keeps the canonical key; this older row is kept (never
 * deleted) under a deterministic suffix.
 */
export const preA2Key = (newKey: string): string => `${newKey}#pre-a2`;

/** Who holds a raw-event key while a re-key run is planned. */
export interface KeyHolder {
  id: string;
  /** The repo label on the holder's envelope; null = unknown. */
  name: string | null;
  collectedAt: Date | null;
  /** true = a name-keyed row claimed it earlier in THIS run; false = an id-keyed row already stored. */
  claimedThisRun: boolean;
}

export type RekeyDecision =
  | { kind: 'plain' | 'alias' | 'pre-a2'; key: string }
  | {
      kind: 'unresolved';
      wantedKey: string;
      heldBy?: KeyHolder;
      reason: string;
    };

/**
 * Where a name-keyed row goes when it is re-keyed onto `target`:
 *  - nobody holds `target` -> the plain id key;
 *  - another NAME of the same repo id holds it (prr / pas) -> `#alias:<name>`
 *    (the holder keeps the canonical key, whichever row is older);
 *  - an id-keyed row of the SAME name that is newer than this row holds it ->
 *    `#pre-a2`;
 *  - anything else (same name and older / claimed this run, unknown holder
 *    name, or the fallback key itself taken) -> unresolved; nothing is written.
 */
export function planRekey(args: {
  target: string;
  row: { name: string; collectedAt: Date };
  holders: Map<string, KeyHolder>;
}): RekeyDecision {
  const { target, row, holders } = args;
  const holder = holders.get(target);
  if (!holder) return { kind: 'plain', key: target };
  const fallback = (kind: 'alias' | 'pre-a2', key: string): RekeyDecision => {
    const taken = holders.get(key);
    return taken
      ? {
          kind: 'unresolved',
          wantedKey: key,
          heldBy: taken,
          reason: `${kind} key already held`,
        }
      : { kind, key };
  };
  if (holder.name === null) {
    return {
      kind: 'unresolved',
      wantedKey: target,
      heldBy: holder,
      reason: 'holder has no repo name',
    };
  }
  if (holder.name.toLowerCase() !== row.name.toLowerCase()) {
    return fallback('alias', aliasKey(target, row.name));
  }
  if (
    !holder.claimedThisRun &&
    holder.collectedAt !== null &&
    holder.collectedAt.getTime() > row.collectedAt.getTime()
  ) {
    return fallback('pre-a2', preA2Key(target));
  }
  return {
    kind: 'unresolved',
    wantedKey: target,
    heldBy: holder,
    reason: 'same name already holds the key',
  };
}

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

/** A stored raw event, reduced to what placing it on a row needs. */
export interface RepairRawEvent {
  id: string;
  repo: string;
  pr: string | null;
  sha: string | null;
  ref: string | null;
  eventType: string;
  collectedAt: Date;
  occurredAt: Date;
  /** GitHub review ids carried on a PR event's payload. */
  reviewIds: string[];
}

export type RepairTable =
  'code_pull_request' | 'code_commit' | 'code_commit_branch';

/**
 * The row key a raw event projects onto, without the repo id: `#{n}` (PR),
 * `{sha}` (commit) or `{branch}@{sha}` (branch link). Null for any other
 * event (audit-log, Copilot). A PR-harvested commit also carries pr_number;
 * it is placed by its event type, as a commit.
 */
export function repairRowKey(
  e: Pick<RepairRawEvent, 'eventType' | 'pr' | 'sha' | 'ref'>,
): { table: RepairTable; key: string } | null {
  if (/^code\.pull_request\./.test(e.eventType) && e.pr)
    return { table: 'code_pull_request', key: `#${e.pr}` };
  if (e.eventType === 'code.commit.pushed' && e.sha)
    return { table: 'code_commit', key: e.sha };
  if (e.eventType === 'code.commit.branch_observed' && e.sha && e.ref)
    return { table: 'code_commit_branch', key: `${e.ref}@${e.sha}` };
  return null;
}

/** `{table}|{repoId}|{key}` — how existing rows are passed to `planRepair`. */
export const repairRowId = (
  table: RepairTable,
  repoId: string,
  key: string,
): string => `${table}|${repoId}|${key}`;

export interface RepairPlan {
  /** Raw events to re-publish with `{ repoId }`, in `occurredAt` order. */
  replays: {
    rawEventId: string;
    repoId: string;
    repoFullName: string;
    table: RepairTable;
    key: string;
  }[];
  /** Review rows that belong to a restored PR, per repo generation. */
  reviewMoves: {
    repoFullName: string;
    repoId: string;
    externalIds: string[];
  }[];
}

/**
 * The repair of rows a recreated repo overwrote (ADR-0015). Before repo ids,
 * PR #1 of the destroyed `athmahealth/cssd` and PR #1 of its recreation were
 * one row: the later repo's events overwrote it, and the backfill gave the
 * survivor the latest generation. The older PR is not lost — its raw events
 * are kept. A raw event whose generation (the repo that held the name when it
 * was collected) has no row for its key is replayed with that generation's
 * id, so the projector writes the missing row. Every such event is replayed,
 * oldest first, so the row ends in its latest state.
 *
 * Derived from the data, not from a report: re-running after a repair finds
 * the rows present and plans nothing. Pure — the CLI (`--repair`) reads and
 * replays.
 *
 * Reviews are written with `skipDuplicates` on GitHub's global review id, so
 * a replay cannot move one; `reviewMoves` lists the review ids a restored
 * PR's events carried, for the CLI to re-point.
 */
export function planRepair(
  timelines: Map<string, RepoTimeline>,
  raw: RepairRawEvent[],
  existing: Set<string>,
): RepairPlan {
  const replays: (RepairPlan['replays'][number] & { at: number })[] = [];
  const reviews = new Map<string, Set<string>>(); // `${name}|${repoId}` → ids
  for (const e of raw) {
    const t = timelines.get(e.repo);
    const row = repairRowKey(e);
    if (!t || !row) continue;
    const repoId = generationAt(t, e.collectedAt);
    if (isLegacyRepoId(repoId)) continue;
    if (existing.has(repairRowId(row.table, repoId, row.key))) continue;
    replays.push({
      rawEventId: e.id,
      repoId,
      repoFullName: e.repo,
      table: row.table,
      key: row.key,
      at: e.occurredAt.getTime(),
    });
    if (row.table === 'code_pull_request' && e.reviewIds.length) {
      const k = `${e.repo}|${repoId}`;
      const ids = reviews.get(k) ?? new Set<string>();
      for (const id of e.reviewIds) ids.add(id);
      reviews.set(k, ids);
    }
  }
  replays.sort(
    (a, b) => a.at - b.at || a.rawEventId.localeCompare(b.rawEventId),
  );
  return {
    replays: replays.map((r) => ({
      rawEventId: r.rawEventId,
      repoId: r.repoId,
      repoFullName: r.repoFullName,
      table: r.table,
      key: r.key,
    })),
    reviewMoves: [...reviews].map(([k, ids]) => {
      const [repoFullName, repoId] = k.split('|');
      return { repoFullName, repoId, externalIds: [...ids].sort() };
    }),
  };
}
