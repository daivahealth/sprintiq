import { isGithubRateLimited } from '../../src/collectors/sources/github/repo-identity-decision';

/** GitHub reads shared by the github-repo-identity script's modes. */

export const API = 'https://api.github.com';
/** Stop before a run could exhaust a token's hourly REST budget. */
const MIN_RATE_REMAINING = 100;

/** Set once GitHub rate-limits this run; every later read is then an error, not a request. */
let rateLimited = false;

export async function githubGet(
  url: string,
  token: string,
): Promise<{
  status: number;
  body: unknown;
  next: string | null;
  rateLimited: boolean;
}> {
  if (rateLimited) {
    return { status: 0, body: null, next: null, rateLimited: true };
  }
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'sprintiq-github-repo-identity',
    },
  });
  const remaining = Number(res.headers.get('x-ratelimit-remaining'));
  if (
    res.headers.has('x-ratelimit-remaining') &&
    remaining < MIN_RATE_REMAINING
  ) {
    const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
    throw new Error(
      `GitHub rate limit low (${remaining} left, resets ${new Date(reset).toISOString()}) — stopping before exhausting it. Re-run after the reset.`,
    );
  }
  const link = res.headers.get('link') ?? '';
  const next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null;
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  // A primary/secondary rate limit (403/429) is an error that blocks --apply,
  // never a "not found" or a missing permission.
  if (isGithubRateLimited(res.status, res.headers, body)) {
    rateLimited = true;
    return { status: res.status, body, next: null, rateLimited: true };
  }
  return { status: res.status, body, next, rateLimited: false };
}

export interface CurrentLookup {
  currentId: string | null;
  /** ok | not_found | no_token | error:<status> */
  lookup: string;
  /** GitHub's full_name when it differs (a renamed repo redirects). */
  canonicalName?: string;
  /** GitHub's full_name as answered (set whenever the lookup is ok). */
  fullName?: string;
}

export async function lookupCurrent(
  name: string,
  token: string,
): Promise<CurrentLookup> {
  if (!token) return { currentId: null, lookup: 'no_token' };
  const {
    status,
    body,
    rateLimited: limited,
  } = await githubGet(`${API}/repos/${name}`, token);
  if (limited) return { currentId: null, lookup: 'error:rate_limited' };
  if (status === 404) return { currentId: null, lookup: 'not_found' };
  if (status !== 200) return { currentId: null, lookup: `error:${status}` };
  const repo = body as { id?: number; full_name?: string };
  if (typeof repo.id !== 'number') {
    return { currentId: null, lookup: 'error:no_id' };
  }
  return {
    currentId: String(repo.id),
    lookup: 'ok',
    ...(repo.full_name ? { fullName: repo.full_name } : {}),
    ...(repo.full_name && repo.full_name.toLowerCase() !== name.toLowerCase()
      ? { canonicalName: repo.full_name }
      : {}),
  };
}
