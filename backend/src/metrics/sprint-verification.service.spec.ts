import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  SprintVerificationService,
  normalizeProjects,
  refKind,
} from './sprint-verification.service';

const SHA = 'a'.repeat(40);
const RUN = '01JFZ0000000000000000000AA';

function run(over: Record<string, unknown> = {}) {
  return {
    id: RUN,
    tenantId: 't1',
    sprintExternalId: '42',
    projects: ['ACT'],
    scopeKey: 'ACT',
    actorUserId: 'u1',
    status: 'discrepancies',
    activeSlot: null,
    requestedAt: new Date('2026-12-21T10:00:00Z'),
    startedAt: new Date('2026-12-21T10:01:00Z'),
    finishedAt: new Date('2026-12-21T10:05:00Z'),
    asOf: new Date('2026-12-21T10:01:00Z'),
    window: null,
    definitionVersion: 'sprint_commit_activity@2026-12-21',
    summary: { codes: { not_collected: 1, link_differs: 1 } },
    items: [
      [4, 'not_collected', `acme/api@${SHA}`],
      [8, 'pr_not_collected', 'acme/api#5'],
      [2, 'jira_unmapped', 'jira:acc-9'],
    ],
    unverified: [],
    coverage: {},
    error: null,
    ...over,
  };
}

function build(
  opts: { strict?: boolean; prodWorker?: boolean; appRole?: string } = {},
) {
  const rows = new Map<string, ReturnType<typeof run>>([[RUN, run()]]);
  const prisma = {
    sprintVerificationRun: {
      create: jest.fn(async () => ({})),
      findFirst: jest.fn(
        async ({ where }: { where: { id?: string; tenantId: string } }) => {
          const row = where.id ? rows.get(where.id) : undefined;
          return row && row.tenantId === where.tenantId ? row : null;
        },
      ),
      findMany: jest.fn(async () => [...rows.values()]),
      count: jest.fn(async () => 0),
      updateMany: jest.fn(
        async (_arg: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => ({ count: 1 }),
      ),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
  };
  const audit = {
    record: jest.fn(),
    ...(opts.strict === false ? {} : { recordStrict: jest.fn(async () => {}) }),
  };
  const config = {
    get: jest.fn((k: string) =>
      k === 'appRole' ? (opts.appRole ?? 'worker') : 'production',
    ),
  };
  const planning = {
    findSprintByExternalId: jest.fn(async (t: string, id: string) =>
      t === 't1' && id === '42'
        ? {
            externalId: '42',
            startAt: new Date('2026-12-01'),
            connectionId: 'c1',
          }
        : null,
    ),
    findByKeys: jest.fn(async () => []),
  };
  const code = {
    findCommitsByShas: jest.fn(async () => []),
    repoIdsByName: jest.fn(async () => new Map()),
    findPullRequestsByNumbers: jest.fn(async () => []),
  };
  const github = {
    lookupCommits: jest.fn(async () => [
      { repoFullName: 'acme/api', sha: SHA, status: 'not_found' },
    ]),
    describePull: jest.fn(async () => undefined),
    verifySprint: jest.fn(),
  };
  const jira = { describeIssue: jest.fn(), readSprint: jest.fn() };
  const detail = { commitActivityRecords: jest.fn() };
  const tenantContext = {
    runWithTenant: jest.fn((_t: string, fn: () => unknown) => fn()),
  };
  const service = new SprintVerificationService(
    prisma as never,
    config as never,
    tenantContext as never,
    planning as never,
    code as never,
    detail as never,
    github as never,
    jira as never,
    audit as never,
  );
  return { service, prisma, audit, github, jira, detail, rows, config };
}

describe('SprintVerificationService', () => {
  it('normalizes the scope and refuses unknown sprints', async () => {
    expect(normalizeProjects([' act', 'NHC', 'ACT', 'bad key!'])).toEqual([
      'ACT',
      'NHC',
    ]);
    const { service } = build();
    await expect(service.start('t1', 'u1', '99', [])).rejects.toBeInstanceOf(
      NotFoundException,
    );
    // Another tenant's sprint is as absent as a missing one.
    await expect(service.start('t2', 'u1', '42', [])).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('queues a run and audits who started it', async () => {
    const { service, prisma, audit } = build();
    const { id } = await service.start('t1', 'u1', '42', ['nhc', 'ACT']);
    expect(prisma.sprintVerificationRun.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id,
        tenantId: 't1',
        projects: ['ACT', 'NHC'],
        scopeKey: 'ACT,NHC',
        status: 'queued',
        activeSlot: 'active',
      }),
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'dashboards.sprint_health.verification.start',
        actorId: 'u1',
      }),
    );
  });

  it('answers 409 with the active run while one runs for the same scope', async () => {
    const { service, prisma } = build();
    prisma.sprintVerificationRun.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'x',
      }),
    );
    prisma.sprintVerificationRun.findFirst.mockResolvedValueOnce({
      id: RUN,
    } as never);
    await expect(
      service.start('t1', 'u1', '42', ['ACT']),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('never returns another tenant’s run', async () => {
    const { service } = build();
    await expect(service.get('t2', RUN)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.items('t2', RUN, {})).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('pages items with their category, metrics and source kind', async () => {
    const { service } = build();
    const page = await service.items('t1', RUN, { metric: 'commits' });
    expect(page.items).toEqual([
      {
        ref: `acme/api@${SHA}`,
        code: 'not_collected',
        category: 'missing_in_db',
        metrics: ['commits'],
        kind: 'commit',
      },
    ]);
    expect(page.total).toBe(1);
    const unmapped = await service.items('t1', RUN, { category: 'unmapped' });
    expect(unmapped.items.map((i) => i.kind)).toEqual(['jira_account']);
    const view = await service.get('t1', RUN);
    expect(view.itemCounts).toEqual({ missing_in_db: 1, unverifiable: 1 });
  });

  it('reads a source record only for a ref the run recorded, auditing strictly first', async () => {
    const { service, audit, github } = build();
    await expect(
      service.source('t1', 'u1', RUN, 'acme/other#1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(github.lookupCommits).not.toHaveBeenCalled();

    const res = await service.source('t1', 'u1', RUN, `acme/api@${SHA}`);
    expect(audit.recordStrict).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'dashboards.sprint_health.verification.source',
        metadata: { ref: `acme/api@${SHA}`, code: 'not_collected' },
      }),
    );
    expect(
      (audit.recordStrict as jest.Mock).mock.invocationCallOrder[0],
    ).toBeLessThan(github.lookupCommits.mock.invocationCallOrder[0]);
    expect(res).toMatchObject({ kind: 'commit', status: 'not_found' });
  });

  it('reads nothing when no strict audit sink is wired', async () => {
    const { service, github } = build({ strict: false });
    await expect(
      service.source('t1', 'u1', RUN, `acme/api@${SHA}`),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(github.lookupCommits).not.toHaveBeenCalled();
  });

  it('classifies refs by shape', () => {
    expect(refKind(`acme/api@${SHA}`)).toBe('commit');
    expect(refKind('acme/api#12')).toBe('pull_request');
    expect(refKind('ACT-12')).toBe('issue');
    expect(refKind('jira:abc')).toBe('jira_account');
  });

  it('runs scheduled work on worker pods only in production', async () => {
    const api = build({ appRole: 'api' });
    await api.service.pickUp();
    expect(api.prisma.sprintVerificationRun.findMany).not.toHaveBeenCalled();
    expect(await api.service.purge()).toBe(0);
  });

  it('claims a queued run only when its tenant has none running, by compare-and-set', async () => {
    const { service, prisma, detail } = build();
    prisma.sprintVerificationRun.findMany.mockResolvedValueOnce([
      { id: 'busy-tenant-run', tenantId: 't9' },
      { id: RUN, tenantId: 't1' },
    ] as never);
    prisma.sprintVerificationRun.count.mockImplementation((async ({
      where,
    }: {
      where: { tenantId: string };
    }) => (where.tenantId === 't9' ? 1 : 0)) as never);
    detail.commitActivityRecords.mockResolvedValue(null);
    await service.pickUp();
    const claims = prisma.sprintVerificationRun.updateMany.mock.calls.filter(
      ([arg]) => arg.where.status === 'queued',
    );
    expect(claims).toEqual([
      [
        {
          where: { id: RUN, status: 'queued' },
          data: expect.objectContaining({ status: 'running' }),
        },
      ],
    ]);
    // The run then failed cleanly, by compare-and-set on `running`.
    expect(prisma.sprintVerificationRun.updateMany).toHaveBeenLastCalledWith({
      where: { id: RUN, tenantId: 't1', status: 'running' },
      data: expect.objectContaining({ status: 'failed', activeSlot: null }),
    });
  });

  it('marks a run abandoned once it is far past its time budget', async () => {
    const { service, prisma } = build();
    prisma.sprintVerificationRun.findMany.mockResolvedValueOnce([] as never);
    await service.pickUp();
    expect(prisma.sprintVerificationRun.updateMany).toHaveBeenCalledWith({
      where: { status: 'running', startedAt: { lt: expect.any(Date) } },
      data: expect.objectContaining({ status: 'failed', activeSlot: null }),
    });
  });

  it('purges finished runs past retention and audits the count per tenant', async () => {
    const { service, prisma, audit } = build();
    prisma.sprintVerificationRun.findMany.mockResolvedValueOnce([
      { id: 'old', tenantId: 't1' },
    ] as never);
    prisma.sprintVerificationRun.deleteMany.mockResolvedValueOnce({ count: 1 });
    const now = new Date('2028-12-21T00:00:00Z');
    expect(await service.purge(now)).toBe(1);
    expect(prisma.sprintVerificationRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          requestedAt: { lt: new Date(now.getTime() - 730 * 86_400_000) },
          activeSlot: null,
        },
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 't1',
        action: 'dashboards.sprint_health.verification.purge',
        metadata: expect.objectContaining({ deleted: 1 }),
      }),
    );
  });

  it('executes a run end to end and stores identifiers, never names', async () => {
    const { service, prisma, detail, github, jira } = build();
    const commit = {
      sha: SHA,
      repoFullName: 'acme/api',
      parentCount: 1,
      committedAt: new Date('2026-12-02T00:00:00Z'),
      authorLogin: 'dev-login',
      authorEmail: null,
    };
    detail.commitActivityRecords.mockResolvedValue({
      view: {
        committers: 1,
        assignees: 1,
        commits: 1,
        prsRaised: 0,
        prsReviewed: 0,
        avgHoursToFirstReview: null,
        linkage: { truncated: false },
      },
      sprint: { connectionId: 'c1', endAt: new Date('2027-01-01') },
      window: {
        from: new Date('2026-12-01T00:00:00Z'),
        to: new Date('2026-12-21T00:00:00Z'),
      },
      sprintKeys: ['ACT-1'],
      commits: [commit],
      firstSeenBranches: new Map(),
      prs: [],
      assignedIssues: [
        {
          key: 'ACT-1',
          type: 'subtask',
          carried: false,
          assigneeLogin: 'acc-1',
          assigneeName: 'Alice Person',
        },
      ],
      people: {
        population: 'everyone',
        committerKey: (d: string) => d,
        assigneeKey: (a: { login: string | null }) => a.login,
      },
      attribute: () => ({ developer: 'dev-1', mapped: true, counted: true }),
      bridge: () => 'dev-1',
    });
    github.verifySprint.mockResolvedValue({
      commits: [
        {
          ...commit,
          message: 'ACT-1 work',
          committedAt: '2026-12-02T00:00:00Z',
          branches: [],
          pullRequests: [],
        },
      ],
      pullRequests: [],
      unverified: [],
      coverage: { syncedThrough: { 'acme/api': '2026-12-21T00:00:00Z' } },
    });
    jira.readSprint.mockResolvedValue({
      issues: [
        {
          key: 'ACT-1',
          type: 'subtask',
          projectKey: 'ACT',
          // Finished, as sub-tasks usually are here, with no resolution date.
          status: 'Done',
          statusCategory: 'done',
          assigneeAccountId: 'acc-1',
          assigneeName: 'Alice Person',
        },
      ],
      complete: true,
      unverified: [],
      requests: 1,
      syncedThrough: '2026-12-21T00:00:00Z',
    });

    await service.execute(RUN, 't1');

    const final = prisma.sprintVerificationRun.updateMany.mock.calls.at(-1)![0];
    expect(final.where).toEqual({ id: RUN, tenantId: 't1', status: 'running' });
    expect(final.data.status).toBe('match');
    expect(final.data.items).toEqual([]);
    expect(JSON.stringify(final.data)).not.toMatch(/Alice|dev-login/);
    expect(jira.readSprint).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 't1', connectionId: 'c1' }),
    );
  });
});
