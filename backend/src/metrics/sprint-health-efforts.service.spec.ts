import { TenantContextService } from '../common/tenancy/tenant-context.service';
import { CorrelationService } from '../correlation/correlation.service';
import { DeveloperIdentityService } from '../correlation/developer-identity.service';
import { PrismaService } from '../database/prisma.service';
import { CodeService } from '../modules/code/code.service';
import { PlanningService } from '../modules/planning/planning.service';
import { SprintHealthDetailService } from './sprint-health-detail.service';
import { ResolvedPerson } from './sprint-health-people';
import { SprintHealthPeopleService } from './sprint-health-people.service';

/**
 * `SprintHealthDetailService.efforts` (ADR-0014) — the data-loading half.
 * Who is shown is sprint-health-people(.service).spec, bucketing is
 * sprint-efforts.spec; this file pins what is READ: tenant scope, the
 * sprint's item set, the window, and that the people come from Sprint
 * Health's own list.
 */
describe('SprintHealthDetailService.efforts', () => {
  let prisma: {
    story: { findMany: jest.Mock };
    jiraWorklog: { findMany: jest.Mock };
  };
  let people: { resolve: jest.Mock };
  let planning: jest.Mocked<PlanningService>;
  let service: SprintHealthDetailService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-31T00:00:00.000Z'));
    planning = {
      findSprintByExternalId: jest.fn(async (tenantId: string, id: string) =>
        tenantId === 't1' && id === '42'
          ? {
              id: 'sprint-1',
              externalId: '42',
              name: 'Aug Sprint',
              startAt: new Date('2026-08-25T04:30:00.000Z'), // 10:00 IST
              endAt: new Date('2026-09-05T00:00:00.000Z'),
            }
          : null,
      ),
      listItemsForSprint: jest.fn().mockResolvedValue([
        {
          externalKey: 'ACT-1',
          type: 'story',
          worklogsCollectedAt: new Date(),
        },
        { externalKey: 'ACT-2', type: 'story', worklogsCollectedAt: null },
      ]),
    } as unknown as jest.Mocked<PlanningService>;
    const asha: ResolvedPerson = {
      id: 'e-asha',
      name: 'ASHA RAO',
      jiraAccountId: null,
      status: 'matched',
      accountKeys: ['login:acc-asha'],
      jiraNames: ['Asha Rao'],
      developer: 'asha',
      suppressed: null,
      suggestions: [],
    };
    people = { resolve: jest.fn().mockResolvedValue([asha]) };
    prisma = {
      story: {
        findMany: jest.fn().mockResolvedValue([
          {
            externalKey: 'ACT-9',
            type: 'subtask',
            parentKey: 'ACT-1',
            creatorLogin: 'acc-asha',
            creatorName: 'Asha Rao',
            sourceCreatedAt: new Date('2026-08-25T06:00:00.000Z'),
            worklogsCollectedAt: null,
          },
        ]),
      },
      jiraWorklog: {
        findMany: jest.fn().mockResolvedValue([
          {
            authorLogin: 'acc-asha',
            authorName: 'Asha Rao',
            authorEmail: null,
            // 09:00 IST on day one — before the sprint's 10:00 start, still day one.
            startedAt: new Date('2026-08-25T03:30:00.000Z'),
            timeSpentSeconds: 3600,
          },
        ]),
      },
    };
    service = new SprintHealthDetailService(
      {
        requireTenantId: jest.fn().mockReturnValue('t1'),
      } as unknown as TenantContextService,
      prisma as unknown as PrismaService,
      planning,
      {} as unknown as CodeService,
      {} as unknown as DeveloperIdentityService,
      {} as unknown as CorrelationService,
      people as unknown as SprintHealthPeopleService,
    );
  });

  afterEach(() => jest.useRealTimers());

  it('returns null for a sprint the tenant does not have', async () => {
    expect(await service.efforts('nope')).toBeNull();
  });

  it('reads every table for the calling tenant only', async () => {
    await service.efforts('42');
    expect(people.resolve).toHaveBeenCalledWith('t1');
    expect(prisma.story.findMany.mock.calls[0][0].where.tenantId).toBe('t1');
    expect(prisma.jiraWorklog.findMany.mock.calls[0][0].where.tenantId).toBe(
      't1',
    );
  });

  it('scopes to the sprint’s items plus their subtasks, and reads worklogs by whole IST days', async () => {
    const view = await service.efforts('42');

    expect(prisma.story.findMany.mock.calls[0][0].where).toMatchObject({
      type: 'subtask',
      parentKey: { in: ['ACT-1', 'ACT-2'] },
    });
    const where = prisma.jiraWorklog.findMany.mock.calls[0][0].where;
    expect(where.externalKey.in.sort()).toEqual(['ACT-1', 'ACT-2', 'ACT-9']);
    // From IST midnight of the first day, not the sprint's 10:00 start.
    expect(where.startedAt.gte).toEqual(new Date('2026-08-24T18:30:00.000Z'));

    expect(view!.rows).toEqual([
      expect.objectContaining({
        id: 'e-asha',
        displayName: 'ASHA RAO',
        status: 'matched',
        effortSeconds: [3600, 0, 0, 0, 0, 0, 0],
      }),
    ]);
    expect(view!.disclosures).toMatchObject({
      itemsInScope: 3,
      itemsWithoutWorklogSnapshot: 2,
    });
  });

  it('shows the people on Sprint Health’s own list — not the digest’s tracked roster', async () => {
    people.resolve.mockResolvedValue([]);
    const view = await service.efforts('42');
    expect(view!.rows).toEqual([]);
    expect(view!.roster.listed).toBe(0);
  });

  it('names the sprint, for the CSV export', async () => {
    const view = await service.efforts('42');
    expect(view!.sprintName).toBe('Aug Sprint');
  });
});
