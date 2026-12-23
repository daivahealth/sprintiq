import { CorrelationService } from '../correlation/correlation.service';
import { DeveloperIdentityService } from '../correlation/developer-identity.service';
import { TenantContextService } from '../common/tenancy/tenant-context.service';
import { PullRequest } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { CodeService } from '../modules/code/code.service';
import { PlanningService } from '../modules/planning/planning.service';
import { SprintHealthDetailService } from './sprint-health-detail.service';
import { ResolvedPerson } from './sprint-health-people';
import { SprintHealthPeopleService } from './sprint-health-people.service';

/** The sprint every test resolves '42' to, unless a test overrides the mock. */
function defaultSprint() {
  return {
    id: 'sprint-1',
    tenantId: 't1',
    connectionId: 'conn-1',
    externalId: '42',
    name: 'ACT Sprint 12',
    state: 'active',
    projectKey: 'ACT',
    startAt: new Date('2026-08-25T00:00:00.000Z'),
    endAt: new Date('2026-09-05T00:00:00.000Z'),
    goal: null,
    createdAt: new Date('2026-08-25T00:00:00.000Z'),
    updatedAt: new Date('2026-08-25T00:00:00.000Z'),
  };
}

/** 14 commits across exactly 2 authors, inside the sprint's elapsed window. */
function defaultCommits() {
  return Array.from({ length: 14 }, (_, i) => ({
    sha: `sha${i}`,
    repoFullName: 'org/act-api',
    repoId: '7001',
    message: `ACT-1 change ${i}`,
    authorLogin: i % 2 === 0 ? 'alice' : 'bob',
    authorEmail: null,
    additions: 3,
    deletions: 1,
    committedAt: new Date(`2026-08-${26 + (i % 5)}T00:00:00.000Z`),
    authoredAt: new Date(`2026-08-${26 + (i % 5)}T00:00:00.000Z`),
  }));
}

/**
 * 4 sprint items: three Sub-tasks and Bugs, each assigned to a different
 * person, and a Story whose assignee is not counted ("of N assigned" covers
 * Sub-tasks and Bugs only).
 */
function defaultItems() {
  return [
    {
      id: 'story-1',
      externalKey: 'ACT-1',
      type: 'subtask',
      projectKey: 'ACT',
      assigneeLogin: 'alice',
      assigneeName: 'Alice A',
    },
    {
      id: 'story-2',
      externalKey: 'ACT-2',
      type: 'bug',
      projectKey: 'ACT',
      assigneeLogin: 'bob',
      assigneeName: 'Bob B',
    },
    {
      id: 'story-3',
      externalKey: 'ACT-3',
      type: 'subtask',
      projectKey: 'ACT',
      assigneeLogin: 'carol',
      assigneeName: 'Carol C',
    },
    {
      id: 'story-4',
      externalKey: 'ACT-4',
      type: 'story',
      projectKey: 'ACT',
      assigneeLogin: 'dave',
      assigneeName: 'Dave D',
    },
  ];
}

/**
 * 2 PRs naming sprint tickets: one merged and reviewed, one still open and
 * unreviewed since well before the 24h waiting threshold (opened 2026-08-27,
 * "now" 2026-08-31).
 */
function defaultPrs() {
  return [
    {
      repoFullName: 'org/act-api',
      repoId: '7001',
      externalNumber: '1',
      title: 'ACT-1 add endpoint',
      branch: 'feature/endpoint',
      authorLogin: 'alice',
      state: 'merged',
      openedAt: new Date('2026-08-26T00:00:00.000Z'),
      firstReviewAt: new Date('2026-08-26T04:00:00.000Z'),
      mergedAt: new Date('2026-08-27T00:00:00.000Z'),
    },
    {
      repoFullName: 'org/act-api',
      repoId: '7001',
      externalNumber: '2',
      title: 'Login screen',
      branch: 'ACT-2-login',
      authorLogin: 'bob',
      state: 'open',
      openedAt: new Date('2026-08-27T00:00:00.000Z'),
      firstReviewAt: null,
      mergedAt: null,
    },
  ];
}

/** A People-list entry as `SprintHealthPeopleService.resolve` returns one. */
function listed(
  over: Partial<ResolvedPerson> & { id: string },
): ResolvedPerson {
  return {
    name: over.id,
    jiraAccountId: null,
    status: 'matched',
    accountKeys: [],
    jiraNames: [],
    developer: null,
    suppressed: null,
    suggestions: [],
    ...over,
  };
}

describe('SprintHealthDetailService.commitActivity', () => {
  let planning: jest.Mocked<PlanningService>;
  let code: jest.Mocked<CodeService>;
  let identities: jest.Mocked<DeveloperIdentityService>;
  let correlation: jest.Mocked<CorrelationService>;
  let tenantContext: jest.Mocked<TenantContextService>;
  let people: { resolve: jest.Mock };
  let prisma: {
    prReview: { findMany: jest.Mock };
    issueStatusHistory: { findMany: jest.Mock };
  };
  let service: SprintHealthDetailService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-31T00:00:00.000Z'));

    planning = {
      // The sprint exists only for tenant 't1' + externalId '42' — the same
      // point read a real `tenantId_externalId` unique lookup would give:
      // wrong id OR wrong tenant is the same "not found".
      findSprintByExternalId: jest.fn(
        async (tenantId: string, externalId: string) =>
          tenantId === 't1' && externalId === '42' ? defaultSprint() : null,
      ),
      listSprints: jest.fn().mockResolvedValue([]),
      listItemsForSprint: jest.fn().mockResolvedValue(defaultItems()),
      listCarriedOverInto: jest.fn().mockResolvedValue([]),
      findByKeys: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<PlanningService>;

    code = {
      listCommitsPage: jest
        .fn()
        .mockResolvedValue({ commits: defaultCommits(), truncated: false }),
      branchesForCommits: jest.fn().mockResolvedValue([]),
      listPullRequestsByRefs: jest.fn().mockResolvedValue([]),
      listPullRequestsOpenedIn: jest.fn().mockResolvedValue(defaultPrs()),
    } as unknown as jest.Mocked<CodeService>;

    identities = {
      attributionIndex: jest.fn().mockResolvedValue({
        byLogin: new Map<string, string>(),
        byEmail: new Map<string, string>(),
        displayNames: new Map<string, string>(),
        excluded: new Set<string>(),
      }),
      jiraAssigneeIndex: jest.fn().mockResolvedValue({
        byDeveloper: new Map(),
      }),
    } as unknown as jest.Mocked<DeveloperIdentityService>;

    correlation = {
      prRefsByStoryId: jest
        .fn()
        .mockResolvedValue(new Map([['story-1', ['7001#1']]])),
    } as unknown as jest.Mocked<CorrelationService>;

    tenantContext = {
      requireTenantId: jest.fn().mockReturnValue('t1'),
    } as unknown as jest.Mocked<TenantContextService>;

    // An empty People list: everyone counts, as before the list existed.
    people = { resolve: jest.fn().mockResolvedValue([]) };

    prisma = {
      prReview: { findMany: jest.fn().mockResolvedValue([]) },
      issueStatusHistory: { findMany: jest.fn().mockResolvedValue([]) },
    };

    service = new SprintHealthDetailService(
      tenantContext,
      prisma as unknown as PrismaService,
      planning,
      code,
      identities,
      correlation,
      people as unknown as SprintHealthPeopleService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns null for a sprint that does not exist', async () => {
    planning.listSprints.mockResolvedValue([]);
    expect(await service.commitActivity('999')).toBeNull();
  });

  it('counts committers against the assignees of the sprint Sub-tasks and Bugs', async () => {
    // 2 people committed; 3 people are assigned Sub-tasks or Bugs. Dave's
    // Story does not make him "assigned".
    const view = await service.commitActivity('42');
    expect(view).toMatchObject({
      committers: 2,
      assignees: 3,
      population: 'everyone',
      roster: null,
    });
  });

  // Bots and deprovisioned accounts stay out of `committers` — a head-count
  // read against a Jira-assignee denominator that can never contain either —
  // but their commits still land in the raw `commits` total. Dependabot
  // alone can otherwise land in the "N of M assigned" tile against a
  // denominator that never included it.
  it('excludes bots and deprovisioned accounts from the committer head-count, not from the commit total', async () => {
    const botCommit = {
      sha: 'sha-bot',
      repoFullName: 'org/act-api',
      repoId: '7001',
      message: 'ACT-2 bump lodash',
      authorLogin: 'dependabot[bot]',
      authorEmail: null,
      additions: 1,
      deletions: 0,
      committedAt: new Date('2026-08-26T00:00:00.000Z'),
      authoredAt: new Date('2026-08-26T00:00:00.000Z'),
    };
    const anonymizedCommit = {
      sha: 'sha-anon',
      repoFullName: 'org/act-api',
      repoId: '7001',
      message: 'ACT-3 fix',
      authorLogin: '1a824967e10493200d5a7ee2d91b87',
      authorEmail: null,
      additions: 1,
      deletions: 0,
      committedAt: new Date('2026-08-26T00:00:00.000Z'),
      authoredAt: new Date('2026-08-26T00:00:00.000Z'),
    };
    code.listCommitsPage.mockResolvedValue({
      commits: [
        ...defaultCommits(),
        botCommit,
        anonymizedCommit,
      ] as unknown as Awaited<
        ReturnType<CodeService['listCommitsPage']>
      >['commits'],
      truncated: false,
    });

    const view = await service.commitActivity('42');

    // Still only alice + bob — the bot and the deprovisioned account never
    // join the head-count.
    expect(view?.committers).toBe(2);
    // But their commits still count.
    expect(view?.commits).toBe(16);
  });

  it('windows commits to the sprint and averages over its elapsed days', async () => {
    // Sprint: 2026-08-25 → 2026-09-05, "now" 2026-08-31 → 7 elapsed days.
    const view = await service.commitActivity('42');
    expect(view?.commits).toBe(14);
    expect(view?.commitsPerDay).toBe(2);
  });

  // A sprint with no reviewed PR has no average. Reporting 0 would say
  // "reviewed instantly", the opposite of the truth.
  it('reports a null first-review average when nothing has been reviewed', async () => {
    code.listPullRequestsOpenedIn.mockResolvedValue([
      { ...defaultPrs()[1] },
    ] as unknown as PullRequest[]);
    const view = await service.commitActivity('42');
    expect(view?.avgHoursToFirstReview).toBeNull();
    expect(view?.prsReviewed).toBe(0);
  });

  it('counts only open PRs as waiting over 24h for a first review', async () => {
    code.listPullRequestsOpenedIn.mockResolvedValue([
      ...defaultPrs(),
      // Merged without a review: no longer waiting for anyone.
      {
        ...defaultPrs()[0],
        externalNumber: '9',
        firstReviewAt: null,
      },
    ] as unknown as PullRequest[]);
    const view = await service.commitActivity('42');
    expect(view?.prsWaitingOver24h).toBe(1);
  });

  // Git has no sprint field: a commit is this sprint's only when the branch it
  // was first seen on names one of the sprint's tickets — or, when that branch
  // names no ticket, its message does.
  describe('ticket linkage', () => {
    const commit = (sha: string, message: string, extra = {}) => ({
      sha,
      repoFullName: 'org/shared',
      repoId: '7002',
      message,
      authorLogin: 'alice',
      authorEmail: null,
      additions: 1,
      deletions: 0,
      committedAt: new Date('2026-08-26T00:00:00.000Z'),
      authoredAt: new Date('2026-08-26T00:00:00.000Z'),
      ...extra,
    });
    const page = (commits: ReturnType<typeof commit>[]) => ({
      commits: commits as unknown as Awaited<
        ReturnType<CodeService['listCommitsPage']>
      >['commits'],
      truncated: false,
    });
    const branch = (sha: string, name: string) => ({
      repoFullName: 'org/shared',
      repoId: '7002',
      branch: name,
      sha,
      firstSeenAt: new Date('2026-08-01T00:00:00.000Z'),
    });

    it('reads the whole window, not a repo list', async () => {
      await service.commitActivity('42');
      expect(code.listCommitsPage).toHaveBeenCalledWith('t1', {
        from: defaultSprint().startAt,
        to: new Date('2026-08-31T00:00:00.000Z'),
      });
    });

    it('counts commits linked to a sprint ticket and sorts the rest into disclosed buckets', async () => {
      code.listCommitsPage.mockResolvedValue(
        page([
          commit('a', 'ACT-1 add endpoint'), // message; its branch names none
          commit('b', 'tidy up'), // linked by its branch
          commit('c', 'ACT-99 backlog work'), // this project, not this sprint
          commit('d', 'PAY-7 another project'), // neither bucket
          commit('e', 'no ticket at all'),
          commit('f', 'UTF-8 handling'), // a key Jira does not know
          commit('g', 'Merge ACT-1', { parentCount: 2 }),
        ]),
      );
      code.branchesForCommits.mockResolvedValue([
        branch('a', 'develop'),
        branch('b', 'feature/ACT-2-login'),
      ]);
      planning.findByKeys.mockResolvedValue([
        { externalKey: 'ACT-99', projectKey: 'ACT' },
        { externalKey: 'PAY-7', projectKey: 'PAY' },
      ] as Awaited<ReturnType<PlanningService['findByKeys']>>);

      const view = await service.commitActivity('42', ['ACT']);

      expect(view?.commits).toBe(2);
      expect(view?.mergeCommitsExcluded).toBe(1);
      expect(view?.linkage).toEqual({
        sprintTickets: 4,
        linkedCommits: 2,
        linkedViaMessage: 1,
        setAsideByBranch: 0,
        otherTicketCommits: 1,
        noTicketCommits: 2,
        reposTouched: ['org/shared'],
        truncated: false,
      });
    });

    it('lets the branch decide when branch and message name different tickets', async () => {
      code.listCommitsPage.mockResolvedValue(
        page([
          // Message names a sprint ticket, branch names another one.
          commit('a', 'ACT-1 small fix'),
          // Branch names a sprint ticket, message names another one.
          commit('b', 'ACT-99 follow-up'),
        ]),
      );
      code.branchesForCommits.mockResolvedValue([
        branch('a', 'ACT-99-cleanup'),
        branch('b', 'ACT-2-login'),
      ]);

      const view = await service.commitActivity('42');

      expect(view?.commits).toBe(1);
      expect(view?.linkage).toMatchObject({
        linkedCommits: 1,
        linkedViaMessage: 0,
        setAsideByBranch: 1,
      });
    });

    it('reads a ticket from any copy of a commit before copies collapse', async () => {
      code.listCommitsPage.mockResolvedValue(
        page([
          commit('a', 'tidy up'),
          commit('a', 'tidy up', {
            repoFullName: 'org/shared-copy',
            repoId: '7003',
          }),
        ]),
      );
      code.branchesForCommits.mockResolvedValue([
        {
          repoFullName: 'org/shared-copy',
          repoId: '7003',
          branch: 'ACT-3-fix',
          sha: 'a',
          firstSeenAt: new Date('2026-08-01T00:00:00.000Z'),
        },
      ]);

      const view = await service.commitActivity('42');

      expect(view?.commits).toBe(1);
      expect(view?.linkage.linkedViaMessage).toBe(0);
    });

    it('does not link a commit through a sprint ticket’s branch it only reached later', async () => {
      // Pushed to the release branch first; the sprint ticket's branch was cut
      // from it afterwards and so carries the commit too.
      code.listCommitsPage.mockResolvedValue(page([commit('a', 'hotfix')]));
      code.branchesForCommits.mockResolvedValue([
        branch('a', '4.61.x'),
        {
          ...branch('a', '4.61.x-ACT-1-x'),
          firstSeenAt: new Date('2026-08-05T00:00:00.000Z'),
        },
      ]);

      const view = await service.commitActivity('42');

      expect(view?.linkage.linkedCommits).toBe(0);
    });

    it('raises every PR opened in the window whose title or branch names a sprint ticket, in any state', async () => {
      code.listPullRequestsOpenedIn.mockResolvedValue([
        ...defaultPrs(),
        {
          ...defaultPrs()[0],
          externalNumber: '3',
          title: 'Abandoned ACT-3 spike',
          branch: 'spike',
          state: 'closed',
          firstReviewAt: null,
        },
        // Names only a ticket outside the sprint.
        {
          ...defaultPrs()[0],
          externalNumber: '4',
          title: 'ACT-99 backlog',
          branch: 'ACT-99',
        },
        // Linked only through a commit message: not counted.
        {
          ...defaultPrs()[0],
          externalNumber: '5',
          title: 'Refactor',
          branch: 'refactor',
          commitMessages: ['ACT-1 part'],
        },
      ] as unknown as PullRequest[]);

      const view = await service.commitActivity('42');

      expect(code.listPullRequestsOpenedIn).toHaveBeenCalledWith(
        't1',
        defaultSprint().startAt,
        new Date('2026-08-31T00:00:00.000Z'),
      );
      expect(view).toMatchObject({
        prsRaised: 3,
        prsOpen: 1,
        prsMerged: 1,
        prsClosed: 1,
        prsReviewed: 1,
        avgHoursToFirstReview: 4,
      });
    });

    it('folds a PR stored under both its legacy and numeric repo id into one', async () => {
      code.listPullRequestsOpenedIn.mockResolvedValue([
        {
          ...defaultPrs()[0],
          repoId: 'legacy:org/act-api',
          firstReviewAt: null,
        },
        defaultPrs()[0],
      ] as unknown as PullRequest[]);

      const view = await service.commitActivity('42');

      expect(view).toMatchObject({
        prsRaised: 1,
        prsReviewed: 1,
        prCopiesCollapsed: 1,
      });
    });

    it('reports a truncated window read', async () => {
      code.listCommitsPage.mockResolvedValue({
        ...page([commit('a', 'ACT-1')]),
        truncated: true,
      });
      const view = await service.commitActivity('42');
      expect(view?.linkage.truncated).toBe(true);
    });
  });

  describe('carried-over issues', () => {
    const carried = (over: Record<string, unknown>) => ({
      id: 'old-1',
      externalKey: 'ACT-50',
      type: 'subtask',
      projectKey: 'ACT',
      sprintExternalId: '41',
      status: 'In Progress',
      statusCategory: 'indeterminate',
      resolvedAt: null,
      assigneeLogin: 'erin',
      assigneeName: 'Erin E',
      ...over,
    });

    it('counts the assignee of a carried-over issue open during the window', async () => {
      planning.listCarriedOverInto.mockResolvedValue([carried({})] as never);

      const view = await service.commitActivity('42');

      expect(planning.listCarriedOverInto).toHaveBeenCalledWith('t1', '42', [
        'ACT-1',
        'ACT-2',
        'ACT-3',
        'ACT-4',
      ]);
      expect(view).toMatchObject({ assignees: 4, carriedOverAssigned: 1 });
    });

    it('leaves out carried-over issues done before the window, of other types, or of other projects', async () => {
      planning.listCarriedOverInto.mockResolvedValue([
        carried({
          externalKey: 'ACT-51',
          status: 'Done',
          statusCategory: 'done',
          resolvedAt: new Date('2026-08-10T00:00:00.000Z'),
        }),
        carried({ externalKey: 'ACT-52', type: 'story' }),
        carried({ externalKey: 'PAY-53', projectKey: 'PAY' }),
      ] as never);

      const view = await service.commitActivity('42', ['ACT']);

      expect(view).toMatchObject({ assignees: 3, carriedOverAssigned: 0 });
    });

    it('reads recorded transitions to tell whether a carried-over issue was open', async () => {
      planning.listCarriedOverInto.mockResolvedValue([
        // Done now, but reopened during the window and closed again.
        carried({
          status: 'Done',
          statusCategory: 'done',
          resolvedAt: new Date('2026-08-28T00:00:00.000Z'),
        }),
      ] as never);
      prisma.issueStatusHistory.findMany.mockResolvedValue([
        {
          externalKey: 'ACT-50',
          fromCategory: 'indeterminate',
          toCategory: 'done',
          transitionedAt: new Date('2026-08-10T00:00:00.000Z'),
        },
        {
          externalKey: 'ACT-50',
          fromCategory: 'done',
          toCategory: 'indeterminate',
          transitionedAt: new Date('2026-08-27T00:00:00.000Z'),
        },
        {
          externalKey: 'ACT-50',
          fromCategory: 'indeterminate',
          toCategory: 'done',
          transitionedAt: new Date('2026-08-28T00:00:00.000Z'),
        },
      ]);

      const view = await service.commitActivity('42');

      expect(prisma.issueStatusHistory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ tenantId: 't1' }),
        }),
      );
      expect(view?.carriedOverAssigned).toBe(1);
    });
  });

  // ADR-0014 amendment 2026-12-21: while the People list has entries, only
  // listed people count on either side; the response carries counts only.
  describe('People list', () => {
    beforeEach(() => {
      identities.attributionIndex.mockResolvedValue({
        byLogin: new Map([
          ['alice', 'dev-alice'],
          ['bob', 'dev-bob'],
        ]),
        byEmail: new Map(),
        displayNames: new Map(),
        excluded: new Set(),
      } as never);
    });

    it('counts only listed people, by Jira account or bridged developer', async () => {
      people.resolve.mockResolvedValue([
        // Settled by Jira account; committed as dev-alice.
        listed({
          id: 'p-alice',
          accountKeys: ['login:alice'],
          developer: 'dev-alice',
        }),
        // Settled, but known to Jira only: can never be a committer.
        listed({ id: 'p-carol', accountKeys: ['login:carol'] }),
        // A gap: no settled Jira account — never counted, never zero.
        listed({ id: 'p-zed', status: 'unmatched' }),
        // Suppressed: counted, never named.
        listed({
          id: 'p-bot',
          accountKeys: ['login:bot'],
          developer: 'dev-bot',
          suppressed: 'bot',
        }),
      ]);

      const view = await service.commitActivity('42');

      expect(view).toMatchObject({
        committers: 1, // alice; bob is off the list
        assignees: 2, // alice + carol; bob is off the list
        population: 'people_list',
        roster: {
          listed: 4,
          counted: 2,
          gaps: 1,
          suppressed: 1,
          withoutGithub: 1,
          committersOffList: 1,
          assigneesOffList: 1,
        },
      });
      // Counts only: nothing in the response names a listed person.
      expect(JSON.stringify(view)).not.toMatch(/p-alice|Alice A|p-carol/);
    });

    it('matches an assignee through the developer it bridges to', async () => {
      identities.jiraAssigneeIndex.mockResolvedValue({
        byDeveloper: new Map([
          ['dev-bob', { logins: ['bob'], names: ['Bob B'] }],
        ]),
      } as never);
      people.resolve.mockResolvedValue([
        listed({ id: 'p-bob', developer: 'dev-bob' }),
      ]);

      const view = await service.commitActivity('42');

      expect(view).toMatchObject({ committers: 1, assignees: 1 });
    });
  });

  // Isolation is tested, not assumed. Every read on this service resolves its
  // tenant from the request context and passes it down; none takes one from
  // the caller, so a sprint id alone can never reach another tenant's data.
  it('scopes every query by the tenant from the request context', async () => {
    tenantContext.requireTenantId.mockReturnValue('t-other');
    // Made reachable under the OTHER tenant too, so this test proves every
    // downstream call threads 't-other' rather than merely proving the
    // sprint lookup got it (the null-return path is covered separately).
    planning.findSprintByExternalId.mockImplementation(
      async (tenantId: string, externalId: string) =>
        tenantId === 't-other' && externalId === '42' ? defaultSprint() : null,
    );
    planning.listCarriedOverInto.mockResolvedValue([
      {
        externalKey: 'ACT-50',
        type: 'subtask',
        projectKey: 'ACT',
        status: 'In Progress',
        statusCategory: 'indeterminate',
        resolvedAt: null,
      },
    ] as never);

    await service.commitActivity('42');

    expect(planning.findSprintByExternalId).toHaveBeenCalledWith(
      't-other',
      '42',
    );
    expect(planning.listItemsForSprint).toHaveBeenCalledWith(
      't-other',
      '42',
      [],
    );
    expect(planning.listCarriedOverInto).toHaveBeenCalledWith(
      't-other',
      '42',
      expect.anything(),
    );
    expect(correlation.prRefsByStoryId).toHaveBeenCalledWith(
      't-other',
      expect.anything(),
    );
    expect(code.listCommitsPage).toHaveBeenCalledWith(
      't-other',
      expect.anything(),
    );
    expect(identities.attributionIndex).toHaveBeenCalledWith('t-other');
    expect(identities.jiraAssigneeIndex).toHaveBeenCalledWith('t-other');
    expect(people.resolve).toHaveBeenCalledWith('t-other');
    expect(code.branchesForCommits).toHaveBeenCalledWith(
      't-other',
      expect.anything(),
    );
    expect(planning.findByKeys).toHaveBeenCalledWith(
      't-other',
      expect.anything(),
    );
    expect(code.listPullRequestsByRefs).toHaveBeenCalledWith(
      't-other',
      expect.anything(),
    );
    expect(code.listPullRequestsOpenedIn).toHaveBeenCalledWith(
      't-other',
      expect.anything(),
      expect.anything(),
    );
    expect(prisma.issueStatusHistory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 't-other' }),
      }),
    );
  });

  // Models the actual isolation boundary: the point read is scoped by the
  // REQUESTING tenant, so a sprint that exists — under a DIFFERENT tenant —
  // is exactly as absent as one that doesn't exist at all.
  it('returns null for a sprint id belonging to another tenant', async () => {
    tenantContext.requireTenantId.mockReturnValue('t-other');

    const view = await service.commitActivity('42');

    expect(planning.findSprintByExternalId).toHaveBeenCalledWith(
      't-other',
      '42',
    );
    expect(view).toBeNull();
    expect(code.listCommitsPage).not.toHaveBeenCalled();
    expect(code.listPullRequestsOpenedIn).not.toHaveBeenCalled();
  });
});

/**
 * Six contributors, deliberately scored so that LOC and score disagree:
 * dev-a is the biggest LOC contributor by far but does almost nothing else,
 * and dev-b is the opposite. `score = ticketsWorked + prsRaised + prsReviewed`
 * for each:
 *   dev-b 9+5+6=20 (rank 1, high)   dev-c 5+5+5=15 (rank 2, high)
 *   dev-d 4+3+3=10 (rank 3, medium) dev-e 3+2+3=8  (rank 4, medium)
 *   dev-f 1+1+1=3  (rank 5, low)    dev-a 1+0+0=1  (rank 6, low)
 */
const PRODUCTIVITY_DEVS = [
  { developer: 'dev-a', additions: 4000, tickets: 1, prsRaised: 0, reviews: 0 },
  { developer: 'dev-b', additions: 100, tickets: 9, prsRaised: 5, reviews: 6 },
  { developer: 'dev-c', additions: 500, tickets: 5, prsRaised: 5, reviews: 5 },
  { developer: 'dev-d', additions: 800, tickets: 4, prsRaised: 3, reviews: 3 },
  { developer: 'dev-e', additions: 300, tickets: 3, prsRaised: 2, reviews: 3 },
  { developer: 'dev-f', additions: 150, tickets: 1, prsRaised: 1, reviews: 1 },
];

function productivityCommits() {
  return PRODUCTIVITY_DEVS.map((d, i) => ({
    sha: `sha-${d.developer}`,
    repoFullName: 'org/act-api',
    repoId: '7001',
    message: `ACT-1 ${d.developer} work`,
    authorLogin: d.developer,
    authorEmail: null,
    additions: d.additions,
    deletions: 0,
    committedAt: new Date(`2026-08-26T0${i % 9}:00:00.000Z`),
    authoredAt: new Date(`2026-08-26T0${i % 9}:00:00.000Z`),
  }));
}

function productivityPrs() {
  return PRODUCTIVITY_DEVS.flatMap((d) =>
    Array.from({ length: d.prsRaised }, (_, i) => ({
      repoFullName: 'org/act-api',
      repoId: '7001',
      externalNumber: `${d.developer}-${i}`,
      authorLogin: d.developer,
      state: 'open',
      openedAt: new Date('2026-08-26T00:00:00.000Z'),
      firstReviewAt: null,
      mergedAt: null,
    })),
  );
}

function productivityReviews() {
  return PRODUCTIVITY_DEVS.flatMap((d) =>
    Array.from({ length: d.reviews }, (_, i) => ({
      repoFullName: 'org/act-api',
      repoId: '7001',
      externalNumber: `${d.developer}-r${i}`,
      externalId: `${d.developer}-review-${i}`,
      reviewerLogin: d.developer,
      isBot: false,
      state: 'approved',
      submittedAt: new Date('2026-08-26T00:00:00.000Z'),
    })),
  );
}

function productivityTransitions() {
  return PRODUCTIVITY_DEVS.flatMap((d) =>
    Array.from({ length: d.tickets }, (_, i) => ({
      externalKey: `ACT-${d.developer}-${i}`,
      authorLogin: d.developer,
      authorName: null,
      transitionedAt: new Date('2026-08-26T00:00:00.000Z'),
    })),
  );
}

/** The sprint's own item keys — every key `productivityTransitions` uses. */
function productivitySprintItems() {
  return [
    // The ticket every fixture commit names, so the commits link to the sprint.
    { id: 'story-1', externalKey: 'ACT-1' },
    ...productivityTransitions().map((t) => ({ externalKey: t.externalKey })),
  ];
}

function productivityJiraIndex() {
  const byDeveloper = new Map<string, { logins: string[]; names: string[] }>(
    PRODUCTIVITY_DEVS.map((d) => [
      d.developer,
      { logins: [d.developer], names: [] },
    ]),
  );
  return {
    byDeveloper,
    assignees: {
      observed: PRODUCTIVITY_DEVS.length,
      matched: PRODUCTIVITY_DEVS.length,
      unmatched: 0,
    },
  };
}

describe('SprintHealthDetailService.productivity', () => {
  let planning: jest.Mocked<PlanningService>;
  let code: jest.Mocked<CodeService>;
  let identities: jest.Mocked<DeveloperIdentityService>;
  let correlation: jest.Mocked<CorrelationService>;
  let tenantContext: jest.Mocked<TenantContextService>;
  let prisma: {
    prReview: { findMany: jest.Mock };
    issueStatusHistory: { findMany: jest.Mock };
  };
  let service: SprintHealthDetailService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-31T00:00:00.000Z'));

    planning = {
      findSprintByExternalId: jest.fn(
        async (tenantId: string, externalId: string) =>
          tenantId === 't1' && externalId === '42' ? defaultSprint() : null,
      ),
      listSprints: jest.fn().mockResolvedValue([]),
      listItemsForSprint: jest
        .fn()
        .mockResolvedValue(productivitySprintItems()),
      findByKeys: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<PlanningService>;

    code = {
      listCommitsPage: jest.fn().mockResolvedValue({
        commits: productivityCommits(),
        truncated: false,
      }),
      branchesForCommits: jest.fn().mockResolvedValue([]),
      listPullRequestsByRefs: jest.fn().mockResolvedValue(productivityPrs()),
      listPullRequestsOpenedIn: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<CodeService>;

    identities = {
      attributionIndex: jest.fn().mockResolvedValue({
        byLogin: new Map<string, string>(),
        byEmail: new Map<string, string>(),
        displayNames: new Map<string, string>(),
        excluded: new Set<string>(),
      }),
      jiraAssigneeIndex: jest.fn().mockResolvedValue(productivityJiraIndex()),
    } as unknown as jest.Mocked<DeveloperIdentityService>;

    correlation = {
      prRefsByStoryId: jest
        .fn()
        .mockResolvedValue(new Map([['story-1', ['7001#1']]])),
    } as unknown as jest.Mocked<CorrelationService>;

    tenantContext = {
      requireTenantId: jest.fn().mockReturnValue('t1'),
    } as unknown as jest.Mocked<TenantContextService>;

    prisma = {
      prReview: {
        findMany: jest.fn().mockResolvedValue(productivityReviews()),
      },
      issueStatusHistory: {
        findMany: jest.fn().mockResolvedValue(productivityTransitions()),
      },
    };

    service = new SprintHealthDetailService(
      tenantContext,
      prisma as unknown as PrismaService,
      planning,
      code,
      identities,
      correlation,
      {} as never,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // The grade must not be a LOC proxy: this is the one rule the board's
  // ethics hang on, and it is invisible in the rendered pill.
  it('grades on tickets + PRs + reviews, never on LOC', async () => {
    // dev-a: 4,000 LOC, 1 ticket, 0 PRs, 0 reviews
    // dev-b:   100 LOC, 9 tickets, 5 PRs, 6 reviews
    const view = await service.productivity('42');
    const byDev = new Map(view!.rows.map((r) => [r.developer, r]));
    expect(byDev.get('dev-b')!.grade).toBe('high');
    expect(byDev.get('dev-a')!.grade).toBe('low');
  });

  it('cuts tertiles across this sprint contributors', async () => {
    const view = await service.productivity('42');
    expect(view!.rows.map((r) => r.grade)).toEqual([
      'high',
      'high',
      'medium',
      'medium',
      'low',
      'low',
    ]);
  });

  it('publishes the rule it graded by', async () => {
    const view = await service.productivity('42');
    expect(view!.gradeRule).toContain('not lines of code');
  });

  it('reports highest and lowest LOC contributors', async () => {
    const view = await service.productivity('42');
    expect(view!.highest).toEqual({ additions: 4000 });
    expect(view!.lowest).toEqual({ additions: 100 });
  });

  // Bots and deprovisioned accounts never become a ROW — this is the one
  // board that publishes an attributed per-developer grade, and Dependabot
  // raising a pile of PRs must not let it land in the top tertile right next
  // to the humans it's graded against.
  it('excludes bots and deprovisioned accounts from the table entirely', async () => {
    const botPrs = Array.from({ length: 20 }, (_, i) => ({
      repoFullName: 'org/act-api',
      repoId: '7001',
      externalNumber: `bot-${i}`,
      authorLogin: 'dependabot[bot]',
      state: 'open',
      openedAt: new Date('2026-08-26T00:00:00.000Z'),
      firstReviewAt: null,
      mergedAt: null,
    }));
    code.listPullRequestsByRefs.mockResolvedValue([
      ...productivityPrs(),
      ...botPrs,
    ] as unknown as PullRequest[]);

    const view = await service.productivity('42');

    expect(view!.rows.some((r) => r.developer === 'dependabot[bot]')).toBe(
      false,
    );
    // The tertile cut is unaffected — same 6 rows as the base fixture, not 7.
    expect(view!.rows).toHaveLength(6);
  });

  // One contributor cannot be a tertile. Grading them "high" or "low" would
  // be a verdict drawn from a distribution of one.
  it('grades everyone medium when there are too few contributors to rank', async () => {
    // Only dev-a and dev-b carry any signal — 2 contributors, not a tertile.
    const onlyAB = (developer: string) =>
      developer === 'dev-a' || developer === 'dev-b';
    code.listCommitsPage.mockResolvedValue({
      commits: productivityCommits().filter((c) =>
        onlyAB(c.authorLogin),
      ) as unknown as Awaited<
        ReturnType<CodeService['listCommitsPage']>
      >['commits'],
      truncated: false,
    });
    code.listPullRequestsByRefs.mockResolvedValue(
      productivityPrs().filter((pr) =>
        onlyAB(pr.authorLogin),
      ) as unknown as PullRequest[],
    );
    prisma.prReview.findMany.mockResolvedValue(
      productivityReviews().filter((r) => onlyAB(r.reviewerLogin)),
    );
    prisma.issueStatusHistory.findMany.mockResolvedValue(
      productivityTransitions().filter((t) => onlyAB(t.authorLogin)),
    );
    identities.jiraAssigneeIndex.mockResolvedValue({
      byDeveloper: new Map(
        [...productivityJiraIndex().byDeveloper].filter(([dev]) => onlyAB(dev)),
      ),
      assignees: { observed: 2, matched: 2, unmatched: 0 },
    });

    const view = await service.productivity('42');
    expect(view!.rows.every((r) => r.grade === 'medium')).toBe(true);
    expect(view!.highest).toBeNull();
  });

  // A commit-only developer did real work, but not the kind this composite
  // counts. They must not (a) pad the contributor count past the
  // rankable threshold on someone else's behalf, or (b) be graded "low" for
  // a signal the composite never looked at — that is the LOC blindness this
  // panel exists to avoid, inverted.
  it('grades everyone medium when only one contributor carries any signal — two more commit only', async () => {
    const signalDev = 'dev-b'; // ticketsWorked 9, prsRaised 5, reviews 6
    const commitOnly = ['dev-c', 'dev-d']; // score 0: commits, nothing else
    const included = new Set([signalDev, ...commitOnly]);

    code.listCommitsPage.mockResolvedValue({
      commits: productivityCommits().filter((c) =>
        included.has(c.authorLogin),
      ) as unknown as Awaited<
        ReturnType<CodeService['listCommitsPage']>
      >['commits'],
      truncated: false,
    });
    code.listPullRequestsByRefs.mockResolvedValue(
      productivityPrs().filter(
        (pr) => pr.authorLogin === signalDev,
      ) as unknown as PullRequest[],
    );
    prisma.prReview.findMany.mockResolvedValue(
      productivityReviews().filter((r) => r.reviewerLogin === signalDev),
    );
    prisma.issueStatusHistory.findMany.mockResolvedValue(
      productivityTransitions().filter((t) => t.authorLogin === signalDev),
    );
    identities.jiraAssigneeIndex.mockResolvedValue({
      byDeveloper: new Map(
        [...productivityJiraIndex().byDeveloper].filter(
          ([dev]) => dev === signalDev,
        ),
      ),
      assignees: { observed: 1, matched: 1, unmatched: 0 },
    });

    const view = await service.productivity('42');

    // 3 rows in the table (commit-only developers are shown, not dropped)...
    expect(view!.rows).toHaveLength(3);
    // ...but the real n for ranking is 1, so nobody is ranked at all.
    expect(view!.rows.every((r) => r.grade === 'medium')).toBe(true);
    expect(view!.highest).toBeNull();
    expect(view!.lowest).toBeNull();
    // The commit-only developers' real LOC work is still on the table.
    const byDev = new Map(view!.rows.map((r) => [r.developer, r]));
    expect(byDev.get('dev-c')!.additions).toBe(500);
    expect(byDev.get('dev-d')!.additions).toBe(800);
  });

  // Same isolation boundary as `commitActivity`: every downstream read is
  // reached only through the tenant resolved from the request context.
  it('scopes every query by the tenant from the request context', async () => {
    tenantContext.requireTenantId.mockReturnValue('t-other');
    planning.findSprintByExternalId.mockImplementation(
      async (tenantId: string, externalId: string) =>
        tenantId === 't-other' && externalId === '42' ? defaultSprint() : null,
    );

    await service.productivity('42');

    expect(planning.findSprintByExternalId).toHaveBeenCalledWith(
      't-other',
      '42',
    );
    expect(planning.listItemsForSprint).toHaveBeenCalledWith(
      't-other',
      '42',
      [],
    );
    expect(correlation.prRefsByStoryId).toHaveBeenCalledWith(
      't-other',
      expect.anything(),
    );
    expect(code.listCommitsPage).toHaveBeenCalledWith(
      't-other',
      expect.anything(),
    );
    expect(identities.attributionIndex).toHaveBeenCalledWith('t-other');
    expect(identities.jiraAssigneeIndex).toHaveBeenCalledWith('t-other');
    expect(code.listPullRequestsByRefs).toHaveBeenCalledWith(
      't-other',
      expect.anything(),
    );
    expect(prisma.prReview.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 't-other' }),
      }),
    );
    expect(prisma.issueStatusHistory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 't-other' }),
      }),
    );
  });

  // The sprint is real, just not this tenant's — exactly as absent as one
  // that does not exist at all, and the downstream reads must never fire.
  it('returns null for a sprint id belonging to another tenant', async () => {
    tenantContext.requireTenantId.mockReturnValue('t-other');

    const view = await service.productivity('42');

    expect(planning.findSprintByExternalId).toHaveBeenCalledWith(
      't-other',
      '42',
    );
    expect(view).toBeNull();
    expect(planning.listItemsForSprint).not.toHaveBeenCalled();
    expect(code.listCommitsPage).not.toHaveBeenCalled();
    expect(code.listPullRequestsByRefs).not.toHaveBeenCalled();
    expect(prisma.prReview.findMany).not.toHaveBeenCalled();
    expect(prisma.issueStatusHistory.findMany).not.toHaveBeenCalled();
  });
});

/**
 * 18 stories, each carrying a release and a done-transition inside the
 * window, plus 29 bugs split 4/8/11/6 across Highest/High/Medium/Low. Bugs
 * carry no release and stay out of `done`, so they never contribute to
 * `storiesReleased` — only `bugsByPriority`/`bugsLogged` see them.
 */
function qualityCheckItems() {
  const stories = Array.from({ length: 18 }, (_, i) => ({
    externalKey: `ACT-S${i + 1}`,
    type: 'story',
    statusCategory: 'done',
    releases: ['R1'],
    priority: 'Medium',
  }));
  const bugPriorities = [
    ...Array(4).fill('Highest'),
    ...Array(8).fill('High'),
    ...Array(11).fill('Medium'),
    ...Array(6).fill('Low'),
  ];
  const bugs = bugPriorities.map((priority, i) => ({
    externalKey: `ACT-B${i + 1}`,
    type: 'bug',
    statusCategory: 'new',
    releases: [],
    priority,
  }));
  return [...stories, ...bugs];
}

/** One toCategory: 'done' transition per released story, inside the window. */
function qualityCheckDoneTransitions() {
  return Array.from({ length: 18 }, (_, i) => ({
    externalKey: `ACT-S${i + 1}`,
    fromCategory: 'indeterminate',
    toCategory: 'done',
    transitionedAt: new Date('2026-08-28'),
  }));
}

describe('SprintHealthDetailService.qualityCheck', () => {
  let planning: jest.Mocked<PlanningService>;
  let correlation: jest.Mocked<CorrelationService>;
  let tenantContext: jest.Mocked<TenantContextService>;
  let history: { findMany: jest.Mock };
  let prisma: { issueStatusHistory: { findMany: jest.Mock } };
  let service: SprintHealthDetailService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-31T00:00:00.000Z'));

    planning = {
      findSprintByExternalId: jest.fn(
        async (tenantId: string, externalId: string) =>
          tenantId === 't1' && externalId === '42' ? defaultSprint() : null,
      ),
      listSprints: jest.fn().mockResolvedValue([]),
      listItemsForSprint: jest.fn().mockResolvedValue(qualityCheckItems()),
    } as unknown as jest.Mocked<PlanningService>;

    correlation = {
      prRefsByStoryId: jest
        .fn()
        .mockResolvedValue(new Map([['story-1', ['7001#1']]])),
    } as unknown as jest.Mocked<CorrelationService>;

    tenantContext = {
      requireTenantId: jest.fn().mockReturnValue('t1'),
    } as unknown as jest.Mocked<TenantContextService>;

    history = {
      findMany: jest.fn().mockResolvedValue(qualityCheckDoneTransitions()),
    };
    prisma = { issueStatusHistory: history };

    service = new SprintHealthDetailService(
      tenantContext,
      prisma as unknown as PrismaService,
      planning,
      {} as unknown as CodeService,
      {} as unknown as DeveloperIdentityService,
      correlation,
      {} as never,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('counts stories that carry a release and reached done in the window', async () => {
    const view = await service.qualityCheck('42');
    expect(view!.storiesReleased).toBe(18);
  });

  // "Rolled back" is a transition OUT of done, which only the status history
  // can show — the story row alone carries the current status and would report
  // a reopened-then-refixed item as if nothing had happened.
  it('counts items that left a done status after entering one', async () => {
    history.findMany.mockResolvedValue([
      {
        externalKey: 'ACT-1',
        fromCategory: 'done',
        toCategory: 'indeterminate',
        transitionedAt: new Date('2026-08-28'),
      },
      {
        externalKey: 'ACT-1',
        fromCategory: 'indeterminate',
        toCategory: 'done',
        transitionedAt: new Date('2026-08-29'),
      },
    ]);
    const view = await service.qualityCheck('42');
    expect(view!.rolledBack).toBe(1);
  });

  it('groups bugs by priority, keeping Jira order', async () => {
    const view = await service.qualityCheck('42');
    expect(view!.bugsByPriority).toEqual([
      { priority: 'Highest', count: 4 },
      { priority: 'High', count: 8 },
      { priority: 'Medium', count: 11 },
      { priority: 'Low', count: 6 },
      // Present at zero, not omitted — see the stability test below.
      { priority: 'Lowest', count: 0 },
    ]);
  });

  /**
   * The axis must not change shape between sprints.
   *
   * Dropping empty levels made the chart re-arrange itself as the reader moved
   * from one sprint to the next: on the reference tenant, Sprint-26-2 rendered
   * Highest/High/Medium while Sprint-26-1 rendered High/Medium, so the top bar
   * silently became a different severity. It also left no way to distinguish
   * "no Lowest bugs this sprint" from "this board does not track Lowest" —
   * across every ACT sprint, Low and Lowest never appeared at all.
   *
   * A zero here is a fact we hold, not an absence we are guessing at, which is
   * why it is shown rather than rendered as the em-dash reserved for unknowns.
   */
  it('renders every Jira priority level, including the empty ones', async () => {
    planning.listItemsForSprint.mockResolvedValue([
      {
        externalKey: 'ACT-9',
        type: 'bug',
        priority: 'High',
        releases: [],
        statusCategory: 'indeterminate',
      },
    ] as unknown as Awaited<ReturnType<PlanningService['listItemsForSprint']>>);

    const view = await service.qualityCheck('42');

    expect(view!.bugsByPriority).toEqual([
      { priority: 'Highest', count: 0 },
      { priority: 'High', count: 1 },
      { priority: 'Medium', count: 0 },
      { priority: 'Low', count: 0 },
      { priority: 'Lowest', count: 0 },
    ]);
  });

  // `Unprioritised` is not one of Jira's levels — it is our label for a bug
  // with no priority set. A permanent zero row for it would imply the instance
  // has a category it does not, so it appears only when something is in it.
  it('shows Unprioritised only when a bug actually lacks a priority', async () => {
    planning.listItemsForSprint.mockResolvedValue([
      {
        externalKey: 'ACT-9',
        type: 'bug',
        priority: null,
        releases: [],
        statusCategory: 'indeterminate',
      },
    ] as unknown as Awaited<ReturnType<PlanningService['listItemsForSprint']>>);

    const view = await service.qualityCheck('42');

    expect(view!.bugsByPriority).toContainEqual({
      priority: 'Unprioritised',
      count: 1,
    });
    expect(view!.bugsByPriority.map((b) => b.priority)).toEqual([
      'Highest',
      'High',
      'Medium',
      'Low',
      'Lowest',
      'Unprioritised',
    ]);
  });

  // Isolation is tested, not assumed — same pattern as commitActivity and
  // productivity above.
  it('scopes every query by the tenant from the request context', async () => {
    tenantContext.requireTenantId.mockReturnValue('t-other');
    planning.findSprintByExternalId.mockImplementation(
      async (tenantId: string, externalId: string) =>
        tenantId === 't-other' && externalId === '42' ? defaultSprint() : null,
    );

    await service.qualityCheck('42');

    expect(planning.findSprintByExternalId).toHaveBeenCalledWith(
      't-other',
      '42',
    );
    expect(planning.listItemsForSprint).toHaveBeenCalledWith(
      't-other',
      '42',
      [],
    );
    expect(history.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 't-other' }),
      }),
    );
  });

  it('returns null for a sprint id belonging to another tenant', async () => {
    tenantContext.requireTenantId.mockReturnValue('t-other');

    const view = await service.qualityCheck('42');

    expect(planning.findSprintByExternalId).toHaveBeenCalledWith(
      't-other',
      '42',
    );
    expect(view).toBeNull();
    expect(planning.listItemsForSprint).not.toHaveBeenCalled();
    expect(history.findMany).not.toHaveBeenCalled();
  });

  // This panel reads only Jira data over the sprint's own dates, so it must
  // never pay for the ticket-linked GitHub read (`linkedWork`).
  it('never reads ticket-linked GitHub work, which this panel does not need', async () => {
    await service.qualityCheck('42');
    expect(correlation.prRefsByStoryId).not.toHaveBeenCalled();
  });

  // The `rolledBackPct` bug: an item that entered `done` in the window but
  // carries no release used to be excluded from the denominator entirely
  // (`storiesReleased` required a release), while still being counted by the
  // numerator the instant it rolled back — so `pct` could exceed 100%. The
  // fixed denominator is every item that entered `done` in the window,
  // released or not, so a rollback (which requires having been in `done`) is
  // always a subset of it.
  it('never lets rolledBackPct exceed 100%, and reports the rollback count even when nothing was released', async () => {
    planning.listItemsForSprint.mockResolvedValue([
      {
        externalKey: 'ACT-1',
        type: 'story',
        // Rolled back — no longer `done` — and never carried a release.
        statusCategory: 'indeterminate',
        releases: [],
        priority: null,
      },
    ] as unknown as Awaited<ReturnType<PlanningService['listItemsForSprint']>>);
    history.findMany.mockResolvedValue([
      {
        externalKey: 'ACT-1',
        fromCategory: 'indeterminate',
        toCategory: 'done',
        transitionedAt: new Date('2026-08-27'),
      },
      {
        externalKey: 'ACT-1',
        fromCategory: 'done',
        toCategory: 'indeterminate',
        transitionedAt: new Date('2026-08-28'),
      },
    ]);

    const view = await service.qualityCheck('42');

    expect(view!.storiesReleased).toBe(0);
    expect(view!.rolledBack).toBe(1);
    // Denominator is the 1 item that entered done in the window, not the 0
    // that were released — so the rollback is visible, not hidden behind a
    // null, and the percentage is a real 100%, not >100%.
    expect(view!.rolledBackPct).toBe(100);
  });
});

describe('SprintHealthDetailService.qualityCheck when nothing has been released', () => {
  let planning: jest.Mocked<PlanningService>;
  let correlation: jest.Mocked<CorrelationService>;
  let tenantContext: jest.Mocked<TenantContextService>;
  let prisma: { issueStatusHistory: { findMany: jest.Mock } };
  let service: SprintHealthDetailService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-31T00:00:00.000Z'));

    planning = {
      findSprintByExternalId: jest.fn(
        async (tenantId: string, externalId: string) =>
          tenantId === 't1' && externalId === '42' ? defaultSprint() : null,
      ),
      listSprints: jest.fn().mockResolvedValue([]),
      // No released stories at all: a handful of bugs, still open, still
      // logged — nothing has reached `done`, so nothing was released.
      listItemsForSprint: jest.fn().mockResolvedValue([
        {
          externalKey: 'ACT-B1',
          type: 'bug',
          statusCategory: 'new',
          releases: [],
          priority: 'Medium',
        },
        {
          externalKey: 'ACT-B2',
          type: 'bug',
          statusCategory: 'indeterminate',
          releases: [],
          priority: 'Low',
        },
      ]),
    } as unknown as jest.Mocked<PlanningService>;

    correlation = {
      prRefsByStoryId: jest
        .fn()
        .mockResolvedValue(new Map([['story-1', ['7001#1']]])),
    } as unknown as jest.Mocked<CorrelationService>;

    tenantContext = {
      requireTenantId: jest.fn().mockReturnValue('t1'),
    } as unknown as jest.Mocked<TenantContextService>;

    prisma = {
      issueStatusHistory: { findMany: jest.fn().mockResolvedValue([]) },
    };

    service = new SprintHealthDetailService(
      tenantContext,
      prisma as unknown as PrismaService,
      planning,
      {} as unknown as CodeService,
      {} as unknown as DeveloperIdentityService,
      correlation,
      {} as never,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // Zero would read as "we released and got no bugs" — the opposite of "we
  // released nothing".
  it('reports a null bug ratio when nothing was released', async () => {
    const view = await service.qualityCheck('42');
    expect(view!.storiesReleased).toBe(0);
    expect(view!.bugsPerStoryReleased).toBeNull();
  });
});

describe('SprintHealthDetailService.checkIns', () => {
  let planning: jest.Mocked<PlanningService>;
  let identities: jest.Mocked<DeveloperIdentityService>;
  let tenantContext: jest.Mocked<TenantContextService>;
  let history: { findMany: jest.Mock };
  let correlation: jest.Mocked<CorrelationService>;
  let people: { resolve: jest.Mock };
  let service: SprintHealthDetailService;

  // The fixture sprint runs Tue 25 Aug – Sat 5 Sep 2026; "now" is Mon 31 Aug.
  // Pages are weeks cut to the sprint and to one month (2026-12-17): Tue 25 –
  // Sat 29 Aug, Sun 30 – Mon 31 Aug, then Tue 1 – Sat 5 Sep.
  const move = (
    authorLogin: string | null,
    externalKey: string,
    at: string,
    authorName: string | null = authorLogin,
  ) => ({
    authorLogin,
    authorName,
    externalKey,
    fromStatus: 'To Do',
    toStatus: 'Done',
    transitionedAt: new Date(at),
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-31T06:00:00.000Z'));

    planning = {
      findSprintByExternalId: jest.fn(
        async (tenantId: string, externalId: string) =>
          tenantId === 't1' && externalId === '42' ? defaultSprint() : null,
      ),
      listItemsForSprint: jest.fn().mockResolvedValue([
        { externalKey: 'ACT-1', type: 'story' },
        { externalKey: 'ACT-2', type: 'subtask', title: 'Own sub-task' },
      ]),
      listSubtasksOf: jest
        .fn()
        .mockResolvedValue([
          { externalKey: 'ACT-3', type: 'subtask', title: 'Carried sub-task' },
        ]),
    } as unknown as jest.Mocked<PlanningService>;

    // No Jira login/name bridges to a canonical developer by default, so a
    // transition falls back to its raw `authorLogin`.
    identities = {
      attributionIndex: jest.fn().mockResolvedValue({
        byLogin: new Map<string, string>(),
        byEmail: new Map<string, string>(),
        displayNames: new Map<string, string>(),
        excluded: new Set<string>(),
      }),
      jiraAssigneeIndex: jest.fn().mockResolvedValue({
        byDeveloper: new Map<string, { logins: string[]; names: string[] }>(),
        assignees: { observed: 0, matched: 0, unmatched: 0 },
      }),
      resolveJiraPeople: jest.fn().mockResolvedValue(new Map()),
    } as unknown as jest.Mocked<DeveloperIdentityService>;

    correlation = {
      prRefsByStoryId: jest.fn(),
    } as unknown as jest.Mocked<CorrelationService>;

    tenantContext = {
      requireTenantId: jest.fn().mockReturnValue('t1'),
    } as unknown as jest.Mocked<TenantContextService>;

    history = { findMany: jest.fn().mockResolvedValue([]) };
    // Empty by default: the grid keeps its everyone-who-moved population,
    // which every test above the people-list block asserts.
    people = { resolve: jest.fn().mockResolvedValue([]) };

    service = new SprintHealthDetailService(
      tenantContext,
      { issueStatusHistory: history } as unknown as PrismaService,
      planning,
      {} as unknown as CodeService,
      identities,
      correlation,
      people as unknown as SprintHealthPeopleService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('counts distinct tickets per developer per day, on the sprint’s own days', async () => {
    history.findMany.mockResolvedValue([
      move('rahul', 'ACT-2', '2026-08-25T04:00:00Z'),
      move('rahul', 'ACT-2', '2026-08-25T09:00:00Z'),
      move('rahul', 'ACT-3', '2026-08-25T09:00:00Z'),
      move('priya', 'ACT-2', '2026-08-26T05:00:00Z'),
    ]);
    const view = await service.checkIns('42');
    expect(view!.days).toHaveLength(5);
    expect(view!.days[0]).toEqual({ date: '2026-08-25', counted: true });
    expect(view!.days[4]).toEqual({ date: '2026-08-29', counted: true });
    expect(view!.rows).toMatchObject([
      {
        developer: 'rahul',
        displayName: 'rahul',
        counts: [2, 0, 0, 0, 0],
        total: 2,
      },
      {
        developer: 'priya',
        displayName: 'priya',
        counts: [0, 1, 0, 0, 0],
        total: 1,
      },
    ]);
  });

  it('names the tickets behind each number, with titles and statuses', async () => {
    history.findMany.mockResolvedValue([
      move('rahul', 'ACT-2', '2026-08-25T04:00:00Z'),
      move('rahul', 'ACT-3', '2026-08-25T09:00:00Z'),
    ]);
    const view = await service.checkIns('42');
    const changes = [{ from: 'To Do', to: 'Done' }];
    expect(view!.rows[0].tickets[0]).toEqual([
      { key: 'ACT-2', title: 'Own sub-task', changes },
      { key: 'ACT-3', title: 'Carried sub-task', changes },
    ]);
  });

  // Sub-tasks only (2026-12-16). A carried-over sub-task can keep its previous
  // sprint's id, so the parent link places it as well as its own sprint.
  it('reads only sub-tasks: the sprint’s own plus those of its items', async () => {
    await service.checkIns('42', ['ACT']);
    expect(planning.listItemsForSprint).toHaveBeenCalledWith('t1', '42', [
      'ACT',
    ]);
    expect(planning.listSubtasksOf).toHaveBeenCalledWith('t1', [
      'ACT-1',
      'ACT-2',
    ]);
    expect(history.findMany.mock.calls[0][0].where.externalKey).toEqual({
      in: ['ACT-2', 'ACT-3'],
    });
  });

  it('skips the read when the sprint has no sub-tasks', async () => {
    planning.listItemsForSprint.mockResolvedValue([
      { externalKey: 'ACT-1', type: 'story' },
    ] as never);
    planning.listSubtasksOf.mockResolvedValue([]);
    const view = await service.checkIns('42');
    expect(history.findMany).not.toHaveBeenCalled();
    expect(view!.rows).toEqual([]);
  });

  // The fixture sprint starts 05:30 IST on the 25th; the whole day counts.
  it('queries whole IST days, bounded by the sprint’s first day', async () => {
    await service.checkIns('42');
    expect(history.findMany.mock.calls[0][0].where.transitionedAt).toEqual({
      gte: new Date('2026-08-25T00:00:00.000+05:30'),
      lte: new Date('2026-08-29T23:59:59.999+05:30'),
    });
  });

  it('pages over the full sprint dates, split at the month, and reads nothing past today', async () => {
    const view = await service.checkIns('42', [], { page: 2 });
    expect(view!.days.map((d) => d.date)).toEqual(['2026-08-30', '2026-08-31']);
    expect(view).toMatchObject({
      page: 2,
      pageCount: 3,
      sprintFrom: '2026-08-25',
      sprintTo: '2026-09-05',
    });
    expect(history.findMany.mock.calls[0][0].where.transitionedAt).toEqual({
      gte: new Date('2026-08-30T00:00:00.000+05:30'),
      lte: new Date('2026-08-31T23:59:59.999+05:30'),
    });
  });

  it('reads nothing for a week wholly in the future', async () => {
    jest.setSystemTime(new Date('2026-08-26T06:00:00.000Z'));
    const view = await service.checkIns('42', [], { page: 2 });
    expect(history.findMany).not.toHaveBeenCalled();
    expect(view!.days.every((d) => !d.counted)).toBe(true);
  });

  // Who the bridge resolves to a bot, a deprovisioned or an excluded GitHub
  // developer is off the grid, as on the productivity table.
  it('hides bridged bots, deprovisioned and admin-excluded developers', async () => {
    const hash = '1a824967e10493200d5a7ee2d91b87_athma';
    identities.jiraAssigneeIndex.mockResolvedValue({
      byDeveloper: new Map([
        ['dependabot[bot]', { logins: ['acc-bot'], names: [] }],
        [hash, { logins: ['acc-gone'], names: [] }],
        ['shared-account', { logins: ['acc-shared'], names: [] }],
      ]),
      assignees: { observed: 3, matched: 3, unmatched: 0 },
    });
    identities.attributionIndex.mockResolvedValue({
      byLogin: new Map<string, string>(),
      byEmail: new Map<string, string>(),
      displayNames: new Map<string, string>(),
      excluded: new Set(['shared-account']),
    });
    history.findMany.mockResolvedValue(
      ['acc-bot', 'acc-gone', 'acc-shared', null, 'acc-rahul'].map((login) =>
        move(login, 'ACT-2', '2026-08-25T04:00:00Z'),
      ),
    );
    const view = await service.checkIns('42');
    expect(view!.rows.map((r) => r.developer)).toEqual(['acc-rahul']);
  });

  // Classic Atlassian account ids are 24 hex characters — the same shape as a
  // deprovisioned GitHub login, which they are not.
  it('keeps an unbridged person whose Jira account id is all hex', async () => {
    history.findMany.mockResolvedValue([
      move('5b10ac8d82e05b22cc7d4ef5', 'ACT-2', '2026-08-25T04:00:00Z', 'Asha'),
    ]);
    const view = await service.checkIns('42');
    expect(view!.rows.map((r) => r.displayName)).toEqual(['Asha']);
  });

  it('hides a Jira account an admin excluded, though it bridges to nobody', async () => {
    identities.resolveJiraPeople.mockResolvedValue(
      new Map([['login:712020:abc', { developer: null, excluded: true }]]),
    );
    history.findMany.mockResolvedValue([
      move('712020:abc', 'ACT-2', '2026-08-25T04:00:00Z', 'QA Shared'),
    ]);
    const view = await service.checkIns('42');
    expect(identities.resolveJiraPeople).toHaveBeenCalledWith('t1', [
      { login: '712020:abc', name: 'QA Shared' },
    ]);
    expect(view!.rows).toEqual([]);
  });

  it('hides Jira’s own automation, whose account id says nothing', async () => {
    history.findMany.mockResolvedValue([
      move(
        '557058:f581',
        'ACT-2',
        '2026-08-25T04:00:00Z',
        'Automation for Jira',
      ),
    ]);
    expect((await service.checkIns('42'))!.rows).toEqual([]);
  });

  describe('scoped to the Sprint Health people list', () => {
    const person = (over: Partial<ResolvedPerson>): ResolvedPerson => ({
      id: 'p1',
      name: 'Rahul Sharma',
      jiraAccountId: null,
      status: 'matched',
      accountKeys: [],
      jiraNames: [],
      developer: null,
      suppressed: null,
      suggestions: [],
      ...over,
    });

    // The week's moves, and the sprint-window read of who changed any of the
    // projects' tickets (`distinct`), are told apart by their arguments.
    const historyReads = (
      week: ReturnType<typeof move>[],
      changers: { authorLogin: string | null; authorName: string | null }[],
    ) =>
      history.findMany.mockImplementation(
        async (args: { distinct?: unknown }) =>
          args.distinct ? changers : week,
      );

    // 2026-12-21: only listed people involved in the selected projects'
    // sprint tickets — assignee or status changer — are rows.
    it('shows the involved listed people under the name on the list, and counts everyone else', async () => {
      people.resolve.mockResolvedValue([
        person({
          id: 'p1',
          name: 'Rahul Sharma',
          accountKeys: ['login:rahul'],
        }),
        person({ id: 'p2', name: 'Asha K', status: 'unmatched' }),
        person({ id: 'p3', name: 'Quiet One', accountKeys: ['login:quiet'] }),
        person({ id: 'p4', name: 'Elsewhere', accountKeys: ['login:other'] }),
      ]);
      planning.listItemsForSprint.mockResolvedValue([
        { externalKey: 'ACT-1', type: 'story', assigneeLogin: 'quiet' },
        { externalKey: 'ACT-2', type: 'subtask', title: 'Own sub-task' },
      ] as never);
      historyReads(
        [
          move('rahul', 'ACT-2', '2026-08-25T04:00:00Z'),
          move('priya', 'ACT-2', '2026-08-26T05:00:00Z'),
        ],
        [
          { authorLogin: 'rahul', authorName: 'rahul' },
          { authorLogin: 'priya', authorName: 'priya' },
        ],
      );

      const view = await service.checkIns('42', ['ACT']);

      expect(people.resolve).toHaveBeenCalledWith('t1');
      expect(view).toMatchObject({
        population: 'people_list',
        roster: {
          listed: 4,
          shown: 2,
          gaps: 1,
          notInvolved: 1,
          suppressed: 0,
        },
        transitionsUncounted: 1,
      });
      expect(
        view!.rows.map((r) => [r.displayName, r.status, r.counts, r.total]),
      ).toEqual([
        ['Rahul Sharma', 'matched', [1, 0, 0, 0, 0], 1],
        ['Quiet One', 'matched', [0, 0, 0, 0, 0], 0],
      ]);
    });

    it('reads involvement over every ticket of the projects, any type, across the whole sprint', async () => {
      people.resolve.mockResolvedValue([
        person({ id: 'p1', accountKeys: ['login:rahul'] }),
      ]);
      historyReads([], []);
      await service.checkIns('42', ['ACT']);
      const read = history.findMany.mock.calls.find(
        ([args]) => (args as { distinct?: unknown }).distinct,
      )![0];
      expect(read.where).toEqual({
        tenantId: 't1',
        externalKey: { in: ['ACT-1', 'ACT-2', 'ACT-3'] },
        transitionedAt: {
          gte: new Date('2026-08-25T00:00:00.000+05:30'),
          lte: new Date('2026-09-05T23:59:59.999+05:30'),
        },
      });
    });

    it('counts a status change on a story, not only a sub-task, as involvement', async () => {
      people.resolve.mockResolvedValue([
        person({ id: 'p1', name: 'Story Mover', accountKeys: ['login:sm'] }),
      ]);
      historyReads([], [{ authorLogin: 'sm', authorName: 'Story Mover' }]);
      const view = await service.checkIns('42', ['ACT']);
      expect(view!.rows.map((r) => [r.displayName, r.total])).toEqual([
        ['Story Mover', 0],
      ]);
    });

    it('keeps the everyone-who-moved grid while the list is empty', async () => {
      history.findMany.mockResolvedValue([
        move('rahul', 'ACT-2', '2026-08-25T04:00:00Z'),
      ]);
      const view = await service.checkIns('42');
      expect(view).toMatchObject({
        population: 'everyone',
        roster: null,
        transitionsUncounted: 0,
      });
      expect(view!.rows.map((r) => r.developer)).toEqual(['rahul']);
    });

    it('reads the list for the calling tenant', async () => {
      tenantContext.requireTenantId.mockReturnValue('t-other');
      planning.findSprintByExternalId.mockImplementation(
        async (tenantId: string, externalId: string) =>
          tenantId === 't-other' && externalId === '42'
            ? defaultSprint()
            : null,
      );
      await service.checkIns('42');
      expect(people.resolve).toHaveBeenCalledWith('t-other');
    });
  });

  // Isolation is tested, not assumed.
  it('scopes every query by the tenant from the request context', async () => {
    tenantContext.requireTenantId.mockReturnValue('t-other');
    planning.findSprintByExternalId.mockImplementation(
      async (tenantId: string, externalId: string) =>
        tenantId === 't-other' && externalId === '42' ? defaultSprint() : null,
    );
    await service.checkIns('42');
    expect(planning.listItemsForSprint).toHaveBeenCalledWith(
      't-other',
      '42',
      [],
    );
    expect(planning.listSubtasksOf).toHaveBeenCalledWith(
      't-other',
      expect.any(Array),
    );
    expect(identities.attributionIndex).toHaveBeenCalledWith('t-other');
    expect(identities.jiraAssigneeIndex).toHaveBeenCalledWith('t-other');
    expect(history.findMany.mock.calls[0][0].where.tenantId).toBe('t-other');
  });

  it('never reads ticket-linked GitHub work, which this panel does not need', async () => {
    await service.checkIns('42');
    expect(correlation.prRefsByStoryId).not.toHaveBeenCalled();
  });

  // Two Jira accounts bridged to one developer are one person: the same
  // ticket moved from both on one day still counts once.
  it('resolves the developer productivity would report before counting', async () => {
    identities.jiraAssigneeIndex.mockResolvedValue({
      byDeveloper: new Map([
        ['dev-priya', { logins: ['priya.n'], names: ['Priya N'] }],
      ]),
      assignees: { observed: 1, matched: 1, unmatched: 0 },
    });
    identities.attributionIndex.mockResolvedValue({
      byLogin: new Map<string, string>(),
      byEmail: new Map<string, string>(),
      displayNames: new Map([['dev-priya', 'Priya Nair']]),
      excluded: new Set<string>(),
    });
    history.findMany.mockResolvedValue([
      move('priya.n', 'ACT-2', '2026-08-25T04:00:00Z'),
      move('old-priya', 'ACT-2', '2026-08-25T05:00:00Z', 'Priya N'),
    ]);
    const view = await service.checkIns('42');
    expect(view!.rows).toMatchObject([
      {
        developer: 'dev-priya',
        displayName: 'Priya Nair',
        counts: [1, 0, 0, 0, 0],
        total: 1,
      },
    ]);
  });

  it('returns null for a sprint id belonging to another tenant', async () => {
    tenantContext.requireTenantId.mockReturnValue('t-other');
    expect(await service.checkIns('42')).toBeNull();
    expect(planning.listItemsForSprint).not.toHaveBeenCalled();
    expect(history.findMany).not.toHaveBeenCalled();
  });
});

/**
 * Default release-candidate fixture: RC1 carries 5 stories (2 done, 3
 * pending) and 9 bugs (3 Highest + 6 High), all bearing an Affects Version —
 * the population `bugSource: 'affects-version'` reads. RC2/RC3 each carry one
 * filler story purely so their names surface in the distinct-release
 * collection off the sprint's own items.
 */
function defaultReleaseCandidateItems() {
  const rc1Stories = [
    {
      externalKey: 'ACT-4221',
      type: 'story',
      title: 'Slot search caching',
      statusCategory: 'done',
      releases: ['RC1'],
      affectsReleases: [],
      priority: null,
    },
    {
      externalKey: 'ACT-4222',
      type: 'story',
      title: 'Appointment confirm email',
      statusCategory: 'done',
      releases: ['RC1'],
      affectsReleases: [],
      priority: null,
    },
    {
      externalKey: 'ACT-4223',
      type: 'story',
      title: 'Waitlist auto-promote',
      statusCategory: 'indeterminate',
      releases: ['RC1'],
      affectsReleases: [],
      priority: null,
    },
    {
      externalKey: 'ACT-4224',
      type: 'story',
      title: 'Doctor calendar sync',
      statusCategory: 'new',
      releases: ['RC1'],
      affectsReleases: [],
      priority: null,
    },
    {
      externalKey: 'ACT-4225',
      type: 'story',
      title: 'Appointment reschedule notification',
      statusCategory: 'new',
      releases: ['RC1'],
      affectsReleases: [],
      priority: null,
    },
  ];
  const rc1BugsHighest = Array.from({ length: 3 }, (_, i) => ({
    externalKey: `ACT-51${i}`,
    type: 'bug',
    title: `Highest bug ${i}`,
    statusCategory: 'new',
    releases: ['RC1'],
    affectsReleases: ['RC1'],
    priority: 'Highest',
  }));
  const rc1BugsHigh = Array.from({ length: 6 }, (_, i) => ({
    externalKey: `ACT-52${i}`,
    type: 'bug',
    title: `High bug ${i}`,
    statusCategory: 'new',
    releases: ['RC1'],
    affectsReleases: ['RC1'],
    priority: 'High',
  }));
  const rc2Story = {
    externalKey: 'ACT-4301',
    type: 'story',
    title: 'RC2 filler story',
    statusCategory: 'done',
    releases: ['RC2'],
    affectsReleases: [],
    priority: null,
  };
  const rc3Story = {
    externalKey: 'ACT-4401',
    type: 'story',
    title: 'RC3 filler story',
    statusCategory: 'new',
    releases: ['RC3'],
    affectsReleases: [],
    priority: null,
  };
  return [...rc1Stories, ...rc1BugsHighest, ...rc1BugsHigh, rc2Story, rc3Story];
}

/** 3 `planning_release` rows: RC1 released+late, RC2 released+no plan, RC3 unreleased. */
function defaultReleases() {
  return [
    {
      name: 'RC1',
      projectKey: 'ACT',
      externalId: '10001',
      released: true,
      releaseDate: new Date('2026-08-20T00:00:00.000Z'),
      plannedReleaseAt: new Date('2026-08-18T00:00:00.000Z'),
    },
    {
      name: 'RC2',
      projectKey: 'ACT',
      externalId: '10002',
      released: true,
      releaseDate: new Date('2026-08-25T00:00:00.000Z'),
      plannedReleaseAt: null,
    },
    {
      // `releaseDate` is populated but `released` is false: Jira's "expected
      // to finish" reading of the same field an unreleased RC still carries.
      // Left non-null on purpose — a null here would make the "no actual
      // date for an unreleased RC" test pass whether or not the `released`
      // gate is applied at all, which is no test.
      name: 'RC3',
      projectKey: 'ACT',
      externalId: '10003',
      released: false,
      releaseDate: new Date('2026-09-03T00:00:00.000Z'),
      plannedReleaseAt: null,
    },
  ];
}

describe('SprintHealthDetailService.releaseCandidates', () => {
  let planning: jest.Mocked<PlanningService>;
  let correlation: jest.Mocked<CorrelationService>;
  let tenantContext: jest.Mocked<TenantContextService>;
  let release: { findMany: jest.Mock };
  let story: { findMany: jest.Mock };
  let prisma: {
    release: { findMany: jest.Mock };
    story: { findMany: jest.Mock };
  };
  let service: SprintHealthDetailService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-31T00:00:00.000Z'));

    planning = {
      findSprintByExternalId: jest.fn(
        async (tenantId: string, externalId: string) =>
          tenantId === 't1' && externalId === '42' ? defaultSprint() : null,
      ),
      listSprints: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<PlanningService>;

    correlation = {
      prRefsByStoryId: jest
        .fn()
        .mockResolvedValue(new Map([['story-1', ['7001#1']]])),
    } as unknown as jest.Mocked<CorrelationService>;

    tenantContext = {
      requireTenantId: jest.fn().mockReturnValue('t1'),
    } as unknown as jest.Mocked<TenantContextService>;

    release = { findMany: jest.fn().mockResolvedValue(defaultReleases()) };
    story = {
      findMany: jest.fn().mockResolvedValue(defaultReleaseCandidateItems()),
    };
    prisma = { release, story };

    service = new SprintHealthDetailService(
      tenantContext,
      prisma as unknown as PrismaService,
      planning,
      {} as unknown as CodeService,
      {} as unknown as DeveloperIdentityService,
      correlation,
      {} as never,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('lists one entry per release carried by the sprint stories', async () => {
    const view = await service.releaseCandidates('42');
    expect(view!.map((r) => r.name)).toEqual(['RC1', 'RC2', 'RC3']);
  });

  it('computes lateness from the planned date against Jira release date', async () => {
    release.findMany.mockResolvedValue([
      {
        name: 'RC1',
        projectKey: 'ACT',
        externalId: '1',
        released: true,
        releaseDate: new Date('2026-08-22'),
        plannedReleaseAt: new Date('2026-08-20'),
      },
    ]);
    const view = await service.releaseCandidates('42');
    expect(view![0]).toMatchObject({
      daysLate: 2,
      actualReleaseAt: '2026-08-22T00:00:00.000Z',
    });
  });

  // Jira overwrites the planned date on release, so without a recorded plan
  // there is nothing to compare against. Inventing one — from startDate, from
  // the sprint end — would be a fabricated verdict on a real team.
  it('reports null lateness when no planned date was recorded', async () => {
    release.findMany.mockResolvedValue([
      {
        name: 'RC1',
        projectKey: 'ACT',
        released: true,
        releaseDate: new Date('2026-08-22'),
        plannedReleaseAt: null,
      },
    ]);
    const view = await service.releaseCandidates('42');
    expect(view![0].daysLate).toBeNull();
  });

  it('reports no actual date for an unreleased RC', async () => {
    const view = await service.releaseCandidates('42');
    expect(view!.at(-1)).toMatchObject({
      released: false,
      actualReleaseAt: null,
      daysLate: null,
    });
  });

  it('splits stories into delivered and pending', async () => {
    const view = await service.releaseCandidates('42');
    expect(view![0]).toMatchObject({ storiesDelivered: 2, storiesTotal: 5 });
    expect(view![0].stories).toContainEqual({
      key: 'ACT-4225',
      title: 'Appointment reschedule notification',
      delivered: false,
    });
  });

  // An epic is a container, not a deliverable, and a subtask carries its
  // parent's release without adding any work the parent doesn't already
  // report — counting either would misstate the RC's scope list.
  it('excludes epics and subtasks from the RC scope list', async () => {
    story.findMany.mockResolvedValue([
      ...defaultReleaseCandidateItems(),
      {
        externalKey: 'ACT-EPIC1',
        type: 'epic',
        title: 'Appointment scheduling epic',
        statusCategory: 'done',
        releases: ['RC1'],
        affectsReleases: [],
        priority: null,
      },
      {
        externalKey: 'ACT-SUB1',
        type: 'subtask',
        title: 'Subtask of ACT-4221',
        statusCategory: 'done',
        releases: ['RC1'],
        affectsReleases: [],
        priority: null,
      },
    ]);
    const view = await service.releaseCandidates('42');
    expect(view![0].storiesTotal).toBe(5);
    expect(view![0].stories.map((s) => s.key)).toEqual(
      expect.not.arrayContaining(['ACT-EPIC1', 'ACT-SUB1']),
    );
  });

  it('counts bugs by Affects Version and says so', async () => {
    const view = await service.releaseCandidates('42');
    expect(view![0].bugSource).toBe('affects-version');
    expect(view![0].bugsByPriority).toEqual([
      { priority: 'Highest', count: 3 },
      { priority: 'High', count: 6 },
      { priority: 'Medium', count: 0 },
      { priority: 'Low', count: 0 },
      { priority: 'Lowest', count: 0 },
    ]);
  });

  // Stories collected before Affects Version was requested carry none. The
  // fallback keeps the panel useful, and the label keeps it honest about
  // which question the number answers.
  it('falls back to fixVersion and labels the fallback when no story carries an affects version', async () => {
    story.findMany.mockResolvedValue([
      {
        externalKey: 'ACT-1',
        type: 'bug',
        priority: 'High',
        releases: ['RC1'],
        affectsReleases: [],
      },
    ]);
    const view = await service.releaseCandidates('42');
    expect(view![0].bugSource).toBe('fix-version-fallback');
    // Every level, zeros included — an RC card's bug axis has to stay the same
    // shape from RC1 to RC3 for the same reason a sprint's does.
    expect(view![0].bugsByPriority).toEqual([
      { priority: 'Highest', count: 0 },
      { priority: 'High', count: 1 },
      { priority: 'Medium', count: 0 },
      { priority: 'Low', count: 0 },
      { priority: 'Lowest', count: 0 },
    ]);
  });

  it('carries a null test-execution block for the panel placeholder', async () => {
    const view = await service.releaseCandidates('42');
    expect(view![0].testExecution).toBeNull();
  });

  // Isolation is tested, not assumed — same pattern as every other read above.
  it('scopes every query by the tenant from the request context', async () => {
    tenantContext.requireTenantId.mockReturnValue('t-other');
    planning.findSprintByExternalId.mockImplementation(
      async (tenantId: string, externalId: string) =>
        tenantId === 't-other' && externalId === '42' ? defaultSprint() : null,
    );

    await service.releaseCandidates('42');

    expect(planning.findSprintByExternalId).toHaveBeenCalledWith(
      't-other',
      '42',
    );
    expect(story.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 't-other' }),
      }),
    );
    expect(release.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 't-other' }),
      }),
    );
  });

  it('returns null for a sprint id belonging to another tenant', async () => {
    tenantContext.requireTenantId.mockReturnValue('t-other');

    const view = await service.releaseCandidates('42');

    expect(planning.findSprintByExternalId).toHaveBeenCalledWith(
      't-other',
      '42',
    );
    expect(view).toBeNull();
    expect(story.findMany).not.toHaveBeenCalled();
    expect(release.findMany).not.toHaveBeenCalled();
  });

  // This panel needs only `sprint.projectKey` — not even `win.from`/`win.to`
  // — so it must reach the sprint directly rather than through
  // `sprintWindow()`, and it must never pay for the ticket-linked GitHub
  // read (`linkedWork`).
  it('never reads ticket-linked GitHub work, which this panel does not need', async () => {
    await service.releaseCandidates('42');
    expect(correlation.prRefsByStoryId).not.toHaveBeenCalled();
  });

  // `window()` gates on `sprint.startAt`, which this panel has no use for —
  // it reports release scope, not a date-bounded window. A sprint with no
  // recorded start date must still show its release candidates, not 404 a
  // panel that never dereferences a date.
  it('reports release candidates for a sprint with no recorded start date', async () => {
    planning.findSprintByExternalId.mockResolvedValue({
      ...defaultSprint(),
      startAt: null,
    } as unknown as Awaited<
      ReturnType<PlanningService['findSprintByExternalId']>
    >);
    const view = await service.releaseCandidates('42');
    expect(view).not.toBeNull();
    expect(view!.map((r) => r.name)).toEqual(['RC1', 'RC2', 'RC3']);
  });
});
