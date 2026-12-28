import { GithubGraphqlClient } from './github-graphql.client';

function fakeResponse(opts: {
  ok?: boolean;
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}) {
  const headers = new Map(Object.entries(opts.headers ?? {}));
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    headers: { get: (key: string) => headers.get(key.toLowerCase()) ?? null },
    json: async () => opts.body ?? {},
  };
}

/** A healthy quota block, so tests don't trip the `remaining <= 1` preemption. */
const RATE_LIMIT = {
  cost: 1,
  remaining: 4999,
  resetAt: '2026-08-20T13:00:00.000Z',
};

function pullNode(over: Record<string, unknown> = {}) {
  return {
    number: 1,
    title: 'Add payments',
    state: 'MERGED',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-02T00:00:00.000Z',
    mergedAt: '2026-08-02T00:00:00.000Z',
    additions: 10,
    deletions: 5,
    changedFiles: 2,
    headRefName: 'feat/pay',
    baseRefName: 'main',
    author: { login: 'alice', __typename: 'User' },
    mergedBy: { login: 'bob' },
    commits: {
      pageInfo: { hasNextPage: false },
      nodes: [{ commit: { message: 'PAY-1 add gateway' } }],
    },
    reviews: { pageInfo: { hasNextPage: false }, nodes: [] },
    ...over,
  };
}

function pullsBody(nodes: unknown[], pageInfo = {}) {
  return {
    data: {
      rateLimit: RATE_LIMIT,
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: 'CUR1', ...pageInfo },
          nodes,
        },
      },
    },
  };
}

describe('GithubGraphqlClient', () => {
  let client: GithubGraphqlClient;

  beforeEach(() => {
    client = new GithubGraphqlClient();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reports its transport, so the collector can tell which cursors it wrote', () => {
    expect(client.mode).toBe('graphql');
  });

  // --------------------------------------------------------- partial errors

  it('treats a 200 carrying an errors[] path as failed, NOT as an empty repo', async () => {
    // The hazard ADR-0008 flags: GraphQL answers 200 with partial data, so a
    // nulled field is indistinguishable from a genuinely absent one. Reading
    // this as "no PRs" would conclude a backfill having collected nothing.
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: { rateLimit: RATE_LIMIT, repository: null },
          errors: [
            { message: 'Resource not accessible', path: ['repository'] },
          ],
        },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(page.failed).toBe(true);
    expect(page.hasNextPage).toBe(false);
    expect(page.items).toEqual([]);
  });

  it('treats an errored ANCESTOR path as failing the child it contains', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: { rateLimit: RATE_LIMIT, repository: { pullRequests: null } },
          errors: [
            { message: 'timeout', path: ['repository', 'pullRequests'] },
          ],
        },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(page.failed).toBe(true);
  });

  it('fails the whole response when an error carries no path to localise it to', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: { rateLimit: RATE_LIMIT, repository: { pullRequests: null } },
          errors: [{ message: 'Something went wrong' }],
        },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(page.failed).toBe(true);
  });

  // ------------------------------------------------------------ 502 fallback

  it('shrinks BOTH the outer page and the nested sizes on a 502', async () => {
    // The outer count is what actually costs: measured on a live repo,
    // first:100 nested:20 = 3.68s, first:100 nested:5 = 3.32s (~10% off), but
    // first:25 nested:20 = 1.21s (~67% off). An earlier version halved only
    // `nested`, so it retried at the same cost and gave up — which is how two
    // large repos sat permanently failing.
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 502 }))
      .mockResolvedValueOnce(fakeResponse({ body: pullsBody([pullNode()]) }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const page = await client.listPullRequestsPage(
      'acme/payments',
      'tok',
      { page: 1 },
      100,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(page.failed).toBeUndefined();
    expect(page.items).toHaveLength(1);

    const attempt1 = JSON.parse(fetchMock.mock.calls[0][1].body);
    const attempt2 = JSON.parse(fetchMock.mock.calls[1][1].body);
    // Outer page halved — the dimension that carries the cost.
    expect(attempt1.variables.first).toBe(100);
    expect(attempt2.variables.first).toBe(50);
    // Nested halved too — and still taken from the NEWEST end. `first:` here
    // was the #51 loss: GitHub lists PR commits oldest-first, so a halved
    // `first:` page dropped every commit pushed after the tenth.
    expect(attempt2.query).toContain('commits(last: 10)');
    expect(attempt2.query).not.toContain('commits(first:');
  });

  it('retries a 504 as too-expensive, not as a plain failure', async () => {
    // 504 is the latency ceiling ADR-0008 predicted; it arrived on a 25-PR
    // page with 20 nested commits and reviews.
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 504 }))
      .mockResolvedValueOnce(fakeResponse({ body: pullsBody([pullNode()]) }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(page.failed).toBeUndefined();
    expect(page.items).toHaveLength(1);
  });

  it('reports failure — never emptiness — when 502s persist to the minimum size', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(fakeResponse({ ok: false, status: 502 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(page.failed).toBe(true);
    expect(page.items).toEqual([]);
    // first 100->50->25->12->10 (floor), nested 20->10->5 (floor), then gives
    // up rather than looping forever. The loop ends when BOTH are at their
    // floor, so the count is driven by whichever takes longer to get there.
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  // ------------------------------------------------------------- rate limits

  it('maps the rateLimit field onto the page, and preempts at remaining <= 1', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: {
            rateLimit: {
              cost: 1,
              remaining: 1,
              resetAt: '2026-08-20T13:00:00.000Z',
            },
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: true, endCursor: 'CUR1' },
                nodes: [pullNode()],
              },
            },
          },
        },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(page.rateLimitedUntil).toEqual(new Date('2026-08-20T13:00:00.000Z'));
  });

  it('stops on a hard 403 without claiming the history is exhausted', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        ok: false,
        status: 403,
        headers: { 'x-ratelimit-reset': '1787000000' },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(page.rateLimitedUntil).toEqual(new Date(1787000000 * 1000));
    expect(page.failed).toBeUndefined();
  });

  it.each([
    ['Resource protected by organization SAML enforcement', {}, true],
    ['You have exceeded a secondary rate limit', {}, undefined],
    ['Forbidden', { 'x-ratelimit-remaining': '0' }, undefined],
    ['Forbidden', { 'retry-after': '60' }, undefined],
  ])(
    'tells a refused token from a rate limit: %s %j',
    async (text, headers, forbidden) => {
      global.fetch = jest.fn().mockResolvedValue({
        ...fakeResponse({ ok: false, status: 403, headers }),
        text: async () => text,
      }) as unknown as typeof fetch;

      const res = await client.query('tok', 'query { viewer { login } }', {});

      expect(res.forbidden).toBe(forbidden);
      // Collectors back off either way, exactly as before.
      expect(res.rateLimitedUntil).toBeInstanceOf(Date);
    },
  );

  // ------------------------------------------------------------- pagination

  it('returns the opaque endCursor so the walk can resume where it stopped', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: pullsBody([pullNode()], {
          hasNextPage: true,
          endCursor: 'Y3Vyc29yOnYyOpHOAA',
        }),
      }),
    ) as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(page.hasNextPage).toBe(true);
    expect(page.endCursor).toBe('Y3Vyc29yOnYyOpHOAA');
  });

  it('sends the cursor as `after` when resuming', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(fakeResponse({ body: pullsBody([]) }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 4,
      cursor: 'CUR3',
    });

    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.variables.after).toBe('CUR3');
  });

  // ------------------------------------------------------ shape parity (REST)

  it('normalises PR state to REST vocabulary so downstream consumers see one shape', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: pullsBody([
          pullNode({ state: 'MERGED' }),
          pullNode({ number: 2, state: 'OPEN', mergedAt: null }),
        ]),
      }),
    ) as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(page.items[0].state).toBe('closed');
    expect(page.items[0].merged_at).toBe('2026-08-02T00:00:00.000Z');
    expect(page.items[1].state).toBe('open');
    expect(page.items[1].merged_at).toBeNull();
    expect(page.items[0].user?.login).toBe('alice');
    expect(page.items[0].head?.ref).toBe('feat/pay');
  });

  it('preserves a null commit author login — §12 #22 recovers those from name/email', async () => {
    // GraphQL's `author.user.login` is null exactly where REST's verified-email
    // linkage is: defaulting it to a string would silently regress identity
    // resolution, which recovered 19.2% of commits on the reference tenant.
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: {
            rateLimit: RATE_LIMIT,
            repository: {
              defaultBranchRef: {
                target: {
                  history: {
                    pageInfo: { hasNextPage: false, endCursor: 'C1' },
                    nodes: [
                      {
                        oid: 'abc123',
                        message: 'PAY-2 fix rounding',
                        authoredDate: '2026-08-01T00:00:00.000Z',
                        committedDate: '2026-08-01T01:00:00.000Z',
                        additions: 4,
                        deletions: 2,
                        changedFilesIfAvailable: 1,
                        author: {
                          name: 'Carol',
                          email: 'carol@example.com',
                          user: null,
                        },
                        committer: {
                          name: 'Carol',
                          email: 'carol@example.com',
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listCommitsPage(
      'acme/payments',
      'tok',
      { page: 1 },
      '2026-01-01T00:00:00.000Z',
    );

    expect(page.items[0].author).toBeNull();
    expect(page.items[0].commit.author?.email).toBe('carol@example.com');
    // Distinct author/committer dates survive — a rebase moves one, not both.
    expect(page.items[0].commit.author?.date).toBe('2026-08-01T00:00:00.000Z');
    expect(page.items[0].commit.committer?.date).toBe(
      '2026-08-01T01:00:00.000Z',
    );
  });

  // ----------------------------------------------------------- bot + reviews

  it('classifies bots from __typename, the GraphQL replacement for user.type', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: pullsBody([
          pullNode({
            reviews: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: 'R1',
                  databaseId: 111,
                  state: 'APPROVED',
                  submittedAt: '2026-08-02T00:00:00.000Z',
                  body: 'lgtm',
                  author: { login: 'dependabot', __typename: 'Bot' },
                  comments: { totalCount: 0 },
                },
                {
                  id: 'R2',
                  databaseId: 222,
                  state: 'COMMENTED',
                  submittedAt: '2026-08-02T01:00:00.000Z',
                  body: '',
                  author: { login: 'alice', __typename: 'User' },
                  comments: { totalCount: 3 },
                },
              ],
            },
          }),
        ]),
      }),
    ) as unknown as typeof fetch;

    await client.listPullRequestsPage('acme/payments', 'tok', { page: 1 });
    const reviews = await client.listPullRequestReviews(
      'acme/payments',
      'tok',
      1,
    );

    expect(reviews.reviews.map((r) => [r.reviewerLogin, r.isBot])).toEqual([
      ['dependabot', true],
      ['alice', false],
    ]);
    expect(reviews.reviews[0].state).toBe('approved');
    expect(reviews.reviews[0].hasBody).toBe(true);
    expect(reviews.reviews[1].hasBody).toBe(false);
  });

  it('drops PENDING reviews — an unsent draft is not a review anyone received', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: pullsBody([
          pullNode({
            reviews: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: 'R1',
                  databaseId: 111,
                  state: 'PENDING',
                  submittedAt: null,
                  author: { login: 'alice', __typename: 'User' },
                  comments: { totalCount: 0 },
                },
              ],
            },
          }),
        ]),
      }),
    ) as unknown as typeof fetch;

    await client.listPullRequestsPage('acme/payments', 'tok', { page: 1 });
    const reviews = await client.listPullRequestReviews(
      'acme/payments',
      'tok',
      1,
    );

    expect(reviews.reviews).toEqual([]);
  });

  it('reads per-review comment counts from totalCount, retiring REST 4th call', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: pullsBody([
          pullNode({
            reviews: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: 'R1',
                  databaseId: 111,
                  state: 'CHANGES_REQUESTED',
                  submittedAt: '2026-08-02T00:00:00.000Z',
                  body: 'see notes',
                  author: { login: 'alice', __typename: 'User' },
                  comments: { totalCount: 7 },
                },
              ],
            },
          }),
        ]),
      }),
    ) as unknown as typeof fetch;

    await client.listPullRequestsPage('acme/payments', 'tok', { page: 1 });
    const comments = await client.listPullRequestReviewComments(
      'acme/payments',
      'tok',
      1,
    );

    expect(comments.countByReviewId.get('111')).toBe(7);
    // totalCount is exact however many review nodes came back.
    expect(comments.truncated).toBe(false);
  });

  it('flags truncation when the reviews connection has another page', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: pullsBody([
          pullNode({
            reviews: {
              pageInfo: { hasNextPage: true },
              nodes: [
                {
                  id: 'R1',
                  databaseId: 111,
                  state: 'APPROVED',
                  submittedAt: '2026-08-02T00:00:00.000Z',
                  body: 'ok',
                  author: { login: 'alice', __typename: 'User' },
                  comments: { totalCount: 1 },
                },
              ],
            },
          }),
        ]),
      }),
    ) as unknown as typeof fetch;

    await client.listPullRequestsPage('acme/payments', 'tok', { page: 1 });
    const comments = await client.listPullRequestReviewComments(
      'acme/payments',
      'tok',
      1,
    );

    expect(comments.truncated).toBe(true);
  });

  // -------------------------------------------------------------- prefetch

  it('serves the four per-PR calls from the page query, spending nothing extra', async () => {
    // This is the whole cost argument: one query, then four free reads.
    const fetchMock = jest
      .fn()
      .mockResolvedValue(fakeResponse({ body: pullsBody([pullNode()]) }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await client.listPullRequestsPage('acme/payments', 'tok', { page: 1 });
    const detail = await client.getPullRequestDetail('acme/payments', 'tok', 1);
    const commits = await client.listPullRequestCommits(
      'acme/payments',
      'tok',
      1,
    );
    const reviews = await client.listPullRequestReviews(
      'acme/payments',
      'tok',
      1,
    );
    const comments = await client.listPullRequestReviewComments(
      'acme/payments',
      'tok',
      1,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(detail.additions).toBe(10);
    expect(detail.mergedBy).toBe('bob');
    expect(commits.messages).toEqual(['PAY-1 add gateway']);
    expect(reviews.reviews).toEqual([]);
    expect(comments.countByReviewId.size).toBe(0);
  });

  it('refetches a PR the page never covered, instead of answering from nothing', async () => {
    // The reconcilers ask about arbitrary PRs. A cache miss must go to the
    // source, never return an empty-but-successful result.
    const fetchMock = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: {
            rateLimit: RATE_LIMIT,
            repository: { pullRequest: pullNode({ number: 99 }) },
          },
        },
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const detail = await client.getPullRequestDetail(
      'acme/payments',
      'tok',
      99,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(detail.changedFiles).toBe(2);
  });

  it('marks an unanswerable review lookup failed, never "merged unreviewed"', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(fakeResponse({ ok: false, status: 500 }));
    global.fetch = global.fetch as unknown as typeof fetch;

    const reviews = await client.listPullRequestReviews(
      'acme/payments',
      'tok',
      42,
    );

    expect(reviews.failed).toBe(true);
    expect(reviews.reviews).toEqual([]);
  });

  it('marks an unanswerable comment count failed, never zero', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        fakeResponse({ ok: false, status: 500 }),
      ) as unknown as typeof fetch;

    const comments = await client.listPullRequestReviewComments(
      'acme/payments',
      'tok',
      42,
    );

    // Zero would become a rubber-stamp finding against a reviewer who was
    // never actually checked.
    expect(comments.failed).toBe(true);
    expect(comments.countByReviewId.size).toBe(0);
  });

  it('marks unanswerable PR commit messages failed, so the reconciler retries', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        fakeResponse({ ok: false, status: 500 }),
      ) as unknown as typeof fetch;

    const commits = await client.listPullRequestCommits(
      'acme/payments',
      'tok',
      42,
    );

    expect(commits.failed).toBe(true);
  });

  it('serves commit stats from the commits page, no per-sha call', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: {
            rateLimit: RATE_LIMIT,
            repository: {
              defaultBranchRef: {
                target: {
                  history: {
                    pageInfo: { hasNextPage: false, endCursor: 'C1' },
                    nodes: [
                      {
                        oid: 'abc123',
                        message: 'fix',
                        authoredDate: '2026-08-01T00:00:00.000Z',
                        committedDate: '2026-08-01T01:00:00.000Z',
                        additions: 4,
                        deletions: 2,
                        changedFilesIfAvailable: 3,
                        author: { name: 'Carol', user: { login: 'carol' } },
                        committer: { name: 'Carol' },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    await client.listCommitsPage(
      'acme/payments',
      'tok',
      { page: 1 },
      '2026-01-01T00:00:00.000Z',
    );
    const detail = await client.getCommitDetail(
      'acme/payments',
      'tok',
      'abc123',
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(detail).toEqual({
      additions: 4,
      deletions: 2,
      filesChanged: 3,
      committedAt: '2026-08-01T01:00:00.000Z',
    });
  });

  // -------------------------------------------------------------- org sync

  it('lists org repos with archived/disabled flags intact', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: {
            rateLimit: RATE_LIMIT,
            organization: {
              repositories: {
                pageInfo: { hasNextPage: true, endCursor: 'R1' },
                nodes: [
                  {
                    databaseId: 11,
                    nameWithOwner: 'athmahealth/amb',
                    isArchived: false,
                    isDisabled: false,
                  },
                  {
                    databaseId: 12,
                    nameWithOwner: 'athmahealth/old',
                    isArchived: true,
                    isDisabled: false,
                  },
                ],
              },
            },
          },
        },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listOrgReposPage('athmahealth', 'tok', {
      page: 1,
    });

    expect(page.items).toEqual([
      {
        id: 11,
        full_name: 'athmahealth/amb',
        archived: false,
        disabled: false,
      },
      {
        id: 12,
        full_name: 'athmahealth/old',
        archived: true,
        disabled: false,
      },
    ]);
    expect(page.endCursor).toBe('R1');
  });

  it('fails an org listing refused by errors[] rather than shrinking the fleet', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: { rateLimit: RATE_LIMIT, organization: null },
          errors: [{ message: 'SAML enforcement', path: ['organization'] }],
        },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listOrgReposPage('athmahealth', 'tok', {
      page: 1,
    });

    expect(page.failed).toBe(true);
    expect(page.items).toEqual([]);
  });

  // --------------------------------------------- PR commit harvest (#51)

  /** A PR node whose nested commits are the NEWEST `returned` of `total`. */
  function truncatedPull(total: number, returned: number, number = 1) {
    const start = total - returned;
    return pullNode({
      number,
      commits: {
        totalCount: total,
        pageInfo: { hasPreviousPage: start > 0, startCursor: `i${start}` },
        nodes: Array.from({ length: returned }, (_, i) => ({
          commit: { oid: `c${start + i + 1}`, message: `m${start + i + 1}` },
        })),
      },
    });
  }

  /** Answers the per-PR follow-up (`last`/`before`) over `total` commits. */
  function followUpBody(total: number, variables: Record<string, unknown>) {
    const before =
      typeof variables.before === 'string'
        ? Number(variables.before.slice(1))
        : total;
    const start = Math.max(0, before - Number(variables.last));
    return {
      data: {
        rateLimit: RATE_LIMIT,
        repository: {
          pullRequest: {
            commits: {
              totalCount: total,
              pageInfo: {
                hasPreviousPage: start > 0,
                startCursor: `i${start}`,
              },
              nodes: Array.from({ length: before - start }, (_, i) => ({
                commit: {
                  oid: `c${start + i + 1}`,
                  message: `m${start + i + 1}`,
                },
              })),
            },
          },
        },
      },
    };
  }

  function harvestFetch(total: number, pageBody: unknown) {
    return jest.fn((_url: string, init: { body: string }) => {
      const { query, variables } = JSON.parse(init.body) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (query.includes('query PullCommits')) {
        return Promise.resolve(
          fakeResponse({ body: followUpBody(total, variables) }),
        );
      }
      return Promise.resolve(fakeResponse({ body: pageBody }));
    });
  }

  function sentBody(fetchMock: jest.Mock, call: number) {
    return JSON.parse(
      (fetchMock.mock.calls[call] as [string, { body: string }])[1].body,
    ) as { query: string; variables: Record<string, unknown> };
  }

  it('pages the older remainder of a truncated PR and counts the extra requests', async () => {
    // Guards: a PR whose totalCount exceeds the nested page being harvested
    // only partially, and the follow-up's cost going uncounted against the
    // enrich budget.
    const fetchMock = harvestFetch(14, pullsBody([truncatedPull(14, 10)]));
    global.fetch = fetchMock as unknown as typeof fetch;

    await client.listPullRequestsPage('athmahealth/namah-app', 'tok', {
      page: 1,
    });
    const commits = await client.listPullRequestCommits(
      'athmahealth/namah-app',
      'tok',
      1,
    );

    expect(commits.commits?.map((c) => c.sha)).toEqual(
      Array.from({ length: 14 }, (_, i) => `c${i + 1}`),
    );
    // Oldest-first overall, so the last entry is still the PR head (the
    // backfill service derives head_sha from it).
    expect(commits.messages).toHaveLength(14);
    expect(commits.followUpRequests).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentBody(fetchMock, 1).variables).toMatchObject({
      number: 1,
      before: 'i4',
    });
  });

  it('answers a repeat call from the completed list, without paging again', async () => {
    // Guards: a second caller (or a retry) re-spending the follow-up.
    const fetchMock = harvestFetch(14, pullsBody([truncatedPull(14, 10)]));
    global.fetch = fetchMock as unknown as typeof fetch;

    await client.listPullRequestsPage('acme/payments', 'tok', { page: 1 });
    await client.listPullRequestCommits('acme/payments', 'tok', 1);
    const again = await client.listPullRequestCommits(
      'acme/payments',
      'tok',
      1,
    );

    expect(again.commits).toHaveLength(14);
    expect(again.followUpRequests ?? 0).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not page, or charge, a PR that fits the nested page', async () => {
    // Guards: the follow-up firing for every PR and multiplying API cost.
    const fetchMock = harvestFetch(3, pullsBody([truncatedPull(3, 3)]));
    global.fetch = fetchMock as unknown as typeof fetch;

    await client.listPullRequestsPage('acme/payments', 'tok', { page: 1 });
    const commits = await client.listPullRequestCommits(
      'acme/payments',
      'tok',
      1,
    );

    expect(commits.commits).toHaveLength(3);
    expect(commits.followUpRequests ?? 0).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still takes the NEWEST commits when the complexity fallback shrinks nested to 5', async () => {
    // Guards: the fallback's halving amplifying the oldest-first loss — 80
    // page queries hit it in ~21h of logs, 109 PRs truncated at 10, 1 at 5.
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 502 }))
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 502 }))
      .mockResolvedValueOnce(fakeResponse({ body: pullsBody([]) }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await client.listPullRequestsPage('acme/payments', 'tok', { page: 1 });

    expect(sentBody(fetchMock, 2).query).toContain('commits(last: 5)');
  });

  it('caps the follow-up pages and logs the cap with the repo name', async () => {
    // Guards: an unbounded follow-up on a huge PR (pe_platform_pkg #1020 has
    // 422 commits) starving the sweep, and an ambiguous log line that names
    // only a PR number across ~200 repos.
    const warn = jest
      .spyOn(
        (client as unknown as { logger: { warn: (m: string) => void } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    const total = 2000;
    const fetchMock = harvestFetch(
      total,
      pullsBody([truncatedPull(total, 20, 1020)]),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    await client.listPullRequestsPage('athmahealth/pe_platform_pkg', 'tok', {
      page: 1,
    });
    const commits = await client.listPullRequestCommits(
      'athmahealth/pe_platform_pkg',
      'tok',
      1020,
    );

    // 1 page query + the capped follow-up pages, never more.
    expect(commits.followUpRequests).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.length - 1).toBe(commits.followUpRequests);
    expect(commits.followUpRequests).toBeLessThanOrEqual(5);
    // Newest-first means the cap costs the OLDEST commits, never the newest.
    const got = commits.commits?.map((c) => c.sha) ?? [];
    expect(got).toContain(`c${total}`);
    expect(new Set(got).size).toBe(got.length);
    expect(
      warn.mock.calls.some((args) =>
        String(args[0]).includes('athmahealth/pe_platform_pkg PR #1020'),
      ),
    ).toBe(true);
  });

  it('keeps the harvested commits but flags failed when the follow-up is refused', async () => {
    // Guards: a refused follow-up either discarding the newest commits
    // already in hand, or letting a reconciler stamp the PR as fully asked.
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        fakeResponse({ body: pullsBody([truncatedPull(14, 10)]) }),
      )
      .mockResolvedValue(fakeResponse({ ok: false, status: 500 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await client.listPullRequestsPage('acme/payments', 'tok', { page: 1 });
    const commits = await client.listPullRequestCommits(
      'acme/payments',
      'tok',
      1,
    );

    expect(commits.commits).toHaveLength(10);
    expect(commits.failed).toBe(true);
  });

  // ------------------------------------------------------------ blank token

  it('reads an empty repo (no default branch) as no commits, not as a failure', async () => {
    // Found live on four repos in the reference org: initialised, never
    // pushed to. Calling that `failed` badges a healthy connection as broken,
    // never completes its backfill, and leaves it permanently due.
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: {
            rateLimit: RATE_LIMIT,
            repository: { defaultBranchRef: null },
          },
        },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listCommitsPage(
      'acme/empty',
      'tok',
      { page: 1 },
      '2026-01-01T00:00:00.000Z',
    );

    expect(page.failed).toBeUndefined();
    expect(page.items).toEqual([]);
    expect(page.hasNextPage).toBe(false);
  });

  it('still fails when the repository itself could not be read', async () => {
    // The distinction the test above depends on: a null *repository* is a
    // refusal, only a null defaultBranchRef under a real repository is empty.
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: { data: { rateLimit: RATE_LIMIT, repository: null } },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listCommitsPage(
      'acme/gone',
      'tok',
      { page: 1 },
      '2026-01-01T00:00:00.000Z',
    );

    expect(page.failed).toBe(true);
  });

  it('reports an unreadable response body as failed instead of throwing', async () => {
    // Seen live as "Unexpected end of JSON input": the status line arrived,
    // the body was truncated. res.json() rejects, and an exception escapes
    // the clean/skipped/failed contract the collector is built on.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    }) as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(page.failed).toBe(true);
    expect(page.items).toEqual([]);
  });

  it('reports a dropped connection as failed instead of throwing', async () => {
    // Found against a live corporate egress path: fetch rejects rather than
    // returning a response. An exception escapes the collector's three-state
    // contract and aborts the tick before its cursors are persisted.
    global.fetch = jest
      .fn()
      .mockRejectedValue(
        new TypeError('terminated'),
      ) as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', 'tok', {
      page: 1,
    });

    expect(page.failed).toBe(true);
    expect(page.items).toEqual([]);
    expect(page.hasNextPage).toBe(false);
  });

  it('makes no request at all without a token', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const page = await client.listPullRequestsPage('acme/payments', '', {
      page: 1,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(page.items).toEqual([]);
    // Not `failed` — nothing was refused; there was simply nothing to ask with.
    expect(page.failed).toBeUndefined();
  });
  // ----------------------------------------------------------- parent counts

  it('carries parents.totalCount through the history walk and its prefetched detail', async () => {
    // A merge commit's stats are the diff against its first parent — the
    // merged branch's lines a second time — so the count must survive both
    // paths a commit can reach ingestion by (METRICS.md §0).
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: {
            rateLimit: RATE_LIMIT,
            repository: {
              defaultBranchRef: {
                target: {
                  history: {
                    pageInfo: { hasNextPage: false, endCursor: 'C1' },
                    nodes: [
                      {
                        oid: 'merge1',
                        message: 'Merge pull request #7 from acme/feature',
                        authoredDate: '2026-10-14T05:00:00.000Z',
                        committedDate: '2026-10-14T05:00:00.000Z',
                        additions: 300,
                        deletions: 0,
                        changedFilesIfAvailable: 4,
                        parents: { totalCount: 2 },
                        author: {
                          name: 'Bob',
                          email: 'bob@example.com',
                          user: { login: 'bob' },
                        },
                        committer: {
                          name: 'GitHub',
                          email: 'noreply@github.com',
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      }),
    ) as unknown as typeof fetch;

    const page = await client.listCommitsPage(
      'acme/payments',
      'tok',
      { page: 1 },
      '2026-10-01T00:00:00.000Z',
    );
    expect(page.items[0].parentCount).toBe(2);
    const detail = await client.getCommitDetail(
      'acme/payments',
      'tok',
      'merge1',
    );
    expect(detail.parentCount).toBe(2);
  });

  it('answers a batch of parent counts in one aliased query, omitting SHAs GitHub does not return', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      fakeResponse({
        body: {
          data: {
            rateLimit: RATE_LIMIT,
            repository: {
              c0: { oid: 'aaa111', parents: { totalCount: 1 } },
              c1: { oid: 'bbb222', parents: { totalCount: 2 } },
              c2: null,
            },
          },
        },
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const { counts } = await client.getCommitParentCounts(
      'acme/payments',
      'tok',
      ['aaa111', 'bbb222', 'ccc333'],
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([...counts.entries()]).toEqual([
      ['aaa111', 1],
      ['bbb222', 2],
    ]);
    const sent = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body,
    ) as { query: string };
    expect(sent.query).toContain('c2: object(oid: "ccc333")');
  });
});
