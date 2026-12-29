import {
  CodeCommitBranchObservedPayload,
  CodeCommitPayload,
  CodePullRequestPayload,
} from '../../common/events/contracts';
import { DomainEvent } from '../../common/events/domain-event';
import { EventBus } from '../../common/events/event-bus';
import { EventTypes } from '../../common/events/event-types';
import { PrismaService } from '../../database/prisma.service';
import { branchKey, CodeService } from './code.service';

describe('CodeService.listCommits', () => {
  it('windows by committedAt (not authoredAt) and orders by committedAt desc', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = { commit: { findMany } } as unknown as PrismaService;
    const eventBus = { subscribe: jest.fn() } as unknown as EventBus;
    const service = new CodeService(prisma, eventBus);

    const from = new Date('2026-06-01T00:00:00.000Z');
    const to = new Date('2026-06-30T00:00:00.000Z');
    await service.listCommits('tenant-a', {
      from,
      to,
      authorLogins: ['jdoe'],
    });

    expect(findMany).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-a',
        authorLogin: { in: ['jdoe'] },
        committedAt: { gte: from, lte: to },
      },
      orderBy: { committedAt: 'desc' },
      // limit + 1: the extra row is how the read knows it was truncated.
      take: 20_001,
    });
  });
});

describe('CodeService — PR commit messages', () => {
  function setup() {
    const upsert = jest.fn().mockResolvedValue({});
    const prisma = {
      pullRequest: { upsert },
      commit: { upsert: jest.fn() },
    } as unknown as PrismaService;
    const handlers: ((
      e: DomainEvent<CodePullRequestPayload>,
    ) => Promise<void>)[] = [];
    const eventBus = {
      subscribe: jest.fn((_t: string, fn: never) => handlers.push(fn)),
    } as unknown as EventBus;
    const service = new CodeService(prisma, eventBus);
    service.onModuleInit();
    return { upsert, handle: handlers[0] };
  }

  function prEvent(
    payload: Partial<CodePullRequestPayload>,
  ): DomainEvent<CodePullRequestPayload> {
    return {
      type: EventTypes.CODE_PR_OPENED,
      tenantId: 'tenant-a',
      connectionId: 'conn_1',
      sourceEventIds: ['evt_1'],
      occurredAt: new Date('2026-06-05T00:00:00.000Z'),
      payload: {
        repoId: '9001',
        repoFullName: 'acme/payments',
        externalNumber: '4521',
        title: 'fix capture',
        branch: 'fix/capture',
        state: 'open',
        ...payload,
      },
    };
  }

  it('persists collected commit messages', async () => {
    const { upsert, handle } = setup();

    await handle(prEvent({ commitMessages: ['PAY-2231 guard capture'] }));

    const arg = upsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect(arg.create.commitMessages).toEqual(['PAY-2231 guard capture']);
    expect(arg.update.commitMessages).toEqual(['PAY-2231 guard capture']);
  });

  it('never overwrites stored commit messages with an empty list', async () => {
    const { upsert, handle } = setup();

    // An event from a path that doesn't collect them (a webhook payload, or a
    // PR the enrich budget didn't reach). Writing [] here would silently
    // un-correlate the PR, and re-collecting costs a dedicated API call.
    await handle(prEvent({ commitMessages: [] }));

    const arg = upsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect(arg.update).not.toHaveProperty('commitMessages');
    expect(arg.create.commitMessages).toEqual([]);
  });

  it('never overwrites stored line stats with zeros from an event that did not carry them', async () => {
    // Stats come from the PR detail call (or the PR-stats reconciler, which
    // writes them directly). A replayed or list-only event without them must
    // leave them alone (api/README.md §12 #76) — writing 0 erased them for good.
    const { upsert, handle } = setup();

    await handle(prEvent({}));

    const arg = upsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect(arg.update).not.toHaveProperty('additions');
    expect(arg.update).not.toHaveProperty('deletions');
    expect(arg.update).not.toHaveProperty('changedFiles');
    expect(arg.create).toMatchObject({
      additions: 0,
      deletions: 0,
      changedFiles: 0,
    });
  });

  it('writes line stats an event does carry', async () => {
    const { upsert, handle } = setup();
    await handle(prEvent({ additions: 12, deletions: 3, changedFiles: 2 }));
    const arg = upsert.mock.calls[0][0] as {
      update: Record<string, unknown>;
    };
    expect(arg.update).toMatchObject({
      additions: 12,
      deletions: 3,
      changedFiles: 2,
    });
  });
});

describe('CodeService — commit parent count', () => {
  function setup() {
    const upsert = jest.fn().mockResolvedValue({});
    const prisma = {
      pullRequest: { upsert: jest.fn() },
      commit: { upsert },
    } as unknown as PrismaService;
    const handlers = new Map<
      string,
      (e: DomainEvent<CodeCommitPayload>) => Promise<void>
    >();
    const eventBus = {
      subscribe: jest.fn((t: string, fn: never) => handlers.set(t, fn)),
    } as unknown as EventBus;
    new CodeService(prisma, eventBus).onModuleInit();
    return { upsert, handle: handlers.get(EventTypes.CODE_COMMIT_PUSHED)! };
  }

  const event = (
    payload: Partial<CodeCommitPayload>,
  ): DomainEvent<CodeCommitPayload> => ({
    type: EventTypes.CODE_COMMIT_PUSHED,
    tenantId: 'tenant-a',
    connectionId: 'conn_1',
    sourceEventIds: ['evt_1'],
    occurredAt: new Date('2026-10-14T05:00:00.000Z'),
    payload: {
      repoId: '9001',
      repoFullName: 'acme/payments',
      sha: 'abc123',
      message: 'Merge pull request #7',
      authoredAt: '2026-10-14T05:00:00.000Z',
      ...payload,
    },
  });

  it('stores the parent count when the event carries one', async () => {
    const { upsert, handle } = setup();
    await handle(event({ parentCount: 2 }));
    const arg = upsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect(arg.create.parentCount).toBe(2);
    expect(arg.update.parentCount).toBe(2);
  });

  it('never nulls a known parent count from an event that lacks one (a push webhook)', async () => {
    const { upsert, handle } = setup();
    await handle(event({}));
    const arg = upsert.mock.calls[0][0] as { update: Record<string, unknown> };
    expect(arg.update).not.toHaveProperty('parentCount');
  });
});

describe('CodeService — branch tracking', () => {
  function setup() {
    const commitBranch = {
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findMany: jest.fn().mockResolvedValue([]),
    };
    const pullRequest = { findMany: jest.fn().mockResolvedValue([]) };
    const prisma = {
      commitBranch,
      pullRequest,
      commit: { upsert: jest.fn() },
    } as unknown as PrismaService;
    const handlers = new Map<
      string,
      (e: DomainEvent<CodeCommitBranchObservedPayload>) => Promise<void>
    >();
    const eventBus = {
      subscribe: jest.fn((t: string, fn: never) => handlers.set(t, fn)),
    } as unknown as EventBus;
    const service = new CodeService(prisma, eventBus);
    service.onModuleInit();
    return {
      service,
      commitBranch,
      pullRequest,
      handle: handlers.get(EventTypes.CODE_COMMIT_BRANCH_OBSERVED)!,
    };
  }

  const event = (
    observedAt: string,
  ): DomainEvent<CodeCommitBranchObservedPayload> => ({
    type: EventTypes.CODE_COMMIT_BRANCH_OBSERVED,
    tenantId: 'tenant-a',
    connectionId: 'conn_1',
    sourceEventIds: ['evt_1'],
    occurredAt: new Date(observedAt),
    payload: {
      repoId: '9002',
      repoFullName: 'acme/ehr',
      branch: 'feat-x',
      sha: 'abc',
      observedAt,
    },
  });

  it('creates the link once, tenant-scoped, and only ever moves firstSeenAt earlier', async () => {
    const { handle, commitBranch } = setup();
    await handle(event('2026-10-19T05:00:00.000Z'));
    const key = {
      tenantId: 'tenant-a',
      repoId: '9002',
      branch: 'feat-x',
      sha: 'abc',
    };
    expect(commitBranch.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_repoId_branch_sha: key },
        create: expect.objectContaining({
          ...key,
          repoFullName: 'acme/ehr',
          firstSeenAt: new Date('2026-10-19T05:00:00.000Z'),
        }),
        update: { repoFullName: 'acme/ehr' },
      }),
    );
    expect(commitBranch.updateMany).toHaveBeenCalledWith({
      where: {
        ...key,
        firstSeenAt: { gt: new Date('2026-10-19T05:00:00.000Z') },
      },
      data: { firstSeenAt: new Date('2026-10-19T05:00:00.000Z') },
    });
  });

  it('reads branch links per repo id, tenant-scoped, and none for no commits', async () => {
    const { service, commitBranch } = setup();
    expect(await service.branchesForCommits('tenant-a', [])).toEqual([]);
    expect(commitBranch.findMany).not.toHaveBeenCalled();
    // Two generations of one name (ADR-0015) are two repos.
    await service.branchesForCommits('tenant-a', [
      { repoId: '1359746320', sha: 'a' },
      { repoId: '1359746320', sha: 'b' },
      { repoId: '1446771523', sha: 'a' },
    ]);
    const arg = commitBranch.findMany.mock.calls[0][0];
    expect(arg.where).toEqual({
      tenantId: 'tenant-a',
      OR: [
        { repoId: '1359746320', sha: { in: ['a', 'b'] } },
        { repoId: '1446771523', sha: { in: ['a'] } },
      ],
    });
    expect(arg.select).toMatchObject({ repoId: true, repoFullName: true });
  });

  it('labels a branch merged over open over closed', async () => {
    const { service, pullRequest } = setup();
    pullRequest.findMany.mockResolvedValue([
      { repoFullName: 'acme/ehr', branch: 'x', state: 'closed' },
      { repoFullName: 'acme/ehr', branch: 'x', state: 'merged' },
      { repoFullName: 'acme/ehr', branch: 'y', state: 'closed' },
      { repoFullName: 'acme/ehr', branch: 'y', state: 'open' },
      { repoFullName: 'acme/ehr', branch: 'z', state: 'closed' },
    ]);
    const m = await service.pullStatusByBranch('tenant-a', [
      { repoFullName: 'acme/ehr', branch: 'x' },
      { repoFullName: 'acme/ehr', branch: 'y' },
      { repoFullName: 'acme/ehr', branch: 'z' },
    ]);
    expect(m.get(branchKey('acme/ehr', 'x'))).toBe('merged');
    expect(m.get(branchKey('acme/ehr', 'y'))).toBe('open');
    expect(m.get(branchKey('acme/ehr', 'z'))).toBe('closed');
    expect(pullRequest.findMany.mock.calls[0][0].where.tenantId).toBe(
      'tenant-a',
    );
  });
});

describe('CodeService — Copilot usage projection (ADR-0012)', () => {
  function setup(existing: { collectedAt: Date } | null = null) {
    const usage = {
      findUnique: jest.fn().mockResolvedValue(existing),
      upsert: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockReturnValue('deleteMany'),
      findMany: jest.fn().mockResolvedValue([]),
    };
    const reportDay = {
      findUnique: jest.fn().mockResolvedValue(existing),
      upsert: jest.fn().mockReturnValue('upsert'),
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
    };
    const seat = {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          existing ? { observedAt: existing.collectedAt } : null,
        ),
      deleteMany: jest.fn().mockReturnValue('seatDelete'),
      createMany: jest.fn().mockReturnValue('seatCreate'),
      findMany: jest.fn().mockResolvedValue([]),
    };
    const $transaction = jest.fn().mockResolvedValue([]);
    const prisma = {
      copilotUsageDay: usage,
      copilotReportDay: reportDay,
      copilotSeat: seat,
      $transaction,
    } as unknown as PrismaService;
    const handlers = new Map<
      string,
      (e: DomainEvent<never>) => Promise<void>
    >();
    const eventBus = {
      subscribe: jest.fn((t: string, fn: never) => handlers.set(t, fn)),
    } as unknown as EventBus;
    const service = new CodeService(prisma, eventBus);
    service.onModuleInit();
    return { service, usage, reportDay, seat, $transaction, handlers };
  }

  function event<T>(type: string, payload: T): DomainEvent<never> {
    return {
      type,
      tenantId: 'tenant-a',
      connectionId: 'cfg_1',
      sourceEventIds: ['raw_1'],
      occurredAt: new Date('2026-10-12T00:00:00Z'),
      payload: payload as never,
    };
  }

  const usagePayload = {
    org: 'acme',
    day: '2026-10-12',
    githubUserId: 42,
    login: 'asha',
    interactions: 7,
    generations: 20,
    acceptances: 9,
    locSuggestedAdd: 300,
    locSuggestedDelete: 10,
    locAdded: 120,
    locDeleted: 4,
    usedAgent: true,
    usedChat: true,
    usedCli: false,
    usedCodingAgent: false,
    aiCreditsUsed: null,
    collectedAt: '2026-10-15T04:30:00.000Z',
    record: {},
  };

  it('upserts a user-day keyed by tenant, org, day and GitHub user id', async () => {
    const { usage, handlers } = setup();
    await handlers.get(EventTypes.CODE_COPILOT_USAGE_REPORTED)!(
      event(EventTypes.CODE_COPILOT_USAGE_REPORTED, usagePayload),
    );
    expect(usage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId_org_day_githubUserId: {
            tenantId: 'tenant-a',
            org: 'acme',
            day: new Date('2026-10-12T00:00:00.000Z'),
            githubUserId: BigInt(42),
          },
        },
        update: expect.objectContaining({ locAdded: 120, rawEventId: 'raw_1' }),
      }),
    );
  });

  it('ignores a replay older than the stored reading (last-wins)', async () => {
    const { usage, handlers } = setup({
      collectedAt: new Date('2026-10-16T04:30:00.000Z'),
    });
    await handlers.get(EventTypes.CODE_COPILOT_USAGE_REPORTED)!(
      event(EventTypes.CODE_COPILOT_USAGE_REPORTED, usagePayload),
    );
    expect(usage.upsert).not.toHaveBeenCalled();
  });

  it('a report-day marker drops users the restated report no longer lists', async () => {
    const { usage, $transaction, handlers } = setup();
    await handlers.get(EventTypes.CODE_COPILOT_REPORT_DAY_COLLECTED)!(
      event(EventTypes.CODE_COPILOT_REPORT_DAY_COLLECTED, {
        org: 'acme',
        day: '2026-10-12',
        userCount: 1,
        githubUserIds: [42],
        collectedAt: '2026-10-15T04:30:00.000Z',
      }),
    );
    expect(usage.deleteMany).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-a',
        org: 'acme',
        day: new Date('2026-10-12T00:00:00.000Z'),
        githubUserId: { notIn: [BigInt(42)] },
      },
    });
    expect($transaction).toHaveBeenCalledWith(['upsert', 'deleteMany']);
  });

  it('replaces the seat snapshot whole, within the tenant', async () => {
    const { seat, $transaction, handlers } = setup();
    await handlers.get(EventTypes.CODE_COPILOT_SEATS_OBSERVED)!(
      event(EventTypes.CODE_COPILOT_SEATS_OBSERVED, {
        org: 'acme',
        observedAt: '2026-10-15T04:30:00.000Z',
        seats: [{ githubUserId: 42, login: 'asha' }],
      }),
    );
    expect(seat.deleteMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-a', org: 'acme' },
    });
    expect(seat.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({ tenantId: 'tenant-a', login: 'asha' }),
        ],
      }),
    );
    expect($transaction).toHaveBeenCalledWith(['seatDelete', 'seatCreate']);
  });

  it('every read is scoped to the asking tenant', async () => {
    // Tenant isolation: the reads take the tenant as their first predicate, so
    // tenant B's rows can never satisfy a tenant A query.
    const { service, usage, reportDay, seat } = setup();
    await service.copilotUsageRows('tenant-a', '2026-10-01', '2026-10-14');
    await service.copilotSeatLogins('tenant-a');
    await service.copilotCoverage('tenant-a', '2026-10-01', '2026-10-14');
    for (const call of [
      ...usage.findMany.mock.calls,
      ...seat.findMany.mock.calls,
      ...reportDay.groupBy.mock.calls,
      ...reportDay.findMany.mock.calls,
    ]) {
      expect((call[0] as { where: { tenantId: string } }).where.tenantId).toBe(
        'tenant-a',
      );
    }
    expect(usage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: 'tenant-a',
          day: {
            gte: new Date('2026-10-01T00:00:00.000Z'),
            lte: new Date('2026-10-14T00:00:00.000Z'),
          },
        },
      }),
    );
  });

  it('reports "never collected" distinctly from "collected, through a day"', async () => {
    const { service, reportDay } = setup();
    await expect(
      service.copilotCoverage('tenant-a', '2026-10-01', '2026-10-14'),
    ).resolves.toEqual({
      collected: false,
      coveredThrough: null,
      reportDaysInWindow: 0,
      orgs: [],
    });
    reportDay.groupBy.mockResolvedValue([
      {
        org: 'athmahealth',
        _max: { day: new Date('2026-10-13T00:00:00.000Z') },
      },
    ]);
    reportDay.findMany.mockResolvedValue(
      Array.from({ length: 13 }, () => ({ day: new Date() })),
    );
    await expect(
      service.copilotCoverage('tenant-a', '2026-10-01', '2026-10-14'),
    ).resolves.toEqual({
      collected: true,
      coveredThrough: '2026-10-13',
      reportDaysInWindow: 13,
      orgs: ['athmahealth'],
    });
  });

  it('is only as fresh as the organisation furthest behind', async () => {
    const { service, reportDay } = setup();
    reportDay.groupBy.mockResolvedValue([
      { org: 'NHWebsite', _max: { day: new Date('2026-10-09T00:00:00.000Z') } },
      {
        org: 'athmahealth',
        _max: { day: new Date('2026-10-13T00:00:00.000Z') },
      },
    ]);
    const c = await service.copilotCoverage(
      'tenant-a',
      '2026-10-01',
      '2026-10-14',
    );
    expect(c.coveredThrough).toBe('2026-10-09');
    expect(c.orgs).toEqual(['NHWebsite', 'athmahealth']);
  });
});

/**
 * Activity verification's identity lookups deliberately drop the author and
 * date predicates — which makes the tenant predicate the only thing standing
 * between one tenant's verification and another tenant's rows.
 */
describe('CodeService — verification lookups are tenant-scoped', () => {
  function setup() {
    const commit = { findMany: jest.fn().mockResolvedValue([]) };
    const pullRequest = { findMany: jest.fn().mockResolvedValue([]) };
    const prReview = { findMany: jest.fn().mockResolvedValue([]) };
    const prisma = {
      commit,
      pullRequest,
      prReview,
    } as unknown as PrismaService;
    const eventBus = { subscribe: jest.fn() } as unknown as EventBus;
    return {
      service: new CodeService(prisma, eventBus),
      commit,
      pullRequest,
      prReview,
    };
  }

  it('findCommitsByShas filters by tenant and de-duplicates SHAs', async () => {
    const { service, commit } = setup();
    await service.findCommitsByShas('tenant-a', ['s1', 's1', 's2']);
    expect(commit.findMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-a', sha: { in: ['s1', 's2'] } },
    });
  });

  it('findPullRequestsByNumbers filters by tenant, grouped by repo id', async () => {
    const { service, pullRequest } = setup();
    await service.findPullRequestsByNumbers('tenant-a', [
      { repoId: '1446771523', externalNumber: '1' },
      { repoId: '1446771523', externalNumber: '2' },
    ]);
    expect(pullRequest.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-a',
        OR: [{ repoId: '1446771523', externalNumber: { in: ['1', '2'] } }],
      },
    });
    await expect(
      service.findPullRequestsByNumbers('tenant-a', []),
    ).resolves.toEqual([]);
  });

  it('findReviewsByExternalIds and listReviewsByReviewer filter by tenant', async () => {
    const { service, prReview } = setup();
    await service.findReviewsByExternalIds('tenant-a', ['r1']);
    expect(prReview.findMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-a', externalId: { in: ['r1'] } },
    });
    const from = new Date('2026-10-01T00:00:00Z');
    const to = new Date('2026-10-28T00:00:00Z');
    await service.listReviewsByReviewer('tenant-a', ['dev'], from, to);
    expect(prReview.findMany).toHaveBeenLastCalledWith({
      where: {
        tenantId: 'tenant-a',
        isBot: false,
        reviewerLogin: { in: ['dev'] },
        submittedAt: { gte: from, lte: to },
      },
      orderBy: { submittedAt: 'desc' },
    });
  });
});

describe('CodeService — repository id (ADR-0015)', () => {
  function setup() {
    const prisma = {
      pullRequest: {
        upsert: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      prReview: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      commit: {
        upsert: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      commitBranch: {
        upsert: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const handlers = new Map<string, (e: never) => Promise<void>>();
    const eventBus = {
      subscribe: jest.fn((t: string, fn: never) => handlers.set(t, fn)),
    } as unknown as EventBus;
    new CodeService(
      prisma as unknown as PrismaService,
      eventBus,
    ).onModuleInit();
    return { prisma, handlers };
  }
  const base = {
    tenantId: 'tenant_a',
    connectionId: 'c1',
    sourceEventIds: ['r1'],
    occurredAt: new Date('2026-11-06T00:00:00Z'),
  };

  it('writes repoId on a new PR, its reviews, commits and branch links', async () => {
    const { prisma, handlers } = setup();
    await handlers.get(EventTypes.CODE_PR_OPENED)!({
      ...base,
      type: EventTypes.CODE_PR_OPENED,
      payload: {
        repoId: '1446771523',
        repoFullName: 'athmahealth/cssd',
        externalNumber: '1',
        title: 't',
        branch: 'b',
        state: 'open',
        reviews: [
          {
            externalId: 'rv1',
            isBot: false,
            state: 'approved',
            hasBody: false,
            submittedAt: '2026-11-06T00:00:00Z',
          },
        ],
      },
    } as never);
    await handlers.get(EventTypes.CODE_COMMIT_PUSHED)!({
      ...base,
      type: EventTypes.CODE_COMMIT_PUSHED,
      payload: {
        repoId: '1446771523',
        repoFullName: 'athmahealth/cssd',
        sha: 's1',
        message: 'm',
        authoredAt: '2026-11-06T00:00:00Z',
      },
    } as never);
    await handlers.get(EventTypes.CODE_COMMIT_BRANCH_OBSERVED)!({
      ...base,
      type: EventTypes.CODE_COMMIT_BRANCH_OBSERVED,
      payload: {
        repoId: '1446771523',
        repoFullName: 'athmahealth/cssd',
        branch: 'b',
        sha: 's1',
        observedAt: '2026-11-06T00:00:00Z',
      },
    } as never);

    const create = (m: jest.Mock) =>
      (m.mock.calls[0][0] as { create: { repoId?: string } }).create;
    expect(create(prisma.pullRequest.upsert).repoId).toBe('1446771523');
    expect(create(prisma.commit.upsert).repoId).toBe('1446771523');
    expect(create(prisma.commitBranch.upsert).repoId).toBe('1446771523');
    const reviews = (
      prisma.prReview.createMany.mock.calls[0][0] as {
        data: { repoId?: string }[];
      }
    ).data;
    expect(reviews[0].repoId).toBe('1446771523');
  });

  it('keys the upsert on repoId and relabels repoFullName on update (rename)', async () => {
    const { prisma, handlers } = setup();
    await handlers.get(EventTypes.CODE_PR_OPENED)!({
      ...base,
      type: EventTypes.CODE_PR_OPENED,
      payload: {
        repoId: '2',
        repoFullName: 'o/renamed',
        externalNumber: '9',
        title: 't',
        branch: 'b',
        state: 'open',
      },
    } as never);
    const arg = prisma.pullRequest.upsert.mock.calls[0][0] as {
      where: unknown;
      update: Record<string, unknown>;
    };
    expect(arg.where).toEqual({
      tenantId_repoId_externalNumber: {
        tenantId: 'tenant_a',
        repoId: '2',
        externalNumber: '9',
      },
    });
    expect(arg.update.repoFullName).toBe('o/renamed');
    expect(arg.update).not.toHaveProperty('repoId');
  });

  it("a recreated repo's PR #1 is a different row from the deleted repo's PR #1", async () => {
    const { prisma, handlers } = setup();
    for (const [repoId, title] of [
      ['1359746320', 'old'],
      ['1446771523', 'new'],
    ]) {
      await handlers.get(EventTypes.CODE_PR_OPENED)!({
        ...base,
        type: EventTypes.CODE_PR_OPENED,
        payload: {
          repoId,
          repoFullName: 'athmahealth/cssd',
          externalNumber: '1',
          title,
          branch: 'b',
          state: 'open',
        },
      } as never);
    }
    const wheres = prisma.pullRequest.upsert.mock.calls.map(
      (c) =>
        (
          c[0] as {
            where: {
              tenantId_repoId_externalNumber: {
                tenantId: string;
                repoId: string;
              };
            };
          }
        ).where.tenantId_repoId_externalNumber,
    );
    // Same name + number, different repo ids: two distinct keys, so the
    // second event cannot overwrite the first.
    expect(wheres.map((w) => w.repoId)).toEqual(['1359746320', '1446771523']);
    expect(wheres.every((w) => w.tenantId === 'tenant_a')).toBe(true);
  });

  it('rejects a code event without repoId', async () => {
    const { prisma, handlers } = setup();
    const noId = { repoFullName: 'o/r' };
    await expect(
      handlers.get(EventTypes.CODE_PR_OPENED)!({
        ...base,
        type: EventTypes.CODE_PR_OPENED,
        payload: {
          ...noId,
          externalNumber: '1',
          title: 't',
          branch: 'b',
          state: 'open',
        },
      } as never),
    ).rejects.toThrow(/repoId/);
    await expect(
      handlers.get(EventTypes.CODE_COMMIT_PUSHED)!({
        ...base,
        type: EventTypes.CODE_COMMIT_PUSHED,
        payload: {
          ...noId,
          sha: 's',
          message: 'm',
          authoredAt: '2026-11-06T00:00:00Z',
        },
      } as never),
    ).rejects.toThrow(/repoId/);
    await expect(
      handlers.get(EventTypes.CODE_COMMIT_BRANCH_OBSERVED)!({
        ...base,
        type: EventTypes.CODE_COMMIT_BRANCH_OBSERVED,
        payload: {
          ...noId,
          branch: 'b',
          sha: 's',
          observedAt: '2026-11-06T00:00:00Z',
        },
      } as never),
    ).rejects.toThrow(/repoId/);
    expect(prisma.pullRequest.upsert).not.toHaveBeenCalled();
    expect(prisma.commit.upsert).not.toHaveBeenCalled();
    expect(prisma.commitBranch.upsert).not.toHaveBeenCalled();
  });
});

/**
 * PR refs on repo id (ADR-0015): athmahealth/cssd was repo 1359746320 until
 * 2026-11-05 and 1446771523 after. A name-keyed read merged the two repos'
 * PR #1; every read here is keyed by id, and names map to ids per generation.
 */
describe('CodeService — PR refs on repo id', () => {
  function setup() {
    const pullRequest = { findMany: jest.fn().mockResolvedValue([]) };
    const prReview = { findMany: jest.fn().mockResolvedValue([]) };
    const prisma = { pullRequest, prReview } as unknown as PrismaService;
    const eventBus = { subscribe: jest.fn() } as unknown as EventBus;
    return {
      service: new CodeService(prisma, eventBus),
      pullRequest,
      prReview,
    };
  }

  it('listReviewsForPullRequests reads by repo id, tenant-scoped', async () => {
    const { service, prReview } = setup();
    await service.listReviewsForPullRequests('tenant-a', [
      { repoId: '1359746320', externalNumber: '1' },
      { repoId: '1446771523', externalNumber: '1' },
    ]);
    expect(prReview.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-a',
        OR: [
          { repoId: '1359746320', externalNumber: { in: ['1'] } },
          { repoId: '1446771523', externalNumber: { in: ['1'] } },
        ],
      },
    });
  });

  it('listPullRequestsByRefs reads id refs by repo id, tenant-scoped', async () => {
    const { service, pullRequest } = setup();
    await service.listPullRequestsByRefs('tenant-a', [
      '1446771523#1',
      '1446771523#2',
      'legacy:acme/old#3',
    ]);
    expect(pullRequest.findMany.mock.calls[0][0].where).toMatchObject({
      tenantId: 'tenant-a',
      OR: [
        { repoId: '1446771523', externalNumber: { in: ['1', '2'] } },
        { repoId: 'legacy:acme/old', externalNumber: { in: ['3'] } },
      ],
    });
  });

  // Sprint Health counts PRs raised and reviewed; an open PR is both.
  it('listPullRequestsInAnyStateByRefs reads open and closed PRs too', async () => {
    const { service, pullRequest } = setup();
    await service.listPullRequestsInAnyStateByRefs('tenant-a', [
      '1446771523#1',
      '1446771523#2',
    ]);
    expect(pullRequest.findMany.mock.calls[0][0].where).toEqual({
      tenantId: 'tenant-a',
      OR: [{ repoId: '1446771523', externalNumber: { in: ['1', '2'] } }],
    });
    pullRequest.findMany.mockClear();
    expect(
      await service.listPullRequestsInAnyStateByRefs('tenant-a', []),
    ).toEqual([]);
    expect(pullRequest.findMany).not.toHaveBeenCalled();
  });

  it('repoIdsByName returns every generation per name, tenant-scoped', async () => {
    const { service, pullRequest } = setup();
    pullRequest.findMany.mockResolvedValue([
      { repoFullName: 'athmahealth/cssd', repoId: '1359746320' },
      { repoFullName: 'athmahealth/cssd', repoId: '1446771523' },
    ]);
    const m = await service.repoIdsByName('tenant-a', ['athmahealth/cssd']);
    expect(m.get('athmahealth/cssd')).toEqual(['1359746320', '1446771523']);
    expect(pullRequest.findMany.mock.calls[0][0].where).toEqual({
      tenantId: 'tenant-a',
      repoFullName: { in: ['athmahealth/cssd'] },
    });
    expect(await service.repoIdsByName('tenant-a', [])).toEqual(new Map());
  });

  it('repoNamesByIds returns every name a repo id carried, tenant-scoped', async () => {
    const { service, pullRequest } = setup();
    pullRequest.findMany.mockResolvedValue([
      { repoFullName: 'prr/pas', repoId: '1271020243' },
      { repoFullName: 'prr/prr', repoId: '1271020243' },
    ]);
    const m = await service.repoNamesByIds('tenant-a', ['1271020243']);
    expect(m.get('1271020243')).toEqual(['prr/pas', 'prr/prr']);
    expect(pullRequest.findMany.mock.calls[0][0].where).toEqual({
      tenantId: 'tenant-a',
      repoId: { in: ['1271020243'] },
    });
  });
});
