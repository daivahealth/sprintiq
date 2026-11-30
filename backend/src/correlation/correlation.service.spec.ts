import { Logger } from '@nestjs/common';
import { EventBus } from '../common/events/event-bus';
import { PrismaService } from '../database/prisma.service';
import { CodeService } from '../modules/code/code.service';
import { PlanningService } from '../modules/planning/planning.service';
import { CorrelationService } from './correlation.service';

function orphan(overrides: Record<string, unknown> = {}) {
  return {
    id: 'orphan_1',
    tenantId: 'tenant-a',
    nodeType: 'pull_request',
    nodeRef: 'athmahealth/api#42',
    reason: 'unknown_project',
    resolvedAt: null,
    ...overrides,
  };
}

function pr(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pr_1',
    tenantId: 'tenant-a',
    repoFullName: 'athmahealth/api',
    repoId: '1446771523',
    externalNumber: '42',
    title: 'ACT-1234 fix bug',
    branch: 'feature/ACT-1234',
    commitMessages: [] as string[],
    ...overrides,
  };
}

describe('CorrelationService.reconcileOrphans', () => {
  let prisma: {
    orphan: { findMany: jest.Mock; update: jest.Mock };
    pullRequest: { findUnique: jest.Mock; findMany: jest.Mock };
    correlationLink: {
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
  };
  let planning: jest.Mocked<PlanningService>;
  let service: CorrelationService;

  beforeEach(() => {
    prisma = {
      orphan: {
        findMany: jest.fn(),
        update: jest.fn().mockResolvedValue(undefined),
      },
      pullRequest: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
      },
      correlationLink: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(undefined),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    planning = {
      findByKey: jest.fn(),
    } as unknown as jest.Mocked<PlanningService>;
    const eventBus = { subscribe: jest.fn() } as unknown as EventBus;
    service = new CorrelationService(
      prisma as unknown as PrismaService,
      eventBus,
      planning,
      {} as CodeService,
    );
  });

  afterEach(() => jest.clearAllMocks());

  it('links and resolves an orphan whose story now exists (Jira data arrived after PR ingestion)', async () => {
    prisma.orphan.findMany.mockResolvedValue([orphan()]);
    prisma.pullRequest.findMany.mockResolvedValue([pr()]);
    planning.findByKey.mockResolvedValue({ id: 'story_1' } as never);

    const result = await service.reconcileOrphans('tenant-a');

    expect(result).toEqual({ candidates: 1, resolved: 1, stillOrphaned: 0 });
    expect(prisma.correlationLink.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: 'tenant-a',
          edgeType: 'pr_implements_story',
          // A legacy name-ref orphan resolves to an id-ref edge (ADR-0015).
          fromId: '1446771523#42',
          toId: 'story_1',
        }),
      }),
    );
    expect(prisma.orphan.update).toHaveBeenCalledWith({
      where: { id: 'orphan_1' },
      data: { resolvedAt: expect.any(Date) },
    });
  });

  it('looks a repo-id ref up on the (tenant, repoId, number) unique key', async () => {
    prisma.orphan.findMany.mockResolvedValue([
      orphan({ nodeRef: '1446771523#42' }),
    ]);
    prisma.pullRequest.findUnique.mockResolvedValue(pr());
    planning.findByKey.mockResolvedValue({ id: 'story_1' } as never);

    await service.reconcileOrphans('tenant-a');

    expect(prisma.pullRequest.findUnique).toHaveBeenCalledWith({
      where: {
        tenantId_repoId_externalNumber: {
          tenantId: 'tenant-a',
          repoId: '1446771523',
          externalNumber: '42',
        },
      },
    });
    expect(prisma.pullRequest.findMany).not.toHaveBeenCalled();
  });

  it('looks a legacy name ref up by name, tenant-scoped, reading at most two rows (transitional)', async () => {
    prisma.orphan.findMany.mockResolvedValue([orphan()]);
    prisma.pullRequest.findMany.mockResolvedValue([]);

    await service.reconcileOrphans('tenant-a');

    expect(prisma.pullRequest.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-a',
        repoFullName: 'athmahealth/api',
        externalNumber: '42',
      },
      take: 2,
    });
  });

  it('a legacy name ref matching PRs of two repo ids is ambiguous: left unresolved, flagged, never guessed', async () => {
    prisma.orphan.findMany.mockResolvedValue([orphan()]);
    prisma.pullRequest.findMany.mockResolvedValue([
      pr({ id: 'pr_old', repoId: '1' }),
      pr({ id: 'pr_new', repoId: '2' }),
    ]);
    planning.findByKey.mockResolvedValue({ id: 'story_1' } as never);
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    const result = await service.reconcileOrphans('tenant-a');

    expect(result).toEqual({ candidates: 1, resolved: 0, stillOrphaned: 1 });
    expect(prisma.correlationLink.create).not.toHaveBeenCalled();
    expect(planning.findByKey).not.toHaveBeenCalled();
    expect(prisma.orphan.update).toHaveBeenCalledWith({
      where: { id: 'orphan_1' },
      data: { reason: 'ambiguous_repo' },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('athmahealth/api#42 is ambiguous'),
    );
    warn.mockRestore();
  });

  it('leaves an orphan unresolved when its story still does not exist', async () => {
    prisma.orphan.findMany.mockResolvedValue([orphan()]);
    prisma.pullRequest.findMany.mockResolvedValue([pr()]);
    planning.findByKey.mockResolvedValue(null);

    const result = await service.reconcileOrphans('tenant-a');

    expect(result).toEqual({ candidates: 1, resolved: 0, stillOrphaned: 1 });
    expect(prisma.correlationLink.create).not.toHaveBeenCalled();
    expect(prisma.orphan.update).not.toHaveBeenCalled();
  });

  it('leaves an orphan unresolved when the PR has no Jira key at all', async () => {
    prisma.orphan.findMany.mockResolvedValue([orphan()]);
    prisma.pullRequest.findMany.mockResolvedValue([
      pr({ title: 'fix bug', branch: 'main' }),
    ]);

    const result = await service.reconcileOrphans('tenant-a');

    expect(result).toMatchObject({ resolved: 0, stillOrphaned: 1 });
    expect(planning.findByKey).not.toHaveBeenCalled();
  });

  it('counts as still-orphaned (not a crash) when the underlying PR row is gone', async () => {
    prisma.orphan.findMany.mockResolvedValue([orphan()]);
    prisma.pullRequest.findMany.mockResolvedValue([]);

    const result = await service.reconcileOrphans('tenant-a');

    expect(result).toEqual({ candidates: 1, resolved: 0, stillOrphaned: 1 });
  });

  it('queries only unresolved pull_request orphans for the tenant', async () => {
    prisma.orphan.findMany.mockResolvedValue([]);

    await service.reconcileOrphans('tenant-a');

    expect(prisma.orphan.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-a',
        nodeType: 'pull_request',
        resolvedAt: null,
      },
      take: 500,
    });
  });
});

/**
 * Correlation refs on repo id (ADR-0015). athmahealth/cssd was repo
 * 1359746320 until 2026-11-05 and is 1446771523 now: a `name#n` ref merged
 * the two repos' PR #1. New edges carry `{repoId}#{n}`; a filter by repo NAME
 * maps the name to every repo id it has labelled, so it keeps both generations.
 */
describe('CorrelationService — refs on repo id', () => {
  const tenant = 'tenant-a';
  function setup(links: { fromId: string; toId: string }[] = []) {
    const prisma = {
      correlationLink: {
        findMany: jest.fn().mockResolvedValue(links),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(undefined),
        update: jest.fn().mockResolvedValue(undefined),
      },
      orphan: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(undefined),
      },
    };
    const planning = {
      findByKey: jest.fn().mockResolvedValue({ id: 'story_1' }),
      listBugStoryIds: jest.fn().mockResolvedValue(['bug_old', 'bug_new']),
      listStoryIdsForProjects: jest.fn().mockResolvedValue(['bug_old']),
    };
    const code = {
      repoIdsByName: jest
        .fn()
        .mockResolvedValue(
          new Map([['athmahealth/cssd', ['1359746320', '1446771523']]]),
        ),
      repoNamesByIds: jest.fn().mockResolvedValue(
        new Map([
          ['1359746320', ['athmahealth/cssd']],
          ['1446771523', ['athmahealth/cssd']],
          ['1271020243', ['prr/pas', 'prr/prr']],
        ]),
      ),
    };
    const service = new CorrelationService(
      prisma as unknown as PrismaService,
      { subscribe: jest.fn() } as unknown as EventBus,
      planning as unknown as PlanningService,
      code as unknown as CodeService,
    );
    return { service, prisma, planning, code };
  }

  const prEvent = (payload: Record<string, unknown>) =>
    ({
      type: 'code.pull_request.merged',
      tenantId: tenant,
      connectionId: 'c1',
      sourceEventIds: ['raw_1'],
      occurredAt: new Date(),
      payload: {
        repoId: '1446771523',
        repoFullName: 'athmahealth/cssd',
        externalNumber: '1',
        title: 'ACT-1 fix',
        branch: 'feature/ACT-1',
        ...payload,
      },
    }) as never;

  it('writes the link from {repoId}#{n}, never the repo name', async () => {
    const { service, prisma } = setup();
    await (
      service as unknown as {
        correlatePullRequest: (e: never) => Promise<void>;
      }
    ).correlatePullRequest(prEvent({}));
    expect(prisma.correlationLink.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: tenant,
        fromType: 'pull_request',
        fromId: '1446771523#1',
        toId: 'story_1',
        sourceEventId: 'raw_1',
      }),
    });
  });

  it('writes an orphan as {repoId}#{n}', async () => {
    const { service, prisma } = setup();
    await (
      service as unknown as {
        correlatePullRequest: (e: never) => Promise<void>;
      }
    ).correlatePullRequest(prEvent({ title: 'no key', branch: 'main' }));
    expect(prisma.orphan.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: tenant,
        nodeRef: '1446771523#1',
        reason: 'no_key',
      }),
    });
  });

  it('a repo NAME filter keeps the links of every generation of that name', async () => {
    const { service, code } = setup([
      { fromId: '1359746320#1', toId: 'bug_old' },
      { fromId: '1446771523#1', toId: 'bug_new' },
      { fromId: '999#1', toId: 'bug_new' },
    ]);
    const byRepo = await service.bugStoryIdsByRepo(tenant, [
      'athmahealth/cssd',
    ]);
    expect([...(byRepo.get('athmahealth/cssd') ?? [])].sort()).toEqual([
      'bug_new',
      'bug_old',
    ]);
    expect(code.repoIdsByName).toHaveBeenCalledWith(tenant, [
      'athmahealth/cssd',
    ]);
  });

  it('reposLinkedToProjects answers in repo names, one per name', async () => {
    const { service, code } = setup([
      { fromId: '1359746320#1', toId: 'bug_old' },
      { fromId: '1446771523#4', toId: 'bug_old' },
      { fromId: '1271020243#5', toId: 'bug_old' },
    ]);
    expect(await service.reposLinkedToProjects(tenant, ['ACT'])).toEqual([
      'athmahealth/cssd',
      'prr/pas',
      'prr/prr',
    ]);
    expect(code.repoNamesByIds).toHaveBeenCalledWith(tenant, [
      '1359746320',
      '1446771523',
      '1271020243',
    ]);
  });
});
