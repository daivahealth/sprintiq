import {
  METRIC_BIT,
  ReconcileSprintInput,
  SprintItem,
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
      committers: new Map([['p-1', `acme/api@${SHA(1)}`]]),
      assignees: new Map([['p-1', 'ACT-1']]),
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
      collectedThrough: { 'acme/api': '2026-12-15T00:00:00Z' },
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
    },
    people: {
      committers: new Map([['p-1', `acme/api@${SHA(1)}`]]),
      assignees: new Map([['p-1', 'ACT-1']]),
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
          collectedThrough: {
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
        github: { commitsComplete: false },
        unverifiedCount: 1,
      }),
    );
    expect(codes(partial.items)).toContainEqual([
      'commit_unverifiable',
      `acme/api@${SHA(9)}`,
    ]);
    expect(partial.status).toBe('incomplete');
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
            ['p-1', `acme/api@${SHA(1)}`],
            ['p-2', `acme/api@${SHA(1)}`],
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
