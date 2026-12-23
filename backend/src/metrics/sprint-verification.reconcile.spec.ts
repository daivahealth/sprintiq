import {
  METRIC_BIT,
  ReconcileSprintInput,
  SprintItem,
  doneBeforeWindow,
  linkGithubCommits,
  reconcileSprint,
} from './sprint-verification.reconcile';

const SHA = (n: number) => n.toString(16).padStart(40, '0');
const FROM = new Date('2026-12-01T00:00:00Z');
const TO = new Date('2026-12-15T00:00:00Z');

function input(
  over: Partial<{
    [K in keyof ReconcileSprintInput]: Partial<ReconcileSprintInput[K]>;
  }> = {},
): ReconcileSprintInput {
  const base: ReconcileSprintInput = {
    asOf: TO,
    window: { from: FROM, to: TO },
    sprintOpen: true,
    sprintKeys: new Set(['ACT-1', 'ACT-2']),
    sprintiq: {
      view: {
        committers: 1,
        assignees: 1,
        commits: 1,
        prsRaised: 1,
        prsReviewed: 1,
        avgHoursToFirstReview: 2,
      },
      commits: [
        {
          sha: SHA(1),
          repoFullName: 'acme/api',
          parentCount: 1,
          committedAt: new Date('2026-12-02T00:00:00Z'),
        },
      ],
      prs: [
        {
          repoFullName: 'acme/api',
          externalNumber: '5',
          state: 'merged',
          openedAt: new Date('2026-12-02T00:00:00Z'),
          firstReviewAt: new Date('2026-12-02T02:00:00Z'),
        },
      ],
      commitsComplete: true,
      committers: new Map([['p-1', [`acme/api@${SHA(1)}`]]]),
      assignees: new Map([['p-1', ['ACT-1']]]),
      firstSeenBranches: new Map(),
      issues: [{ key: 'ACT-1', type: 'subtask', assigneeLogin: 'acc-1' }],
    },
    github: {
      commits: [
        {
          sha: SHA(1),
          repoFullName: 'acme/api',
          message: 'work',
          parentCount: 1,
          committedAt: '2026-12-02T00:00:00Z',
          branches: ['ACT-1-login'],
          pullRequests: [],
        },
      ],
      prs: [
        {
          repoFullName: 'acme/api',
          number: '5',
          title: 'ACT-1 login',
          branch: 'feature',
          state: 'merged',
          openedAt: '2026-12-02T00:00:00Z',
          firstReviewAt: '2026-12-02T02:00:00Z',
        },
      ],
      commitsComplete: true,
      prsComplete: true,
      partlyRead: new Set<string>(),
      syncedThrough: { 'acme/api': '2026-12-15T00:00:00Z' },
    },
    jira: {
      issues: [
        {
          key: 'ACT-1',
          type: 'subtask',
          statusCategory: 'indeterminate',
          assigneeAccountId: 'acc-1',
        },
      ],
      complete: true,
      syncedThrough: '2026-12-15T00:00:00Z',
    },
    people: {
      committers: new Map([['p-1', [`acme/api@${SHA(1)}`]]]),
      assignees: new Map([['p-1', ['ACT-1']]]),
      unmappedCommitters: [],
      unmappedAssignees: [],
    },
    stored: {
      commitShas: new Set(),
      prs: new Map(),
      issues: new Map(),
      commitLookups: new Map(),
    },
    unverifiedCount: 0,
  };
  const out = { ...base } as Record<string, unknown>;
  for (const [k, v] of Object.entries(over)) {
    const b = (base as unknown as Record<string, unknown>)[k];
    out[k] =
      b && typeof b === 'object' && !(b instanceof Date) && !(b instanceof Set)
        ? { ...(b as object), ...(v as object) }
        : v;
  }
  return out as unknown as ReconcileSprintInput;
}

const codes = (items: SprintItem[]) =>
  items.map(([, code, ref]) => [code, ref]);

describe('linkGithubCommits', () => {
  const link = (
    c: Partial<{
      message: string;
      branches: string[];
      pullRequests: string[];
      parentCount: number;
    }>,
    recorded?: string[],
  ) => {
    const r = linkGithubCommits(
      {
        commits: [
          {
            sha: 's',
            message: 'work',
            branches: [],
            pullRequests: [],
            parentCount: 1,
            ...c,
          },
        ],
        prs: [{ repoFullName: 'acme/api', number: '5', branch: 'ACT-1-login' }],
      },
      new Set(['ACT-1', 'ACT-2']),
      new Map(recorded ? [['s', recorded]] : []),
    );
    return r.linked.size ? 'linked' : r.unclear.size ? 'unclear' : 'no';
  };

  it('goes by the branch SprintIQ first saw, not by every branch that holds the commit now', () => {
    // Pushed to a release branch, then swept into a sprint ticket's branch.
    const swept = {
      message: 'ACT-99 fix',
      branches: ['4.62.x', 'ACT-1-login'],
    };
    expect(link(swept, ['4.62.x'])).toBe('no');
    expect(link(swept, ['ACT-1-login'])).toBe('linked');
    // The branch it was pushed to has since been deleted.
    expect(link({ branches: ['main'] }, ['ACT-2-x'])).toBe('linked');
    expect(link({ message: 'ACT-1' }, ['ACT-99-x'])).toBe('no');
  });

  it('with no recorded branch, counts only what GitHub’s branches agree on', () => {
    expect(link({ message: 'ACT-1 fix', branches: ['main'] })).toBe('linked');
    expect(link({ branches: ['ACT-1-login'] })).toBe('linked');
    expect(link({ pullRequests: ['acme/api#5'] })).toBe('linked');
    // Its own message picks one of the branches it is on.
    const both = ['ACT-1-login', 'ACT-99-x', '4.62.x'];
    expect(link({ message: 'ACT-1 fix', branches: both })).toBe('linked');
    expect(link({ message: 'ACT-99 fix', branches: both })).toBe('no');
    // A merge's message names the branch it merged, deleted since.
    const merged = {
      message: 'Merge pull request #1 from acme/ACT-2-x',
      branches: ['4.62.x', 'ACT-99-x'],
    };
    expect(link({ ...merged, parentCount: 2 })).toBe('linked');
    expect(link(merged)).toBe('unclear');
    // Nothing says which came first.
    expect(link({ branches: both })).toBe('unclear');
    expect(link({ branches: ['main', 'ACT-1-login'] })).toBe('unclear');
    // Unclear between tickets that are not the sprint's: of no interest here.
    expect(link({ branches: ['ACT-98-x', 'ACT-99-x'] })).toBe('no');
  });
});

describe('doneBeforeWindow', () => {
  it('reads when the issue was finished, and never guesses from a missing resolution', () => {
    const done = { statusCategory: 'done' };
    expect(doneBeforeWindow(done, FROM)).toBe(false);
    expect(
      doneBeforeWindow(
        { ...done, categoryChangedAt: '2026-12-03T00:00:00Z' },
        FROM,
      ),
    ).toBe(false);
    expect(
      doneBeforeWindow(
        { ...done, categoryChangedAt: '2026-11-20T00:00:00Z' },
        FROM,
      ),
    ).toBe(true);
    expect(
      doneBeforeWindow(
        { statusCategory: 'new', categoryChangedAt: '2026-11-20T00:00:00Z' },
        FROM,
      ),
    ).toBe(false);
  });
});

describe('reconcileSprint', () => {
  it('reports a match when every record agrees', () => {
    const r = reconcileSprint(input());
    expect(r.status).toBe('match');
    expect(r.items).toEqual([]);
    expect(
      r.summary.metrics.every((m) => m.delta === 0 || m.delta === null),
    ).toBe(true);
  });

  it('separates never-collected, stored-but-not-linked and pending-sync commits', () => {
    const gh = input().github;
    const r = reconcileSprint(
      input({
        github: {
          commits: [
            ...gh.commits,
            // message-only link, SprintIQ holds the row but did not count it
            {
              ...gh.commits[0],
              sha: SHA(2),
              message: 'ACT-2 fix',
              branches: ['main'],
            },
            // never collected
            { ...gh.commits[0], sha: SHA(3) },
            // after the repo's collection watermark
            {
              ...gh.commits[0],
              sha: SHA(4),
              repoFullName: 'acme/web',
            },
          ],
          syncedThrough: {
            'acme/api': '2026-12-15T00:00:00Z',
            'acme/web': null,
          },
        },
        stored: { ...input().stored, commitShas: new Set([SHA(2)]) },
      }),
    );
    expect(codes(r.items)).toEqual(
      expect.arrayContaining([
        ['held_not_linked', `acme/api@${SHA(2)}`],
        ['not_collected', `acme/api@${SHA(3)}`],
        ['commit_pending_sync', `acme/web@${SHA(4)}`],
      ]),
    );
    expect(r.status).toBe('discrepancies');
    // Ranked: missing before mismatched before pending.
    expect(r.items[0][1]).toBe('not_collected');
  });

  it('calls a SprintIQ-only commit missing on GitHub only when the read was complete and the lookup says so', () => {
    const extra = {
      sha: SHA(9),
      repoFullName: 'acme/api',
      parentCount: 1,
      committedAt: new Date('2026-12-03T00:00:00Z'),
    };
    const sq = input().sprintiq;
    const notFound = reconcileSprint(
      input({
        sprintiq: { commits: [...sq.commits, extra] },
        stored: {
          ...input().stored,
          commitLookups: new Map([[SHA(9), 'not_found']]),
        },
      }),
    );
    expect(codes(notFound.items)).toContainEqual([
      'not_on_github',
      `acme/api@${SHA(9)}`,
    ]);
    const partial = reconcileSprint(
      input({
        sprintiq: { commits: [...sq.commits, extra] },
        github: { commitsComplete: false, partlyRead: new Set(['acme/api']) },
        unverifiedCount: 1,
      }),
    );
    expect(codes(partial.items)).toContainEqual([
      'commit_unverifiable',
      `acme/api@${SHA(9)}`,
    ]);
    expect(partial.status).toBe('incomplete');
    // A difference against a part of GitHub would read as missing work.
    expect(
      partial.summary.metrics.find((m) => m.metric === 'commits'),
    ).toMatchObject({ complete: false, delta: null });
  });

  it('treats a commit GitHub links through another branch as unverifiable, not an error', () => {
    const gh = input().github;
    const r = reconcileSprint(
      input({
        github: { commits: [{ ...gh.commits[0], branches: ['ACT-99-other'] }] },
      }),
    );
    expect(codes(r.items)).toEqual([['link_differs', `acme/api@${SHA(1)}`]]);
    expect(r.status).toBe('incomplete');
  });

  it('flags an uncollected merge against who committed, never the commit count', () => {
    const gh = input().github;
    const r = reconcileSprint(
      input({
        github: {
          commits: [
            ...gh.commits,
            { ...gh.commits[0], sha: SHA(2), parentCount: 2 },
          ],
        },
      }),
    );
    expect(r.items).toEqual([
      [METRIC_BIT.committers, 'not_collected', `acme/api@${SHA(2)}`],
    ]);
  });

  it('notes a stored commit whose ticket is unclear, and lists one never collected', () => {
    const gh = input().github;
    const unclear = {
      ...gh.commits[0],
      branches: ['4.62.x', 'ACT-1-login'],
    };
    const r = reconcileSprint(
      input({
        github: {
          commits: [
            ...gh.commits,
            { ...unclear, sha: SHA(2) },
            { ...unclear, sha: SHA(3) },
          ],
        },
        stored: { ...input().stored, commitShas: new Set([SHA(2)]) },
      }),
    );
    expect(codes(r.items)).toEqual([['link_differs', `acme/api@${SHA(3)}`]]);
    expect(r.summary.notes).toEqual({ commits_with_unclear_ticket: 1 });
    // Neither inflates GitHub's figure.
    expect(r.summary.metrics.find((m) => m.metric === 'commits')?.delta).toBe(
      0,
    );
  });

  it('flags merge status and commit time that differ', () => {
    const gh = input().github;
    const r = reconcileSprint(
      input({
        github: {
          commits: [
            {
              ...gh.commits[0],
              parentCount: 2,
              committedAt: '2026-12-02T01:00:00Z',
            },
          ],
        },
      }),
    );
    expect(r.items.map(([, code]) => code).sort()).toEqual([
      'committed_at_differs',
      'merge_status_differs',
    ]);
    const merge = r.items.find(([, c]) => c === 'merge_status_differs')!;
    expect(merge[0] & METRIC_BIT.committers).toBeTruthy();
    expect(merge[3]).toEqual({ parentCount: [1, 2] });
  });

  it('compares PR state, first review and links', () => {
    const gh = input().github;
    const r = reconcileSprint(
      input({
        github: {
          prs: [
            { ...gh.prs[0], state: 'closed', firstReviewAt: undefined },
            // linked on GitHub, not stored
            { ...gh.prs[0], number: '6' },
            // in the window but no sprint key now: title edited
          ],
        },
      }),
    );
    expect(codes(r.items)).toEqual(
      expect.arrayContaining([
        ['state_differs', 'acme/api#5'],
        ['review_not_on_github', 'acme/api#5'],
        ['pr_not_collected', 'acme/api#6'],
      ]),
    );
    const titled = reconcileSprint(
      input({ github: { prs: [{ ...gh.prs[0], title: 'Login' }] } }),
    );
    expect(codes(titled.items)).toContainEqual([
      'pr_title_or_branch_differs',
      'acme/api#5',
    ]);
  });

  it('notes Jira issues finished before the window instead of listing them', () => {
    const r = reconcileSprint(
      input({
        jira: {
          issues: [
            ...input().jira.issues,
            {
              key: 'ACT-7',
              type: 'bug',
              statusCategory: 'done',
              resolvedAt: '2026-11-20T00:00:00Z',
            },
            { key: 'ACT-8', type: 'bug', statusCategory: 'new' },
            { key: 'ACT-9', type: 'subtask', statusCategory: 'new' },
          ],
        },
        stored: {
          ...input().stored,
          issues: new Map([['ACT-9', { sprintExternalId: '41' }]]),
        },
      }),
    );
    expect(r.summary.notes).toEqual({ done_before_window: 1 });
    expect(codes(r.items)).toEqual(
      expect.arrayContaining([
        ['issue_not_collected', 'ACT-8'],
        ['carried_over_unlinked', 'ACT-9'],
      ]),
    );
  });

  it('shows current-only assignee differences on a closed sprint without judging them', () => {
    const r = reconcileSprint(
      input({
        sprintOpen: false,
        jira: {
          issues: [{ ...input().jira.issues[0], assigneeAccountId: 'acc-2' }],
        },
      }),
    );
    expect(codes(r.items)).toEqual([['assignee_differs', 'ACT-1']]);
    expect(r.status).toBe('match');
    const assignees = r.summary.metrics.find((m) => m.metric === 'assignees');
    expect(assignees).toMatchObject({ basis: 'current_only', delta: null });
  });

  it('compares people by key and reports unmapped identities apart, by evidence only', () => {
    const r = reconcileSprint(
      input({
        people: {
          committers: new Map([
            ['p-1', [`acme/api@${SHA(1)}`]],
            ['p-2', [`acme/api@${SHA(1)}`]],
          ]),
          assignees: new Map(),
          unmappedCommitters: [`acme/api@${SHA(1)}`],
          unmappedAssignees: ['jira:acc-9'],
        },
      }),
    );
    expect(codes(r.items)).toEqual(
      expect.arrayContaining([
        ['committer_missing', `acme/api@${SHA(1)}`],
        ['assignee_extra', 'ACT-1'],
        ['github_unmapped', `acme/api@${SHA(1)}`],
        ['jira_unmapped', 'jira:acc-9'],
      ]),
    );
    expect(r.summary.unmapped).toEqual({ github: 1, jira: 1 });
    // Person keys never reach a stored item.
    expect(JSON.stringify(r.items)).not.toContain('p-2');
  });

  describe('changes made since the last sync', () => {
    const stale = { 'acme/api': '2026-12-10T00:00:00Z' };
    const late = '2026-12-14T00:00:00Z';

    it('are pending, not discrepancies: commits, their author, PRs and reviews', () => {
      const { github, sprintiq } = input();
      const r = reconcileSprint(
        input({
          sprintiq: {
            prs: [{ ...sprintiq.prs[0], state: 'open', firstReviewAt: null }],
          },
          github: {
            syncedThrough: stale,
            commits: [
              ...github.commits,
              { ...github.commits[0], sha: SHA(9), committedAt: late },
            ],
            prs: [{ ...github.prs[0], endedAt: late, firstReviewAt: late }],
          },
          people: {
            committers: new Map([
              ['p-1', [`acme/api@${SHA(1)}`]],
              ['p-2', [`acme/api@${SHA(9)}`]],
            ]),
          },
        }),
      );
      expect(r.items.map(([, code]) => code).sort()).toEqual([
        'commit_pending_sync',
        'committer_pending_sync',
        'pr_change_pending',
        'pr_change_pending',
      ]);
      expect(r.status).toBe('match');
    });

    it('are pending for a reassigned Jira issue and the person it adds', () => {
      const r = reconcileSprint(
        input({
          jira: {
            issues: [
              {
                ...input().jira.issues[0],
                assigneeAccountId: 'acc-2',
                updatedAt: '2026-12-15T09:00:00Z',
              },
            ],
          },
          people: { assignees: new Map([['p-2', ['ACT-1']]]) },
        }),
      );
      expect(r.items.map(([, code]) => code).sort()).toEqual([
        'assignee_pending_sync',
        'assignee_pending_sync',
        'issue_pending_sync',
      ]);
      expect(r.status).toBe('match');
    });

    it('do not hide an older miss', () => {
      const { github } = input();
      const r = reconcileSprint(
        input({
          github: {
            syncedThrough: stale,
            commits: [...github.commits, { ...github.commits[0], sha: SHA(9) }],
          },
        }),
      );
      expect(codes(r.items)).toEqual([['not_collected', `acme/api@${SHA(9)}`]]);
    });
  });

  it('calls a person uncheckable when every commit that counts them is', () => {
    const r = reconcileSprint(
      input({
        github: { commits: [] },
        people: { committers: new Map() },
        stored: { commitLookups: new Map([[SHA(1), 'found']]) },
      }),
    );
    expect(r.items.map(([, code]) => code).sort()).toEqual([
      'committer_unverifiable',
      'not_on_live_branch',
    ]);
    expect(r.status).toBe('incomplete');
  });

  it('says a PR’s repository is no longer collected rather than "not on GitHub"', () => {
    const { sprintiq } = input();
    const r = reconcileSprint(
      input({
        sprintiq: {
          prs: [
            ...sprintiq.prs,
            { ...sprintiq.prs[0], repoFullName: 'acme/retired' },
          ],
        },
      }),
    );
    expect(codes(r.items)).toEqual([
      ['pr_repo_not_collected', 'acme/retired#5'],
    ]);
  });

  it('blames nothing on a stored-commit read that hit its limit', () => {
    const { github } = input();
    const r = reconcileSprint(
      input({
        sprintiq: { commitsComplete: false },
        github: {
          commits: [
            ...github.commits,
            {
              ...github.commits[0],
              sha: SHA(7),
              message: 'ACT-2 fix',
              branches: ['main'],
            },
          ],
        },
        stored: { commitShas: new Set([SHA(7)]) },
        unverifiedCount: 1,
      }),
    );
    expect(codes(r.items)).toEqual([
      ['commit_unverifiable', `acme/api@${SHA(7)}`],
    ]);
    expect(r.status).toBe('incomplete');
    const commits = r.summary.metrics.find((m) => m.metric === 'commits');
    expect(commits?.complete).toBe(false);
  });

  it('still judges repositories that were fully read when another was not', () => {
    const r = reconcileSprint(
      input({
        github: {
          commits: [],
          commitsComplete: false,
          partlyRead: new Set(['acme/web']),
        },
        stored: { commitLookups: new Map([[SHA(1), 'not_found']]) },
        unverifiedCount: 1,
      }),
    );
    expect(codes(r.items)).toContainEqual([
      'not_on_github',
      `acme/api@${SHA(1)}`,
    ]);
  });

  it('caps the stored items, most actionable first, and counts the rest', () => {
    const gh = input().github;
    const many = Array.from({ length: 12 }, (_, i) => ({
      ...gh.commits[0],
      sha: SHA(100 + i),
    }));
    const r = reconcileSprint(
      input({ github: { commits: [...gh.commits, ...many] }, itemCap: 5 }),
    );
    expect(r.items).toHaveLength(5);
    expect(r.itemsTruncated).toBe(7);
    expect(r.summary.codes.not_collected).toBe(12);
  });
});
