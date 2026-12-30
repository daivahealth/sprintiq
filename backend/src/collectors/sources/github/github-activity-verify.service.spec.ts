import {
  GithubActivityVerifyService,
  LOGIN_PATTERN,
  isAttributed,
  searchStamp,
} from './github-activity-verify.service';
import { GraphqlResult } from './github-graphql.client';

type Handler = (
  vars: Record<string, unknown>,
  query: string,
) => GraphqlResult<unknown>;

const ok = (data: unknown, remaining = 4000): GraphqlResult<unknown> => ({
  data,
  erroredPaths: new Set(),
  rateLimit: { remaining, resetAt: new Date('2026-10-28T12:00:00Z') },
});

const FROM = new Date('2026-10-01T00:00:00Z');
const TO = new Date('2026-10-28T00:00:00Z');

function commitNode(
  oid: string,
  committedDate: string,
  login: string | null,
  email = 'dev@example.com',
  extra: Record<string, unknown> = {},
) {
  return {
    oid,
    message: `msg ${oid}\nbody`,
    committedDate,
    authoredDate: committedDate,
    additions: 10,
    deletions: 2,
    parents: { totalCount: 1 },
    author: { name: 'Dev', email, user: login ? { login } : null },
    ...extra,
  };
}

type CheckpointRow = {
  organization: string;
  checkpointAt: Date | null;
  seededAt: Date | null;
};
type OrgRow = { key: string; organization: string; status?: string };

const DEFAULT_CHECKPOINTS: CheckpointRow[] = [
  {
    organization: 'acme',
    checkpointAt: new Date('2026-10-27T09:35:00Z'),
    seededAt: new Date('2026-09-01T00:00:00Z'),
  },
];
const DEFAULT_ORGS: OrgRow[] = [{ key: 'default', organization: 'acme' }];

function build(
  handlers: Record<string, Handler>,
  repos = ['acme/api'],
  checkpoints: CheckpointRow[] = DEFAULT_CHECKPOINTS,
  orgs: OrgRow[] = DEFAULT_ORGS,
) {
  const calls: { name: string; vars: Record<string, unknown> }[] = [];
  const gql = {
    query: jest.fn(
      async (_token: string, query: string, vars: Record<string, unknown>) => {
        const name = /query (\w+)/.exec(query)?.[1] ?? '';
        calls.push({ name, vars });
        const handler = handlers[name];
        if (!handler)
          return ok({ search: { issueCount: 0, nodes: [], pageInfo: {} } });
        return handler(vars, query);
      },
    ),
  };
  const prisma = {
    connection: {
      findMany: jest.fn(async () =>
        repos.map((repo, i) => ({
          id: `c${i}`,
          secretRef: 'ref',
          config: { repoFullName: repo },
          collectedThroughAt: i === 0 ? new Date('2026-10-27T00:00:00Z') : null,
        })),
      ),
    },
  };
  (prisma as Record<string, unknown>).githubAuditCheckpoint = {
    findMany: jest.fn(async () => checkpoints),
  };
  (prisma as Record<string, unknown>).tenantConfiguration = {
    findMany: jest.fn(async () =>
      orgs.map((o) => ({
        id: `cfg-${o.key}`,
        tenantId: 't1',
        key: o.key,
        status: o.status ?? 'active',
        values: { organization: o.organization },
        secretRefs: {},
        createdAt: new Date('2026-01-01T00:00:00Z'),
      })),
    ),
  };
  const secrets = { resolve: jest.fn(async () => 'tok') };
  const service = new GithubActivityVerifyService(
    prisma as never,
    secrets as never,
    gql as never,
  );
  return { service, calls };
}

const baseHandlers: Record<string, Handler> = {
  Users: () => ok({ u0: { id: 'U_dev', login: 'dev' } }),
  Contributed: () => ok({ user: { contributionsCollection: {} } }),
  Tips: () =>
    ok({
      repository: {
        refs: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              name: 'main',
              target: {
                __typename: 'Commit',
                committedDate: '2026-10-20T00:00:00Z',
              },
            },
            {
              name: 'feature/x',
              target: {
                __typename: 'Commit',
                committedDate: '2026-10-10T00:00:00Z',
              },
            },
            {
              name: 'stale',
              target: {
                __typename: 'Commit',
                committedDate: '2026-01-01T00:00:00Z',
              },
            },
          ],
        },
      },
    }),
};

describe('GithubActivityVerifyService.verify', () => {
  const input = {
    tenantId: 't1',
    logins: ['dev'],
    emails: ['Dev@Example.com'],
    from: FROM,
    to: TO,
    scope: 'active' as const,
    hintRepos: ['acme/api'],
  };

  it('reads every live branch whose tip is in range, skips stale ones, and applies the DB attribution rule', async () => {
    const { service, calls } = build({
      ...baseHandlers,
      Histories: (vars) => {
        const repository: Record<string, unknown> = {};
        let i = 0;
        while (`q${i}` in vars) {
          const branch = String(vars[`q${i}`]);
          const author = vars[`a${i}`] as { id?: string; emails?: string[] };
          const nodes =
            branch === 'refs/heads/feature/x' && author.id
              ? [commitNode('aaa', '2026-10-09T00:00:00Z', 'dev')]
              : branch === 'refs/heads/main' && author.emails
                ? [
                    // No account: matched by email.
                    commitNode(
                      'bbb',
                      '2026-10-05T00:00:00Z',
                      null,
                      'dev@example.com',
                    ),
                    // Same email, but GitHub resolved another account: not theirs.
                    commitNode(
                      'ccc',
                      '2026-10-05T00:00:00Z',
                      'someone-else',
                      'dev@example.com',
                    ),
                    // Outside the range by committer date.
                    commitNode(
                      'ddd',
                      '2026-09-20T00:00:00Z',
                      null,
                      'dev@example.com',
                    ),
                  ]
                : [];
          repository[`h${i}`] = {
            target: { history: { pageInfo: { hasNextPage: false }, nodes } },
          };
          i++;
        }
        return ok({ repository });
      },
    });

    const snap = await service.verify(input);

    expect(snap.commits.map((c) => c.sha).sort()).toEqual(['aaa', 'bbb']);
    expect(snap.commits.find((c) => c.sha === 'aaa')?.branches).toEqual([
      'feature/x',
    ]);
    expect(snap.coverage.branchesScanned).toBe(2);
    expect(snap.coverage.branchesSkippedInactive).toBe(1);
    expect(snap.unverified).toEqual([]);
    // Never asks the stale branch.
    const asked = calls
      .filter((c) => c.name === 'Histories')
      .flatMap((c) =>
        Object.entries(c.vars)
          .filter(([k]) => /^q\d+$/.test(k))
          .map(([, v]) => v),
      );
    expect(asked).not.toContain('refs/heads/stale');
  });

  it('reports a rate-limited run as unverified, never as an empty result', async () => {
    const { service } = build({
      ...baseHandlers,
      Tips: () => ({
        erroredPaths: new Set(),
        rateLimitedUntil: new Date('2026-10-28T13:00:00Z'),
      }),
    });

    const snap = await service.verify(input);

    expect(snap.commits).toEqual([]);
    expect(
      snap.unverified.some(
        (u) => u.kind === 'commits' && u.reason === 'rate_limited',
      ),
    ).toBe(true);
  });

  it('stops before the reserve instead of draining the token', async () => {
    const { service } = build({
      ...baseHandlers,
      Users: () => ok({ u0: { id: 'U_dev' } }, 10),
    });

    const snap = await service.verify(input);

    expect(snap.unverified.some((u) => u.reason === 'budget_reserved')).toBe(
      true,
    );
  });

  it('marks a repository GitHub cannot see as not_found', async () => {
    const { service } = build({
      ...baseHandlers,
      Tips: () => ok({ repository: null }),
    });

    const snap = await service.verify(input);

    expect(snap.unverified).toContainEqual(
      expect.objectContaining({
        kind: 'commits',
        repoFullName: 'acme/api',
        reason: 'not_found',
      }),
    );
  });

  it('collects PRs and in-range reviews, counting ones in uncollected repos separately', async () => {
    const { service } = build({
      ...baseHandlers,
      Histories: () => ok({ repository: {} }),
      PullCommits: () =>
        ok({
          repository: {
            p0: {
              commits: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    commit: commitNode(
                      'squashed',
                      '2026-10-03T00:00:00Z',
                      'dev',
                    ),
                  },
                ],
              },
            },
          },
        }),
      Search: (vars) => {
        const q = String(vars.q);
        if (q.includes('author:dev')) {
          return ok({
            search: {
              issueCount: 2,
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  __typename: 'PullRequest',
                  number: 7,
                  repository: { nameWithOwner: 'acme/api' },
                  title: 'T',
                  state: 'MERGED',
                  createdAt: '2026-10-02T00:00:00Z',
                  mergedAt: '2026-10-04T00:00:00Z',
                  additions: 5,
                  deletions: 1,
                  headRefName: 'feature/x',
                  author: { login: 'dev' },
                },
                {
                  __typename: 'PullRequest',
                  number: 3,
                  repository: { nameWithOwner: 'acme/elsewhere' },
                  title: 'U',
                  state: 'OPEN',
                  createdAt: '2026-10-02T00:00:00Z',
                  author: { login: 'dev' },
                },
              ],
            },
          });
        }
        return ok({
          search: {
            issueCount: 1,
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                __typename: 'PullRequest',
                number: 9,
                repository: { nameWithOwner: 'acme/api' },
                reviews: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      databaseId: 101,
                      state: 'APPROVED',
                      submittedAt: '2026-10-06T00:00:00Z',
                      author: { __typename: 'User', login: 'dev' },
                    },
                    {
                      databaseId: 102,
                      state: 'COMMENTED',
                      submittedAt: '2026-09-01T00:00:00Z',
                      author: { __typename: 'User', login: 'dev' },
                    },
                    {
                      databaseId: 103,
                      state: 'PENDING',
                      submittedAt: null,
                      author: { __typename: 'User', login: 'dev' },
                    },
                  ],
                },
              },
            ],
          },
        });
      },
    });

    const snap = await service.verify(input);

    expect(snap.pullRequests).toEqual([
      expect.objectContaining({
        repoFullName: 'acme/api',
        number: '7',
        state: 'merged',
      }),
    ]);
    expect(snap.coverage.pullRequestsOutsideCollectedRepos).toBe(1);
    expect(snap.reviews.map((r) => r.externalId)).toEqual(['101']);
    // A squash-merged PR's commits are found through the PR's own list.
    expect(snap.commits).toContainEqual(
      expect.objectContaining({
        sha: 'squashed',
        pullRequests: ['acme/api#7'],
      }),
    );
  });
});

describe('GithubActivityVerifyService — renamed repositories', () => {
  it('maps GitHub’s current name back to the collected one, and reports each repo’s sync watermark', async () => {
    const { service } = build(
      {
        ...baseHandlers,
        Histories: () => ok({ repository: {} }),
        PullCommits: () => ok({ repository: {} }),
        RepoNames: () =>
          ok({
            r0: { nameWithOwner: 'acme/api-v2' },
            r1: { nameWithOwner: 'Acme/Web' },
          }),
        Search: (vars) =>
          String(vars.q).includes('author:dev')
            ? ok({
                search: {
                  issueCount: 1,
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      __typename: 'PullRequest',
                      number: 7,
                      repository: { nameWithOwner: 'acme/api-v2' },
                      title: 'T',
                      state: 'OPEN',
                      createdAt: '2026-10-02T00:00:00Z',
                      author: { login: 'dev' },
                    },
                  ],
                },
              })
            : ok({ search: { issueCount: 0, pageInfo: {}, nodes: [] } }),
      },
      ['acme/api', 'acme/web'],
    );

    const snap = await service.verify({
      tenantId: 't1',
      logins: ['dev'],
      emails: [],
      from: FROM,
      to: TO,
      scope: 'active',
    });

    expect(snap.pullRequests).toEqual([
      expect.objectContaining({ repoFullName: 'acme/api', number: '7' }),
    ]);
    expect(snap.coverage.pullRequestsOutsideCollectedRepos).toBe(0);
    expect(snap.coverage.renamedRepos).toEqual([
      { collected: 'acme/api', current: 'acme/api-v2' },
      { collected: 'acme/web', current: 'Acme/Web' },
    ]);
    expect(snap.coverage.collectedThrough).toEqual({
      'acme/api': '2026-10-27T00:00:00.000Z',
      'acme/web': null,
    });
    expect(snap.coverage.branchCommitsCollectedThrough).toBe(
      '2026-10-27T09:35:00.000Z',
    );
  });
});

describe('GithubActivityVerifyService.lookupCommits', () => {
  it('separates found, not found and errored commits', async () => {
    const { service } = build({
      Lookup: () => ({
        ...ok({
          repository: {
            c0: {
              __typename: 'Commit',
              ...commitNode('aaa', '2026-10-09T00:00:00Z', 'dev'),
            },
            c1: null,
            c2: null,
          },
        }),
        erroredPaths: new Set(['repository.c2']),
      }),
    });

    const out = await service.lookupCommits('t1', [
      { repoFullName: 'acme/api', sha: 'aaa' },
      { repoFullName: 'acme/api', sha: 'bbb' },
      { repoFullName: 'acme/api', sha: 'ccc' },
    ]);

    expect(out.map((o) => [o.sha, o.status])).toEqual([
      ['aaa', 'found'],
      ['bbb', 'not_found'],
      ['ccc', 'unverified'],
    ]);
  });
});

describe('helpers', () => {
  it('isAttributed: a login outranks the email', () => {
    const logins = new Set(['dev']);
    const emails = new Set(['dev@example.com']);
    expect(isAttributed({ authorLogin: 'dev' }, logins, emails)).toBe(true);
    expect(
      isAttributed(
        { authorLogin: 'other', authorEmail: 'dev@example.com' },
        logins,
        emails,
      ),
    ).toBe(false);
    expect(
      isAttributed({ authorEmail: 'DEV@example.com' }, logins, emails),
    ).toBe(true);
  });

  it('accepts Enterprise Managed User logins and rejects search syntax', () => {
    expect(LOGIN_PATTERN.test('Rakesh-R_athma')).toBe(true);
    expect(LOGIN_PATTERN.test('dev')).toBe(true);
    expect(LOGIN_PATTERN.test('dev org:other')).toBe(false);
    expect(LOGIN_PATTERN.test('dev"')).toBe(false);
    expect(LOGIN_PATTERN.test('-dev')).toBe(false);
  });

  it('searchStamp drops milliseconds', () => {
    expect(searchStamp(new Date('2026-10-01T05:30:00.123Z'))).toBe(
      '2026-10-01T05:30:00Z',
    );
  });
});

describe('GithubActivityVerifyService branchCommitsCollectedThrough across organisations', () => {
  const seeded = new Date('2026-09-01T00:00:00Z');
  const run = async (checkpoints: CheckpointRow[], orgs: OrgRow[]) => {
    const { service } = build(baseHandlers, ['acme/api'], checkpoints, orgs);
    const snap = await service.verify({
      tenantId: 't1',
      logins: ['dev'],
      emails: [],
      from: FROM,
      to: TO,
      scope: 'active',
    });
    return snap.coverage.branchCommitsCollectedThrough;
  };
  const acme = { key: 'default', organization: 'acme' };

  it('takes the older checkpoint of two active, seeded organisations', async () => {
    expect(
      await run(
        [
          {
            organization: 'acme',
            checkpointAt: new Date('2026-10-27T09:35:00Z'),
            seededAt: seeded,
          },
          {
            organization: 'beta',
            checkpointAt: new Date('2026-10-20T00:00:00Z'),
            seededAt: seeded,
          },
        ],
        [acme, { key: 'beta', organization: 'beta' }],
      ),
    ).toBe('2026-10-20T00:00:00.000Z');
  });

  it('ignores a newly added organisation with no seed or checkpoint', async () => {
    expect(
      await run(
        [
          {
            organization: 'acme',
            checkpointAt: new Date('2026-10-27T09:35:00Z'),
            seededAt: seeded,
          },
          { organization: 'beta', checkpointAt: null, seededAt: null },
        ],
        [acme, { key: 'beta', organization: 'beta' }],
      ),
    ).toBe('2026-10-27T09:35:00.000Z');
  });

  it("ignores a disabled organisation's older row", async () => {
    expect(
      await run(
        [
          {
            organization: 'acme',
            checkpointAt: new Date('2026-10-27T09:35:00Z'),
            seededAt: seeded,
          },
          {
            organization: 'Beta',
            checkpointAt: new Date('2026-09-01T00:00:00Z'),
            seededAt: seeded,
          },
        ],
        [acme, { key: 'beta', organization: 'beta', status: 'disabled' }],
      ),
    ).toBe('2026-10-27T09:35:00.000Z');
  });
});

describe('GithubActivityVerifyService.verifySprint', () => {
  const tips: Handler = () =>
    ok({
      repository: {
        refs: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              name: 'ACT-1-login',
              target: {
                __typename: 'Commit',
                committedDate: '2026-10-20T00:00:00Z',
              },
            },
          ],
        },
      },
    });
  /** One repository's answer to the batched PR-list query (alias `r0`). */
  const pulls = (nodes: unknown[], endCursor?: string) =>
    ok({ r0: pullList(nodes, endCursor) });
  const pullList = (nodes: unknown[], endCursor?: string) => ({
    pullRequests: {
      pageInfo: { hasNextPage: Boolean(endCursor), endCursor },
      nodes,
    },
  });
  const noBranches: Handler = () =>
    ok({ repository: { refs: { pageInfo: {}, nodes: [] } } });
  const noCommits: Handler = (vars) => {
    const out: Record<string, unknown> = {};
    for (let i = 0; vars[`n${i}`]; i++) {
      out[`p${i}`] = { commits: { nodes: [] } };
    }
    return ok({ repository: out });
  };
  const sprint = { tenantId: 't1', from: FROM, to: TO };
  const pull = (number: number, createdAt: string, reviewedAt?: string) => ({
    __typename: 'PullRequest',
    number,
    repository: { nameWithOwner: 'acme/api' },
    title: `ACT-${number} change`,
    state: 'OPEN',
    createdAt,
    mergedAt: null,
    headRefName: `ACT-${number}-branch`,
    author: { login: 'dev' },
    reviews: { nodes: reviewedAt ? [{ submittedAt: reviewedAt }] : [] },
  });

  it('reads every author’s commits: the history query carries no author filter', async () => {
    let historyQuery = '';
    const { service } = build({
      Tips: tips,
      Histories: (_vars, query) => {
        historyQuery = query;
        return ok({
          repository: {
            h0: {
              target: {
                history: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    commitNode('a1', '2026-10-05T00:00:00Z', 'dev'),
                    commitNode('a2', '2026-10-06T00:00:00Z', 'someone-else'),
                  ],
                },
              },
            },
          },
        });
      },
      SprintPulls: () =>
        pulls([pull(7, '2026-10-02T00:00:00Z', '2026-10-02T05:00:00Z')]),
      PullCommits: () => ok({ repository: { p0: { commits: { nodes: [] } } } }),
    });

    const snap = await service.verifySprint({
      tenantId: 't1',
      from: FROM,
      to: TO,
    });

    expect(historyQuery).not.toContain('author:');
    expect(historyQuery).not.toContain('CommitAuthor');
    expect(snap.commits.map((c) => c.sha).sort()).toEqual(['a1', 'a2']);
    expect(snap.commits[0].branches).toEqual(['ACT-1-login']);
    expect(snap.pullRequests).toEqual([
      expect.objectContaining({
        repoFullName: 'acme/api',
        number: '7',
        branch: 'ACT-7-branch',
        state: 'open',
        firstReviewAt: '2026-10-02T05:00:00Z',
      }),
    ]);
    expect(snap.unverified).toEqual([]);
  });

  it('pages a repository’s PRs newest first and stops at the window’s start', async () => {
    const cursors: unknown[] = [];
    let asked = '';
    const { service } = build({
      Tips: noBranches,
      PullCommits: noCommits,
      SprintPulls: (vars, query) => {
        asked = query;
        cursors.push(vars.c0);
        // Every page claims another: only the dates may end the read.
        return vars.c0 === null
          ? pulls(
              [
                pull(9, '2026-10-29T00:00:00Z'), // opened after the window
                pull(8, '2026-10-20T00:00:00Z'),
              ],
              'page2',
            )
          : pulls(
              [
                pull(7, '2026-10-01T00:00:00Z'), // exactly at the start
                pull(6, '2026-09-30T23:59:59Z'), // before it
              ],
              'page3',
            );
      },
    });
    const snap = await service.verifySprint(sprint);
    expect(asked).toContain('orderBy: { field: CREATED_AT, direction: DESC }');
    expect(asked).not.toContain('search(');
    expect(cursors).toEqual([null, 'page2']);
    expect(snap.pullRequests.map((p) => p.number)).toEqual(['8', '7']);
    expect(snap.unverified).toEqual([]);
  });

  it('asks several repositories in one request and pages only the busy one', async () => {
    const asked: string[][] = [];
    const { service } = build(
      {
        Tips: noBranches,
        PullCommits: noCommits,
        SprintPulls: (vars) => {
          const names: string[] = [];
          const out: Record<string, unknown> = {};
          for (let i = 0; vars[`n${i}`]; i++) {
            const name = String(vars[`n${i}`]);
            names.push(name);
            const first = vars[`c${i}`] === null;
            out[`r${i}`] =
              name === 'busy'
                ? pullList(
                    [
                      {
                        ...pull(first ? 2 : 1, '2026-10-10T00:00:00Z'),
                        repository: { nameWithOwner: 'acme/busy' },
                      },
                    ],
                    first ? 'next' : undefined,
                  )
                : pullList([]);
          }
          asked.push(names);
          return ok(out);
        },
      },
      ['acme/api', 'acme/busy', 'acme/quiet'],
    );
    const snap = await service.verifySprint(sprint);
    expect(asked).toEqual([['api', 'busy', 'quiet'], ['busy']]);
    expect(
      snap.pullRequests.map((p) => `${p.repoFullName}#${p.number}`),
    ).toEqual(['acme/busy#2', 'acme/busy#1']);
    expect(snap.unverified).toEqual([]);
  });

  it('splits a batch GitHub cannot serve, and names only the repository that fails', async () => {
    const { service } = build(
      {
        Tips: noBranches,
        PullCommits: noCommits,
        SprintPulls: (vars) => {
          const names = [vars.n0, vars.n1, vars.n2].filter(Boolean);
          if (names.includes('bad')) {
            return { erroredPaths: new Set(), tooComplex: true };
          }
          return ok(
            Object.fromEntries(names.map((_, i) => [`r${i}`, pullList([])])),
          );
        },
      },
      ['acme/api', 'acme/bad', 'acme/web'],
    );
    const snap = await service.verifySprint(sprint);
    expect(snap.unverified).toEqual([
      expect.objectContaining({
        kind: 'pull_requests',
        repoFullName: 'acme/bad',
        reason: 'too_complex',
      }),
    ]);
  });

  it('never reads an errored or missing repository as having no PRs', async () => {
    const { service } = build(
      {
        Tips: noBranches,
        PullCommits: noCommits,
        SprintPulls: () => ({
          data: {
            r0: { pullRequests: { pageInfo: {}, nodes: [null] } },
            r1: null,
          },
          erroredPaths: new Set(['r0.pullRequests.nodes.0']),
        }),
      },
      ['acme/api', 'acme/gone'],
    );
    const snap = await service.verifySprint(sprint);
    expect(
      snap.unverified.map((u) => [u.kind, u.repoFullName, u.reason]),
    ).toEqual([
      ['pull_requests', 'acme/api', 'failed'],
      ['pull_requests', 'acme/gone', 'not_found'],
    ]);
  });

  it('files a renamed repository’s PRs under the name SprintIQ collects', async () => {
    const { service } = build({
      Tips: noBranches,
      PullCommits: noCommits,
      RepoNames: () => ok({ r0: { nameWithOwner: 'acme/api-new' } }),
      SprintPulls: () =>
        pulls([
          {
            ...pull(3, '2026-10-10T00:00:00Z'),
            repository: { nameWithOwner: 'acme/api-new' },
          },
        ]),
    });
    const snap = await service.verifySprint(sprint);
    expect(snap.pullRequests[0].repoFullName).toBe('acme/api');
  });

  it('repeats a call dropped in transit once, and reads the whole message', async () => {
    let calls = 0;
    const { service } = build({
      Tips: tips,
      SprintPulls: () => pulls([]),
      Histories: () => {
        calls += 1;
        return calls === 1
          ? { erroredPaths: new Set(), failed: true }
          : ok({
              repository: {
                h0: {
                  target: {
                    history: {
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        {
                          ...commitNode('a1', '2026-10-05T00:00:00Z', 'dev'),
                          message: 'Fix login\n\nACT-2',
                        },
                      ],
                    },
                  },
                },
              },
            });
      },
    });
    const snap = await service.verifySprint({
      tenantId: 't1',
      from: FROM,
      to: TO,
    });
    expect(calls).toBe(2);
    expect(snap.unverified).toEqual([]);
    expect(snap.commits[0].message).toBe('Fix login\n\nACT-2');
  });

  it('stops paging a branch once shared history accounts for all of it', async () => {
    const commit = (oid: string, parents: string[]) => ({
      ...commitNode(oid, '2026-10-05T00:00:00Z', 'dev'),
      parents: {
        totalCount: parents.length,
        nodes: parents.map((p) => ({ oid: p })),
      },
    });
    const asked: string[] = [];
    const page = (nodes: unknown[], totalCount: number, more: boolean) => ({
      target: {
        history: {
          totalCount,
          pageInfo: { hasNextPage: more, endCursor: 'next' },
          nodes,
        },
      },
    });
    const run = async (sideTotal: number) => {
      asked.length = 0;
      const { service } = build({
        Tips: () =>
          ok({
            repository: {
              refs: {
                pageInfo: { hasNextPage: false },
                nodes: ['main', 'side'].map((name) => ({ name, target: {} })),
              },
            },
          }),
        SprintPulls: () => pulls([]),
        Histories: (vars) => {
          const out: Record<string, unknown> = {};
          for (let i = 0; vars[`q${i}`]; i++) {
            const name = String(vars[`q${i}`]).replace('refs/heads/', '');
            const second = Boolean(vars[`c${i}`]);
            asked.push(`${name}${second ? ':2' : ''}`);
            out[`h${i}`] =
              name === 'main'
                ? page([commit('m2', ['m1']), commit('m1', ['old'])], 2, false)
                : second
                  ? page([commit('x', [])], sideTotal, false)
                  : page([commit('s1', ['m2'])], sideTotal, true);
          }
          return ok({ repository: out });
        },
      });
      const snap = await service.verifySprint({
        tenantId: 't1',
        from: FROM,
        to: TO,
      });
      return Object.fromEntries(
        snap.commits.map((c) => [c.sha, [...c.branches].sort()]),
      );
    };
    // s1 + m2 + m1 is everything GitHub counts on `side`.
    expect(await run(3)).toEqual({
      s1: ['side'],
      m2: ['main', 'side'],
      m1: ['main', 'side'],
    });
    expect(asked).toEqual(['main', 'side']);
    // One commit unaccounted for: the branch is read on.
    expect((await run(4)).x).toEqual(['side']);
    expect(asked).toContain('side:2');
  });

  it('waits out a short throttle and carries on, instead of giving up', async () => {
    let calls = 0;
    const { service } = build({
      Tips: () => {
        calls += 1;
        return calls === 1
          ? { erroredPaths: new Set(), rateLimitedUntil: new Date() }
          : ok({ repository: { refs: { pageInfo: {}, nodes: [] } } });
      },
      SprintPulls: () => pulls([]),
    });
    const snap = await service.verifySprint({
      tenantId: 't1',
      from: FROM,
      to: TO,
    });
    expect(calls).toBe(2);
    expect(snap.unverified).toEqual([]);
  });

  it('skips a PR’s commit list only when its head was read on its own branch', async () => {
    const asked: unknown[] = [];
    const { service } = build({
      Tips: tips,
      Histories: () =>
        ok({
          repository: {
            h0: {
              target: {
                history: {
                  pageInfo: { hasNextPage: false },
                  nodes: [commitNode('a1', '2026-10-05T00:00:00Z', 'dev')],
                },
              },
            },
          },
        }),
      SprintPulls: () =>
        pulls([
          {
            ...pull(1, '2026-10-02T00:00:00Z'),
            headRefName: 'ACT-1-login',
            headRefOid: 'a1',
          },
          // Same head commit, but on a branch that was not read.
          { ...pull(2, '2026-10-02T00:00:00Z'), headRefOid: 'a1' },
        ]),
      PullCommits: (vars, query) => {
        asked.push(vars.n0, vars.n1);
        expect(query).not.toContain('additions');
        return ok({ repository: { p0: { commits: { nodes: [] } } } });
      },
    });
    await service.verifySprint({ tenantId: 't1', from: FROM, to: TO });
    expect(asked).toEqual([2, undefined]);
  });

  it('reports a refused token as forbidden and keeps reading elsewhere', async () => {
    const { service } = build({
      Tips: () => ({
        erroredPaths: new Set(),
        rateLimitedUntil: new Date(),
        forbidden: true,
      }),
      SprintPulls: () => pulls([]),
    });
    const snap = await service.verifySprint({
      tenantId: 't1',
      from: FROM,
      to: TO,
    });
    expect(snap.unverified.length).toBeGreaterThan(0);
    expect(new Set(snap.unverified.map((u) => u.reason))).toEqual(
      new Set(['forbidden']),
    );
  });

  it('names its own time setting when it runs out of time', async () => {
    const { service } = build({ Tips: tips });
    const snap = await service.verifySprint({
      tenantId: 't1',
      from: FROM,
      to: TO,
      deadline: Date.now() - 1,
    });
    expect(snap.unverified[0].detail).toContain('SPRINT_VERIFY_TIME_BUDGET_MS');
  });

  it('reports a PR list it could not read instead of an empty answer', async () => {
    const { service } = build({
      Tips: () => ok({ repository: { refs: { pageInfo: {}, nodes: [] } } }),
      SprintPulls: () => ({
        erroredPaths: new Set(),
        failed: true,
      }),
    });

    const snap = await service.verifySprint({
      tenantId: 't1',
      from: FROM,
      to: TO,
    });

    expect(snap.unverified).toEqual([
      expect.objectContaining({ kind: 'pull_requests', reason: 'failed' }),
    ]);
  });
});
