import type { RepoTimeline } from './repo-timeline';

/**
 * Whether the repo-id backfill (`scripts/github-repo-identity.ts`) may write a
 * name's rows, and by which path (ADR-0015). `--apply` fills only NULL rows,
 * so a wrong id can never be corrected by a re-run: anything short of
 * complete evidence blocks instead of guessing.
 *
 *  - The org's audit log must have been read: without it a live repo looks
 *    single-generation and its old generation's rows would get the new id.
 *  - `GET /repos/{name}` must have answered cleanly (200 or 404): a failed
 *    lookup may hide the current generation.
 *  - `legacy:` only for a clean 404 whose audit log was read and holds no
 *    entry for the name — confirmed unresolvable, never assumed.
 */
export type RepoPath =
  | { path: 'single' }
  | { path: 'multi' }
  | { path: 'legacy' }
  | { path: 'blocked'; reason: string };

export function decideRepoPath(input: {
  timeline: RepoTimeline;
  /** ok | not_found | no_token | error:<status> */
  lookup: string;
  auditRead: boolean;
}): RepoPath {
  const { timeline, lookup, auditRead } = input;
  if (lookup !== 'ok' && lookup !== 'not_found') {
    return { path: 'blocked', reason: `GET /repos ${lookup}` };
  }
  if (!auditRead) {
    return { path: 'blocked', reason: "org's audit log was not read" };
  }
  const n = timeline.generations.length;
  if (n > 1) return { path: 'multi' };
  if (n === 1) return { path: 'single' };
  return lookup === 'not_found'
    ? { path: 'legacy' }
    : { path: 'blocked', reason: 'no generation resolved' };
}

/** A GitHub primary or secondary rate limit — an error, never an answer. */
export function isGithubRateLimited(
  status: number,
  headers: Pick<Headers, 'get'>,
  body: unknown,
): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headers.get('retry-after') !== null) return true;
  if (headers.get('x-ratelimit-remaining') === '0') return true;
  const message =
    body && typeof body === 'object' && 'message' in body
      ? String((body as { message: unknown }).message)
      : '';
  return /rate limit/i.test(message);
}
