import {
  distinctPullRequests,
  prSprintKeys,
  prTiles,
  tileCommitLink,
  tileKeyReader,
  wasOpenDuring,
} from './sprint-commit-activity';
import { TicketLinkSource } from './developer-tickets';

const sprint = new Set(['ACT-1', 'ACT-2']);
const keys = (entries: [string, TicketLinkSource[]][]) =>
  new Map(entries.map(([k, s]) => [k, new Set(s)]));

describe('tileCommitLink (branch first, else message)', () => {
  it('links by branch when the branch names a sprint ticket', () => {
    expect(tileCommitLink(keys([['ACT-1', ['branch']]]), sprint)).toEqual({
      hits: ['ACT-1'],
      via: 'branch',
      setAsideByBranch: false,
    });
  });

  it('falls back to the message only when the branch names no ticket', () => {
    expect(tileCommitLink(keys([['ACT-2', ['message']]]), sprint)).toEqual({
      hits: ['ACT-2'],
      via: 'message',
      setAsideByBranch: false,
    });
  });

  it('sets aside a commit whose branch names another ticket', () => {
    expect(
      tileCommitLink(
        keys([
          ['ACT-9', ['branch']],
          ['ACT-1', ['message']],
        ]),
        sprint,
      ),
    ).toEqual({ hits: [], via: null, setAsideByBranch: true });
  });

  it('credits the branch when branch and message name the same ticket', () => {
    expect(
      tileCommitLink(keys([['ACT-1', ['branch', 'message']]]), sprint).via,
    ).toBe('branch');
  });
});

describe('prSprintKeys', () => {
  it('reads the title and the branch, never commit messages', () => {
    expect(
      prSprintKeys({ title: 'ACT-1 x', branch: 'ACT-2-y' }, sprint),
    ).toEqual(['ACT-1', 'ACT-2']);
    expect(prSprintKeys({ title: 'Refactor', branch: 'main' }, sprint)).toEqual(
      [],
    );
  });
});

describe('tileKeyReader', () => {
  it('accepts loosely written keys of the sprint’s projects only', () => {
    const read = tileKeyReader(sprint);
    expect(read('act-1-login')).toEqual(['ACT-1']);
    expect(read('ACT-2_fix')).toEqual(['ACT-2']);
    expect(read('feature/release-1-utf-8-oct-26')).toEqual([]);
    // Another ticket of the same project still counts as "names a ticket".
    expect(read('act-99-other')).toEqual(['ACT-99']);
    expect(read('NHC-4 strict keys of any project')).toEqual(['NHC-4']);
  });

  it('links a PR whose branch writes the key loosely', () => {
    expect(
      prSprintKeys({ title: 'Login', branch: 'act-1_login' }, sprint),
    ).toEqual(['ACT-1']);
  });
});

describe('distinctPullRequests', () => {
  const pr = (over: Record<string, unknown>) => ({
    repoId: '7001',
    repoFullName: 'org/api',
    externalNumber: '1',
    title: 'ACT-1',
    branch: 'b',
    state: 'merged',
    openedAt: new Date('2026-08-26T00:00:00.000Z'),
    firstReviewAt: null as Date | null,
    ...over,
  });

  it('keeps PRs of a repo recreated under the same name apart', () => {
    const out = distinctPullRequests([
      pr({}),
      pr({ repoId: '9001', openedAt: new Date('2026-08-28T00:00:00.000Z') }),
    ]);
    expect(out.prs).toHaveLength(2);
    expect(out.collapsed).toBe(0);
  });

  it('prefers the non-legacy copy and keeps the earliest first review', () => {
    const out = distinctPullRequests([
      pr({
        repoId: 'legacy:org/api',
        firstReviewAt: new Date('2026-08-26T02:00:00.000Z'),
      }),
      pr({ firstReviewAt: new Date('2026-08-26T05:00:00.000Z') }),
    ]);
    expect(out.prs).toEqual([
      expect.objectContaining({
        repoId: '7001',
        firstReviewAt: new Date('2026-08-26T02:00:00.000Z'),
      }),
    ]);
    expect(out.collapsed).toBe(1);
  });
});

describe('wasOpenDuring', () => {
  const from = new Date('2026-08-25T00:00:00.000Z');
  const to = new Date('2026-09-05T00:00:00.000Z');
  const open = {
    status: 'In Progress',
    statusCategory: 'indeterminate',
    resolvedAt: null,
  };
  const done = (resolvedAt: Date | null) => ({
    status: 'Done',
    statusCategory: 'done',
    resolvedAt,
  });

  it('without history: open now means open', () => {
    expect(wasOpenDuring(open, [], from, to)).toBe(true);
  });

  it('without history: done now counts only if resolved inside the window', () => {
    expect(wasOpenDuring(done(new Date('2026-08-26')), [], from, to)).toBe(
      true,
    );
    expect(wasOpenDuring(done(new Date('2026-08-01')), [], from, to)).toBe(
      false,
    );
    expect(wasOpenDuring(done(null), [], from, to)).toBe(false);
  });

  it('with history: done before the window and untouched since is not open', () => {
    expect(
      wasOpenDuring(
        done(new Date('2026-08-01')),
        [
          {
            fromCategory: 'indeterminate',
            toCategory: 'done',
            transitionedAt: new Date('2026-08-01'),
          },
        ],
        from,
        to,
      ),
    ).toBe(false);
  });

  it('with history: open at the window start is open', () => {
    expect(
      wasOpenDuring(
        done(new Date('2026-08-27')),
        [
          {
            fromCategory: 'indeterminate',
            toCategory: 'done',
            transitionedAt: new Date('2026-08-27'),
          },
        ],
        from,
        to,
      ),
    ).toBe(true);
  });

  it('with history: a category the catalog no longer knows reads as open', () => {
    expect(
      wasOpenDuring(
        done(null),
        [
          {
            fromCategory: null,
            toCategory: null,
            transitionedAt: new Date('2026-08-01'),
          },
        ],
        from,
        to,
      ),
    ).toBe(true);
  });
});

describe('prTiles', () => {
  it('splits raised PRs by state and waits only on open, unreviewed ones', () => {
    const asOf = new Date('2026-08-31T00:00:00.000Z');
    const base = {
      repoId: '1',
      repoFullName: 'o/r',
      title: '',
      branch: '',
      openedAt: new Date('2026-08-26T00:00:00.000Z'),
      firstReviewAt: null,
    };
    const tiles = prTiles(
      [
        { ...base, externalNumber: '1', state: 'open' },
        { ...base, externalNumber: '2', state: 'merged' },
        { ...base, externalNumber: '3', state: 'closed' },
        {
          ...base,
          externalNumber: '4',
          state: 'merged',
          firstReviewAt: new Date('2026-08-26T03:00:00.000Z'),
        },
      ],
      asOf,
    );
    expect(tiles).toEqual({
      prsRaised: 4,
      prsOpen: 1,
      prsMerged: 2,
      prsClosed: 1,
      prsReviewed: 1,
      avgHoursToFirstReview: 3,
      prsWaitingOver24h: 1,
    });
  });
});
