import { Injectable, Logger } from '@nestjs/common';
// Type-only, and the reverse direction is type-only too, so the cycle is
// erased at compile time and never exists at runtime.
import type { GithubPageRef, GithubSourceClient } from './github-source-client';
import { classifyForbidden } from './github-audit-log.client';
import { isGithubApiUrl, nextLinkUrl, redactUrl } from './github-link';

/**
 * `GET /pulls/{n}/commits` limits — GitHub serves at most 250 commits for a
 * PR, oldest first, 100 per page — so 3 pages exhaust what REST can return.
 */
const REST_PR_COMMIT_PAGE_SIZE = 100;
const REST_PR_COMMIT_CEILING = 250;
const REST_PR_COMMIT_MAX_PAGES = Math.ceil(
  REST_PR_COMMIT_CEILING / REST_PR_COMMIT_PAGE_SIZE,
);

export interface GithubPull {
  number: number;
  title: string;
  state: string;
  merged_at: string | null;
  created_at: string;
  updated_at: string;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  head?: { ref?: string; sha?: string };
  base?: { ref?: string };
  user?: { login?: string };
}

export interface GithubCommit {
  sha: string;
  commit: {
    message: string;
    author: { name?: string; email?: string; date?: string } | null;
    // `committer.date` differs from `author.date` whenever a commit is
    // rebased, cherry-picked, or amended — both are already on the list
    // endpoint's response, no extra call needed.
    committer: { name?: string; email?: string; date?: string } | null;
  };
  author: { login?: string } | null;
  /** REST's own field (the list endpoint carries it); its length is the parent count. */
  parents?: { sha?: string }[];
  /**
   * Not a REST field: the GraphQL transport sets it from `parents.totalCount`,
   * because it has no parent SHAs to fill `parents` with. Read through
   * `commitParentCount`, which takes whichever the transport supplied.
   */
  parentCount?: number;
}

/** A commit's parent count from either transport's shape; undefined when neither said. */
export function commitParentCount(commit: GithubCommit): number | undefined {
  if (typeof commit.parentCount === 'number') {
    return commit.parentCount;
  }
  return Array.isArray(commit.parents) ? commit.parents.length : undefined;
}

export interface GithubRepo {
  /** GitHub repository id — the repo's identity (ADR-0015). */
  id: number;
  full_name: string;
  archived: boolean;
  disabled: boolean;
}

export interface GithubCommitDetail {
  additions?: number;
  deletions?: number;
  filesChanged?: number;
  /** `commit.committer.date` — same response, no extra cost; used by the reconciler to backfill already-ingested commits. */
  committedAt?: string;
  /** Number of parents (2+ = a merge commit). Same response, no extra cost. */
  parentCount?: number;
  /** Set when GitHub signaled the token is rate-limited; caller should stop this tick. */
  rateLimitedUntil?: Date;
}

/**
 * The token's remaining quota, read off every response.
 *
 * Exposed so a *background* caller can stop while there is still headroom
 * left. The hard `rateLimitedUntil` stop drains the quota to nothing, which is
 * right for the poller (it is the thing users are waiting on) but wrong for
 * bulk backfill: a reconciler that spends the last request starves the regular
 * sync for the rest of the hour.
 */
export interface GithubRateLimit {
  remaining: number;
  resetAt: Date;
}

/**
 * `no_common_ancestor`: GitHub's 404 for a comparison between unrelated
 * histories ("No common ancestor between A and B"). The head exists; it just
 * shares nothing with the base. Kept distinct from `not_found` so the caller
 * can read that branch's own history instead of retrying a comparison that can
 * never succeed.
 */
export type GithubCallFailure =
  'not_found' | 'failed' | 'rate_limited' | 'forbidden' | 'no_common_ancestor';

export interface GithubHeadRefs {
  tips?: Map<string, string>;
  failure?: GithubCallFailure;
  rateLimit?: GithubRateLimit;
  resumeAt?: Date;
}

export interface GithubDefaultBranch {
  name?: string;
  /** The repo's GitHub id (ADR-0015), from the same `GET /repos/{repo}` response. */
  id?: string;
  /** From the same `GET /repos/{repo}` response; GitHub omits neither in practice, absent reads as false. */
  archived?: boolean;
  disabled?: boolean;
  failure?: GithubCallFailure;
  rateLimit?: GithubRateLimit;
  resumeAt?: Date;
}

/**
 * The repository's GitHub id (ADR-0015), as a decimal string. `failure` set
 * means the identity could not be read; `id` is then absent.
 */
export interface GithubRepoIdentity {
  id?: string;
  fullName?: string;
  archived?: boolean;
  failure?: GithubCallFailure;
  rateLimit?: GithubRateLimit;
  resumeAt?: Date;
}

export interface GithubCompareCommit {
  sha: string;
  message: string;
  authorLogin?: string;
  authorName?: string;
  authorEmail?: string;
  authoredAt?: string;
  committedAt?: string;
  parentCount: number;
}

export interface GithubCompareResult {
  commits: GithubCompareCommit[];
  status?: string;
  totalCommits?: number;
  pages: number;
  truncated: boolean;
  failure?: GithubCallFailure;
  rateLimit?: GithubRateLimit;
  resumeAt?: Date;
}

export interface GithubPullDetail {
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  /** `merged_by.login` — only on the detail response, and required for `self_merge_rate`. */
  mergedBy?: string;
  /** Set when GitHub signaled the token is rate-limited; caller should stop this tick. */
  rateLimitedUntil?: Date;
  rateLimit?: GithubRateLimit;
}

export interface GithubReview {
  externalId: string;
  reviewerLogin?: string;
  /** From GitHub's own `user.type == "Bot"`, or the `name[bot]` login convention. */
  isBot: boolean;
  /** approved | changes_requested | commented | dismissed */
  state: string;
  submittedAt: string;
  hasBody: boolean;
}

export interface GithubReviewComments {
  /** Inline comments per review id. Absent id ⇒ 0 for that review. */
  countByReviewId: Map<string, number>;
  /**
   * More than one page of comments existed. The counts are then a floor, not
   * an exact figure — fine for `rubber_stamp_rate` (which only asks "was it
   * zero") and for a p50, but it must not be presented as exact.
   */
  truncated: boolean;
  rateLimitedUntil?: Date;
  rateLimit?: GithubRateLimit;
  /** Request failed — counts are unknown, NOT zero. */
  failed?: boolean;
}

/**
 * GitHub renders App-based bots with a `name[bot]` login. `user.type` is the
 * authoritative signal, but it is absent from some payload shapes, so the
 * suffix is the documented fallback rather than the primary test.
 *
 * NOTE the fallback is effectively inert under GraphQL, and measured to be so:
 * the same account REST calls `dependabot[bot]` GraphQL calls `dependabot`,
 * and REST's `Copilot` is GraphQL's `copilot-swe-agent` (same numeric id in
 * both cases). GraphQL bot detection therefore rests entirely on `__typename`,
 * which every query in `GithubGraphqlClient` requests explicitly for exactly
 * this reason — drop it from a query and bots silently become people, with no
 * suffix left to catch them.
 */
export function isBotAccount(
  login: string | undefined,
  type: string | undefined,
): boolean {
  if (type === 'Bot') {
    return true;
  }
  return typeof login === 'string' && login.endsWith('[bot]');
}

export interface GithubPullReviews {
  reviews: GithubReview[];
  /** Set when GitHub signaled the token is rate-limited; caller should stop this tick. */
  rateLimitedUntil?: Date;
  rateLimit?: GithubRateLimit;
  /**
   * The request failed (not rate-limited). Callers must not read an empty
   * `reviews` here as "this PR was merged unreviewed" — that is a real,
   * reportable finding and inventing it from a 500 would be worse than
   * reporting nothing.
   */
  failed?: boolean;
}

/**
 * One commit as the PR's own commit list reports it.
 *
 * This exists because the commit *walk* can only ever see one branch. REST's
 * `/repos/{repo}/commits` defaults to the default branch and GraphQL reads
 * `defaultBranchRef`, so on a team that merges into long-lived integration
 * branches the walk misses most of the work: on the reference tenant 43.7% of
 * merged PRs targeted something other than `master`/`main`/`develop`, leaving
 * 71 developers understated and 3 with no commit activity on the board at all.
 *
 * A PR's commit list is branch-agnostic — it reports the commits regardless of
 * what the PR merges into, and keeps reporting them after the head branch is
 * deleted, which is precisely the history a ref walk can never recover. The
 * call is already being made for `messages`; only the fields kept were too
 * narrow.
 *
 * `additions`/`deletions`/`filesChanged` are optional because REST's PR commit
 * list omits them (only the per-commit detail call carries stats, exactly as
 * for the main walk). GraphQL returns them inline. A commit that lands without
 * them is corrected by `GithubCommitReconcilerService`, which exists for that.
 */
export interface GithubPullCommitRef {
  sha: string;
  message: string;
  /** Null when the commit email is not verified against a GitHub account. */
  authorLogin?: string;
  authorName?: string;
  authorEmail?: string;
  authoredAt?: string;
  committedAt?: string;
  additions?: number;
  deletions?: number;
  filesChanged?: number;
  /** Number of parents (2+ = a merge commit). */
  parentCount?: number;
}

export interface GithubPullCommits {
  /**
   * Commit subjects on the PR, for Jira-key extraction (api/README.md §6).
   * Empty when the request failed — for correlation both correctly yield no
   * extra match, but see `failed` for the caller that must tell them apart.
   */
  messages: string[];
  /**
   * The same commits as `messages`, whole — the collector turns each into a
   * `code.commit.pushed` envelope so commits on a non-default branch are
   * collected at all. Optional so a transport or fixture that only supplies
   * subjects keeps working; absent means "none harvested", never "none exist".
   */
  commits?: GithubPullCommitRef[];
  /**
   * Requests spent BEYOND the one this PR's commit list normally costs —
   * the paginated follow-up for a PR larger than one page (§12 #51). Zero or
   * absent for the ~99% of PRs that fit. The collector charges each one
   * against the PR enrich budget, so a sweep full of long-lived PRs cannot
   * spend past its share.
   */
  followUpRequests?: number;
  /** Set when GitHub signaled the token is rate-limited; caller should stop this tick. */
  rateLimitedUntil?: Date;
  rateLimit?: GithubRateLimit;
  /**
   * The request failed (or was never made, for a blank token). The reconciler
   * must not stamp an unanswered PR as "asked, and it genuinely has no
   * messages" — that would silently retire it as a candidate.
   */
  failed?: boolean;
}

export interface GithubPage<T> {
  items: T[];
  hasNextPage: boolean;
  /** Set when GitHub signaled the token is rate-limited; caller should stop this tick. */
  rateLimitedUntil?: Date;
  /**
   * Set on any non-2xx, non-rate-limit response (revoked token, renamed or
   * deleted repo, SSO-blocked org). Callers must never read this as "no more
   * pages" — an empty `items` here means the request failed, not that the
   * history is exhausted, so concluding a backfill on it would permanently
   * mark the connection complete with nothing collected.
   */
  failed?: boolean;
  /**
   * Opaque GraphQL resume cursor for the NEXT page. Always absent under REST,
   * which resumes by page number instead. Persisted to
   * `GithubSyncCursors.prGraphqlCursor` / `commitsGraphqlCursor`.
   */
  endCursor?: string;
  /**
   * Quota left after this page. REST reads it from `X-RateLimit-*`; GraphQL
   * from the `rateLimit` field it asks for on every query. Feeds
   * `evaluateBudget` — note the two draw on **separate** 5,000-unit buckets.
   */
  rateLimit?: GithubRateLimit;
}

/**
 * Typed GitHub REST client (BC-1). Owns pagination (`Link` header) and
 * rate-limit awareness (`X-RateLimit-*` headers, 403/429) so the collector
 * never talks to `fetch` directly — collectors are the only door to the
 * outside world (CLAUDE.md).
 *
 * One of two `GithubSourceClient` implementations; see that interface for why
 * its shape is REST's rather than GraphQL's, and `GithubGraphqlClient` for the
 * cheaper transport behind the same signatures.
 */
@Injectable()
export class GithubClient implements GithubSourceClient {
  readonly mode = 'rest' as const;
  private readonly logger = new Logger(GithubClient.name);
  private readonly baseUrl = 'https://api.github.com';

  async listPullRequestsPage(
    repoFullName: string,
    token: string,
    ref: GithubPageRef,
    perPage = 100,
  ): Promise<GithubPage<GithubPull>> {
    const url = `${this.baseUrl}/repos/${repoFullName}/pulls?state=all&sort=updated&direction=desc&per_page=${perPage}&page=${ref.page}`;
    return this.getPage<GithubPull>(url, token);
  }

  /** `type=all` includes private repos the token can see — required for org-wide sync. */
  async listOrgReposPage(
    org: string,
    token: string,
    ref: GithubPageRef,
    perPage = 100,
  ): Promise<GithubPage<GithubRepo>> {
    const url = `${this.baseUrl}/orgs/${org}/repos?type=all&per_page=${perPage}&page=${ref.page}`;
    return this.getPage<GithubRepo>(url, token);
  }

  /** `since` is an ISO timestamp — GitHub's commits endpoint filters natively. */
  async listCommitsPage(
    repoFullName: string,
    token: string,
    ref: GithubPageRef,
    since: string,
    perPage = 100,
  ): Promise<GithubPage<GithubCommit>> {
    const url = `${this.baseUrl}/repos/${repoFullName}/commits?since=${encodeURIComponent(since)}&per_page=${perPage}&page=${ref.page}`;
    return this.getPage<GithubCommit>(url, token);
  }

  /**
   * Parent counts for many commits — the REST transport has no batch read, so
   * this is one detail call per SHA, stopping at the first rate-limit signal.
   * Correct but expensive; the GraphQL transport answers a batch in one query.
   */
  async getCommitParentCounts(
    repoFullName: string,
    token: string,
    shas: string[],
  ): Promise<{ counts: Map<string, number>; rateLimitedUntil?: Date }> {
    const counts = new Map<string, number>();
    for (const sha of shas) {
      const detail = await this.getCommitDetail(repoFullName, token, sha);
      if (typeof detail.parentCount === 'number') {
        counts.set(sha, detail.parentCount);
      }
      if (detail.rateLimitedUntil) {
        return { counts, rateLimitedUntil: detail.rateLimitedUntil };
      }
    }
    return { counts };
  }

  /** `GET /repos/{repo}/commits/{sha}` — the only way to get a commit's line-change stats; the list endpoint never includes them. */
  async getCommitDetail(
    repoFullName: string,
    token: string,
    sha: string,
  ): Promise<GithubCommitDetail> {
    if (!token) {
      return {};
    }
    const url = `${this.baseUrl}/repos/${repoFullName}/commits/${sha}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });

    if (res.status === 403 || res.status === 429) {
      const resetAt = this.parseResetHeader(
        res.headers.get('x-ratelimit-reset'),
      );
      this.logger.warn(`GitHub rate-limited until ${resetAt.toISOString()}`);
      return { rateLimitedUntil: resetAt };
    }
    if (!res.ok) {
      this.logger.warn(`GitHub commit detail failed (${res.status}): ${url}`);
      return {};
    }

    const body = (await res.json()) as {
      commit?: { committer?: { date?: string } | null };
      stats?: { additions?: number; deletions?: number };
      files?: unknown[];
      parents?: unknown[];
    };
    const detail: GithubCommitDetail = {
      additions: body.stats?.additions,
      deletions: body.stats?.deletions,
      filesChanged: Array.isArray(body.files) ? body.files.length : undefined,
      committedAt: body.commit?.committer?.date,
      parentCount: Array.isArray(body.parents)
        ? body.parents.length
        : undefined,
    };

    // Same preemption as list pages: don't let the NEXT call blow past a hard 403.
    const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? NaN);
    if (!Number.isNaN(remaining) && remaining <= 1) {
      detail.rateLimitedUntil = this.parseResetHeader(
        res.headers.get('x-ratelimit-reset'),
      );
    }
    return detail;
  }

  /** `GET /repos/{repo}/pulls/{number}` — the only way to get a PR's line-change stats; the list endpoint never includes them. */
  async getPullRequestDetail(
    repoFullName: string,
    token: string,
    number: number | string,
  ): Promise<GithubPullDetail> {
    if (!token) {
      return {};
    }
    const url = `${this.baseUrl}/repos/${repoFullName}/pulls/${number}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });

    if (res.status === 403 || res.status === 429) {
      const resetAt = this.parseResetHeader(
        res.headers.get('x-ratelimit-reset'),
      );
      this.logger.warn(`GitHub rate-limited until ${resetAt.toISOString()}`);
      return { rateLimitedUntil: resetAt };
    }
    if (!res.ok) {
      this.logger.warn(`GitHub PR detail failed (${res.status}): ${url}`);
      return {};
    }

    const body = (await res.json()) as {
      additions?: number;
      deletions?: number;
      changed_files?: number;
      merged_by?: { login?: string } | null;
    };
    const detail: GithubPullDetail = {
      rateLimit: this.readRateLimit(res),
      additions: body.additions,
      deletions: body.deletions,
      changedFiles: body.changed_files,
      // Same response, no extra call — `merged_by` exists only here, not on
      // the list endpoint.
      mergedBy: body.merged_by?.login,
    };

    // Same preemption as list pages: don't let the NEXT call blow past a hard 403.
    const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? NaN);
    if (!Number.isNaN(remaining) && remaining <= 1) {
      detail.rateLimitedUntil = this.parseResetHeader(
        res.headers.get('x-ratelimit-reset'),
      );
    }
    return detail;
  }

  /**
   * `GET /repos/{repo}/pulls/{number}/commits` — the PR's commit subjects.
   *
   * Neither the PR list, the PR detail, nor the `pull_request` webhook payload
   * carries them, yet they are one of the three documented Jira-key sources
   * (api/README.md §6) — a PR whose key appears only in its commits is
   * otherwise a permanent orphan, dragging `linkage_coverage`.
   *
   * **Every page, not one** (§12 #51). This endpoint lists a PR's commits
   * OLDEST-first, so the single `per_page=100` request it used to make kept a
   * long-lived PR's first 100 commits and silently dropped every commit
   * pushed after them — on every re-poll. Now that this list is also the
   * branch-agnostic commit source (not only Jira-key evidence), that is a
   * collection loss, so it follows `Link: rel="next"` to the end.
   *
   * Bounded at 3 pages because GitHub hard-caps this endpoint at 250 commits:
   * a PR larger than that cannot be completed over REST at all, and says so
   * in the log by repo. (GraphQL has no such ceiling — `GithubGraphqlClient`.)
   * Pages beyond the first are reported as `followUpRequests`, which the
   * collector charges against the PR enrich budget.
   */
  async listPullRequestCommits(
    repoFullName: string,
    token: string,
    number: number | string,
  ): Promise<GithubPullCommits> {
    if (!token) {
      return { messages: [], failed: true };
    }

    const commits: GithubPullCommitRef[] = [];
    const messages: string[] = [];
    let rateLimit: GithubRateLimit | undefined;
    let page = 1;
    let requests = 0;
    let hasNext = true;
    // Everything fetched so far, whatever stopped the walk: a later page's
    // refusal must never discard the commits already in hand.
    const partial = (extra: Partial<GithubPullCommits>): GithubPullCommits => ({
      messages,
      commits,
      rateLimit,
      followUpRequests: Math.max(0, requests - 1),
      ...extra,
    });

    while (hasNext && page <= REST_PR_COMMIT_MAX_PAGES) {
      const url = `${this.baseUrl}/repos/${repoFullName}/pulls/${number}/commits?per_page=${REST_PR_COMMIT_PAGE_SIZE}&page=${page}`;
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
      requests++;

      if (res.status === 403 || res.status === 429) {
        const resetAt = this.parseResetHeader(
          res.headers.get('x-ratelimit-reset'),
        );
        this.logger.warn(`GitHub rate-limited until ${resetAt.toISOString()}`);
        return partial({ rateLimitedUntil: resetAt });
      }
      if (!res.ok) {
        this.logger.warn(`GitHub PR commits failed (${res.status}): ${url}`);
        return partial({ failed: true });
      }

      const body = (await res.json()) as {
        sha?: string;
        commit?: {
          message?: string;
          author?: { name?: string; email?: string; date?: string } | null;
          committer?: { date?: string } | null;
        };
        author?: { login?: string } | null;
      }[];
      const items = Array.isArray(body) ? body : [];
      rateLimit = this.readRateLimit(res) ?? rateLimit;
      messages.push(
        ...items
          .map((c) => c.commit?.message)
          .filter((m): m is string => typeof m === 'string' && m.length > 0),
      );
      // Same response, wider selection: the endpoint has always returned the
      // sha, author and dates alongside the message. Stats are absent here —
      // only `GET /commits/{sha}` carries them under REST — so these land
      // without LOC and are corrected by the commit-stats reconciler.
      commits.push(
        ...items
          .filter((c): c is typeof c & { sha: string } => Boolean(c.sha))
          .map((c) => ({
            sha: c.sha,
            message: c.commit?.message ?? '',
            authorLogin: c.author?.login,
            authorName: c.commit?.author?.name,
            authorEmail: c.commit?.author?.email,
            authoredAt: c.commit?.author?.date,
            committedAt: c.commit?.committer?.date,
          })),
      );

      // Same preemption as everywhere else: don't let the NEXT call hit a
      // hard 403. Stops paging too — the rest waits for the next reader.
      const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? NaN);
      if (!Number.isNaN(remaining) && remaining <= 1) {
        return partial({
          rateLimitedUntil: this.parseResetHeader(
            res.headers.get('x-ratelimit-reset'),
          ),
        });
      }
      hasNext = this.hasNextLink(res.headers.get('link'));
      page++;
    }

    if (hasNext || commits.length >= REST_PR_COMMIT_CEILING) {
      this.logger.warn(
        `${repoFullName} PR #${number}: commit list reached REST's ${REST_PR_COMMIT_CEILING}-commit ceiling — commits past it (the NEWEST, since REST lists oldest-first) cannot be collected over REST.`,
      );
    }
    return partial({});
  }

  /**
   * `GET /repos/{repo}/pulls/{number}/reviews` — the PR's submitted reviews.
   *
   * The only source for the whole Review Quality family (METRICS.md §3) and
   * for the pr_cycle_time sub-phases: neither the PR list nor the PR detail
   * carries reviews, and the pull_request webhook payload doesn't either.
   *
   * NOTE: this endpoint gives each review's state, author, timestamp and body
   * — but NOT its inline comment count. That needs
   * `GET /pulls/{n}/comments` (a further call), which is why `review_depth`
   * and `rubber_stamp_rate` stay unimplemented rather than being approximated
   * from the body (api/README.md §12).
   */
  async listPullRequestReviews(
    repoFullName: string,
    token: string,
    number: number | string,
  ): Promise<GithubPullReviews> {
    if (!token) {
      return { reviews: [] };
    }
    const url = `${this.baseUrl}/repos/${repoFullName}/pulls/${number}/reviews?per_page=100`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });

    if (res.status === 403 || res.status === 429) {
      const resetAt = this.parseResetHeader(
        res.headers.get('x-ratelimit-reset'),
      );
      this.logger.warn(`GitHub rate-limited until ${resetAt.toISOString()}`);
      return { reviews: [], rateLimitedUntil: resetAt };
    }
    if (!res.ok) {
      this.logger.warn(`GitHub PR reviews failed (${res.status}): ${url}`);
      // Flagged, not silent: "no reviews" is a reportable finding
      // (review_coverage, self_merge_rate), so a failed request must never
      // be persisted as one.
      return { reviews: [], failed: true };
    }

    const body = (await res.json()) as {
      id?: number | string;
      user?: { login?: string; type?: string } | null;
      state?: string;
      submitted_at?: string | null;
      body?: string | null;
    }[];

    const result: GithubPullReviews = {
      rateLimit: this.readRateLimit(res),
      reviews: (Array.isArray(body) ? body : [])
        .filter(
          (r) =>
            r.id !== undefined &&
            typeof r.state === 'string' &&
            // A PENDING review has never been submitted — it is the reviewer's
            // unsent draft, visible only to them, and counting it would credit
            // a review that nobody has actually received.
            r.state.toUpperCase() !== 'PENDING' &&
            typeof r.submitted_at === 'string',
        )
        .map((r) => ({
          externalId: String(r.id),
          reviewerLogin: r.user?.login,
          isBot: isBotAccount(r.user?.login, r.user?.type),
          state: (r.state as string).toLowerCase(),
          submittedAt: r.submitted_at as string,
          hasBody: typeof r.body === 'string' && r.body.trim().length > 0,
        })),
    };

    // Same preemption as everywhere else: don't let the NEXT call hit a hard 403.
    const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? NaN);
    if (!Number.isNaN(remaining) && remaining <= 1) {
      result.rateLimitedUntil = this.parseResetHeader(
        res.headers.get('x-ratelimit-reset'),
      );
    }
    return result;
  }

  /**
   * `GET /repos/{repo}/pulls/{number}/comments` — the PR's inline review
   * comments, each carrying the `pull_request_review_id` it belongs to.
   *
   * This is the only source of per-review comment counts, which
   * `review_depth` and `rubber_stamp_rate` need (METRICS.md §3). The reviews
   * endpoint returns a review's summary *body*, which is a different thing —
   * "approved with no summary note" is not "approved without reading the
   * diff", and reporting one as the other would accuse teams that approve
   * tersely.
   *
   * One page (100). GitHub's `Link` header tells us when more exist, and that
   * is reported as `truncated` rather than silently undercounting: the counts
   * then bound from below, which is still exact for "was it zero" and close
   * enough for a p50.
   */
  async listPullRequestReviewComments(
    repoFullName: string,
    token: string,
    number: number | string,
  ): Promise<GithubReviewComments> {
    const empty = {
      countByReviewId: new Map<string, number>(),
      truncated: false,
    };
    if (!token) {
      return empty;
    }
    const url = `${this.baseUrl}/repos/${repoFullName}/pulls/${number}/comments?per_page=100`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });

    if (res.status === 403 || res.status === 429) {
      const resetAt = this.parseResetHeader(
        res.headers.get('x-ratelimit-reset'),
      );
      this.logger.warn(`GitHub rate-limited until ${resetAt.toISOString()}`);
      return { ...empty, rateLimitedUntil: resetAt };
    }
    if (!res.ok) {
      this.logger.warn(`GitHub PR comments failed (${res.status}): ${url}`);
      // Unknown, not zero — a failed count must never become a rubber-stamp
      // finding against the reviewer.
      return { ...empty, failed: true };
    }

    const body = (await res.json()) as {
      pull_request_review_id?: number | string | null;
    }[];
    const countByReviewId = new Map<string, number>();
    for (const comment of Array.isArray(body) ? body : []) {
      if (comment.pull_request_review_id == null) {
        continue;
      }
      const key = String(comment.pull_request_review_id);
      countByReviewId.set(key, (countByReviewId.get(key) ?? 0) + 1);
    }

    const result: GithubReviewComments = {
      rateLimit: this.readRateLimit(res),
      countByReviewId,
      truncated: this.hasNextLink(res.headers.get('link')),
    };
    const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? NaN);
    if (!Number.isNaN(remaining) && remaining <= 1) {
      result.rateLimitedUntil = this.parseResetHeader(
        res.headers.get('x-ratelimit-reset'),
      );
    }
    return result;
  }

  /**
   * Every branch tip of a repo in ONE call (spec F7: `ehr`'s 1,474 refs in a
   * single unpaginated response). The audit sync diffs these against the tips
   * it stored last run — the only way to learn which ref a push moved, since
   * `git.push` audit events carry no ref (spec F2).
   */
  async listHeadRefs(
    repoFullName: string,
    token: string,
  ): Promise<GithubHeadRefs> {
    const res = await this.restGet(
      `${this.baseUrl}/repos/${repoFullName}/git/matching-refs/heads/`,
      token,
      [409],
    );
    if ('failure' in res) return res;
    if (res.response.status === 409) {
      // GitHub answers git-ref reads on an EMPTY repository with 409 "Git
      // Repository is empty." That is a valid state (no branches yet), not a
      // failure — treating it as one would block seeding forever.
      return { tips: new Map(), rateLimit: this.readRateLimit(res.response) };
    }
    const body = (await res.response.json()) as {
      ref?: string;
      object?: { sha?: string };
    }[];
    const tips = new Map<string, string>();
    for (const r of Array.isArray(body) ? body : []) {
      if (r.ref?.startsWith('refs/heads/') && r.object?.sha) {
        tips.set(r.ref.slice('refs/heads/'.length), r.object.sha);
      }
    }
    return { tips, rateLimit: this.readRateLimit(res.response) };
  }

  /** `GET /repos/{repo}` — the repo's GitHub id (ADR-0015). One core request per poll. */
  async getRepoIdentity(
    repoFullName: string,
    token: string,
  ): Promise<GithubRepoIdentity> {
    let res: Awaited<ReturnType<GithubClient['restGet']>>;
    try {
      res = await this.restGet(`${this.baseUrl}/repos/${repoFullName}`, token);
    } catch (err) {
      this.logger.warn(
        `GitHub repo identity request did not complete: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { failure: 'failed' };
    }
    if ('failure' in res) return res;
    const body = (await res.response.json()) as {
      id?: number;
      full_name?: string;
      archived?: boolean;
    };
    return {
      id: body.id != null ? String(body.id) : undefined,
      fullName: body.full_name ?? repoFullName,
      archived: body.archived === true,
      rateLimit: this.readRateLimit(res.response),
    };
  }

  async getDefaultBranch(
    repoFullName: string,
    token: string,
  ): Promise<GithubDefaultBranch> {
    const res = await this.restGet(
      `${this.baseUrl}/repos/${repoFullName}`,
      token,
    );
    if ('failure' in res) return res;
    const body = (await res.response.json()) as {
      id?: number;
      default_branch?: string;
      archived?: boolean;
      disabled?: boolean;
    };
    return {
      name: body.default_branch,
      id: body.id != null ? String(body.id) : undefined,
      archived: body.archived === true,
      disabled: body.disabled === true,
      rateLimit: this.readRateLimit(res.response),
    };
  }

  /**
   * `GET /repos/{repo}/compare/{base}...{head}`, consumed to the LAST page
   * (`Link rel="next"`, followed verbatim). Returns the commits reachable from
   * `head` and not from `base` — on a force-push (`status: diverged`) those are
   * exactly the new commits. GitHub caps a comparison at 250 commits; when it
   * returns fewer than `total_commits`, `truncated` says so rather than letting
   * a partial range pass for a complete one.
   *
   * All-or-nothing: any failed page yields `failure` with no commits, so the
   * caller retries the range instead of half-ingesting it.
   */
  async compareAll(
    repoFullName: string,
    token: string,
    base: string,
    head: string,
    maxPages = 10,
  ): Promise<GithubCompareResult> {
    const commits: GithubCompareCommit[] = [];
    let url: string | undefined =
      `${this.baseUrl}/repos/${repoFullName}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=100`;
    let pages = 0;
    let status: string | undefined;
    let totalCommits: number | undefined;
    let rateLimit: GithubRateLimit | undefined;

    while (url && pages < maxPages) {
      if (!isGithubApiUrl(url)) {
        return { commits: [], pages, truncated: false, failure: 'failed' };
      }
      const res = await this.restGet(url, token, [404]);
      if ('failure' in res) {
        return { commits: [], pages, truncated: false, ...res };
      }
      if (res.response.status === 404) {
        const notFound = (await res.response.json().catch(() => ({}))) as {
          message?: string;
        };
        return {
          commits: [],
          pages,
          truncated: false,
          failure: /no common ancestor/i.test(notFound.message ?? '')
            ? 'no_common_ancestor'
            : 'not_found',
        };
      }
      const body = (await res.response.json()) as {
        status?: string;
        total_commits?: number;
        commits?: {
          sha?: string;
          commit?: {
            message?: string;
            author?: { name?: string; email?: string; date?: string } | null;
            committer?: { date?: string } | null;
          };
          author?: { login?: string } | null;
          parents?: unknown[];
        }[];
      };
      pages++;
      status = body.status ?? status;
      totalCommits = body.total_commits ?? totalCommits;
      rateLimit = this.readRateLimit(res.response) ?? rateLimit;
      for (const c of body.commits ?? []) {
        if (!c.sha) continue;
        commits.push({
          sha: c.sha,
          message: c.commit?.message ?? '',
          authorLogin: c.author?.login,
          authorName: c.commit?.author?.name,
          authorEmail: c.commit?.author?.email,
          authoredAt: c.commit?.author?.date,
          committedAt: c.commit?.committer?.date,
          parentCount: Array.isArray(c.parents) ? c.parents.length : 0,
        });
      }
      url = nextLinkUrl(res.response.headers.get('link'));
    }

    const truncated =
      Boolean(url) ||
      (totalCommits !== undefined && commits.length < totalCommits);
    return { commits, status, totalCommits, pages, truncated, rateLimit };
  }

  /**
   * `GET /repos/{repo}/commits?sha={head}&since={since}`, consumed to the last
   * page (`Link rel="next"`, followed verbatim; capped at `maxPages`, then
   * flagged `truncated`). The fallback for a branch whose history shares no
   * ancestor with the base a Compare needs (an orphan branch, or a rewritten
   * history), where every comparison 404s. `since` bounds it (GitHub filters
   * on commit date), so an imported old history is not swept in wholesale.
   * All-or-nothing, like `compareAll`.
   */
  async listBranchCommits(
    repoFullName: string,
    token: string,
    head: string,
    since: Date,
    maxPages = 10,
  ): Promise<GithubCompareResult> {
    const commits: GithubCompareCommit[] = [];
    let url: string | undefined =
      `${this.baseUrl}/repos/${repoFullName}/commits?sha=${encodeURIComponent(head)}&since=${encodeURIComponent(since.toISOString())}&per_page=100`;
    let pages = 0;
    let rateLimit: GithubRateLimit | undefined;

    while (url && pages < maxPages) {
      if (!isGithubApiUrl(url)) {
        return { commits: [], pages, truncated: false, failure: 'failed' };
      }
      const res = await this.restGet(url, token);
      if ('failure' in res) {
        return { commits: [], pages, truncated: false, ...res };
      }
      const body = (await res.response.json()) as {
        sha?: string;
        commit?: {
          message?: string;
          author?: { name?: string; email?: string; date?: string } | null;
          committer?: { date?: string } | null;
        };
        author?: { login?: string } | null;
        parents?: unknown[];
      }[];
      pages++;
      rateLimit = this.readRateLimit(res.response) ?? rateLimit;
      for (const c of Array.isArray(body) ? body : []) {
        if (!c.sha) continue;
        commits.push({
          sha: c.sha,
          message: c.commit?.message ?? '',
          authorLogin: c.author?.login,
          authorName: c.commit?.author?.name,
          authorEmail: c.commit?.author?.email,
          authoredAt: c.commit?.author?.date,
          committedAt: c.commit?.committer?.date,
          parentCount: Array.isArray(c.parents) ? c.parents.length : 0,
        });
      }
      url = nextLinkUrl(res.response.headers.get('link'));
    }

    return {
      commits,
      status: 'unrelated_history',
      pages,
      truncated: Boolean(url),
      rateLimit,
    };
  }

  /**
   * One authenticated GET, with 403 split into rate-limit vs permission (spec F8).
   * `passStatuses` lets one caller receive a specific non-2xx response
   * (e.g. `listHeadRefs`'s 409 on an empty repo) instead of `failed`.
   */
  private async restGet(
    url: string,
    token: string,
    passStatuses: number[] = [],
  ): Promise<
    | { response: Response }
    | {
        failure: GithubCallFailure;
        resumeAt?: Date;
        rateLimit?: GithubRateLimit;
      }
  > {
    if (!token) {
      return { failure: 'forbidden' };
    }
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (response.status === 403 || response.status === 429) {
      if (classifyForbidden(response) === 'rate_limited') {
        const resumeAt = this.parseResetHeader(
          response.headers.get('x-ratelimit-reset'),
        );
        this.logger.warn(`GitHub rate-limited until ${resumeAt.toISOString()}`);
        return { failure: 'rate_limited', resumeAt };
      }
      this.logger.warn(`GitHub refused (403): ${redactUrl(url)}`);
      return { failure: 'forbidden' };
    }
    if (response.status === 404 && !passStatuses.includes(404)) {
      return { failure: 'not_found' };
    }
    if (passStatuses.includes(response.status)) {
      return { response };
    }
    if (!response.ok) {
      this.logger.warn(
        `GitHub request failed (${response.status}): ${redactUrl(url)}`,
      );
      return { failure: 'failed' };
    }
    return { response };
  }

  private async getPage<T>(url: string, token: string): Promise<GithubPage<T>> {
    if (!token) {
      return { items: [], hasNextPage: false };
    }
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });

    if (res.status === 403 || res.status === 429) {
      const resetAt = this.parseResetHeader(
        res.headers.get('x-ratelimit-reset'),
      );
      this.logger.warn(`GitHub rate-limited until ${resetAt.toISOString()}`);
      return { items: [], hasNextPage: false, rateLimitedUntil: resetAt };
    }
    if (!res.ok) {
      this.logger.warn(`GitHub request failed (${res.status}): ${url}`);
      return { items: [], hasNextPage: false, failed: true };
    }

    const items = (await res.json()) as T[];
    const hasNextPage = this.hasNextLink(res.headers.get('link'));
    const rateLimit = this.readRateLimit(res);

    // Preempt a hard 403 next call: stop after this (already-fetched) page
    // rather than spending the last request and getting nothing back for it.
    const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? NaN);
    if (!Number.isNaN(remaining) && remaining <= 1) {
      const resetAt = this.parseResetHeader(
        res.headers.get('x-ratelimit-reset'),
      );
      return {
        items,
        hasNextPage: false,
        rateLimitedUntil: resetAt,
        rateLimit,
      };
    }

    return { items, hasNextPage, rateLimit };
  }

  /** `X-RateLimit-*` off any response; absent when GitHub didn't send them. */
  private readRateLimit(res: {
    headers: { get(name: string): string | null };
  }): GithubRateLimit | undefined {
    const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? NaN);
    if (Number.isNaN(remaining)) {
      return undefined;
    }
    return {
      remaining,
      resetAt: this.parseResetHeader(res.headers.get('x-ratelimit-reset')),
    };
  }

  private parseResetHeader(value: string | null): Date {
    const seconds = Number(value ?? NaN);
    return Number.isNaN(seconds)
      ? new Date(Date.now() + 60_000)
      : new Date(seconds * 1000);
  }

  private hasNextLink(linkHeader: string | null): boolean {
    if (!linkHeader) {
      return false;
    }
    return linkHeader.split(',').some((part) => part.includes('rel="next"'));
  }
}
