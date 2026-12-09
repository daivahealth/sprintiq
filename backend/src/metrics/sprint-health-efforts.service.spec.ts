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
 * sprint-efforts.spec; this file pins what is READ: tenant scope, the window,
 * that the people come from Sprint Health's own list, and — since the
 * 2026-12-09 amendment — that the sprint sets only the dates: every worklog
 * on the window's days counts, whatever item it is on.
 */
describe('SprintHealthDetailService.efforts', () => {
  let prisma: {
    story: { findMany: jest.Mock; count: jest.Mock };
    jiraWorklog: { findMany: jest.Mock };
  };
  let people: { resolve: jest.Mock };
  let planning: jest.Mocked<PlanningService>;
  let service: SprintHealthDetailService;

  /** Asha's worklog started at the given instant. */
  function worklog(startedAt: string, hours: number, login = 'acc-asha') {
    return {
      authorLogin: login,
      authorName: login === 'acc-asha' ? 'Asha Rao' : 'Someone Else',
      authorEmail: null,
      startedAt: new Date(startedAt),
      timeSpentSeconds: hours * 3600,
    };
  }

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
      listItemsForSprint: jest.fn(),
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
      story: { findMany: jest.fn(), count: jest.fn().mockResolvedValue(0) },
      jiraWorklog: {
        findMany: jest.fn().mockResolvedValue([
          // 09:00 IST on day one — before the sprint's 10:00 start, still day one.
          worklog('2026-08-25T03:30:00.000Z', 1),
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
    expect(prisma.jiraWorklog.findMany).not.toHaveBeenCalled();
  });

  it('reads every table for the calling tenant only', async () => {
    await service.efforts('42');
    expect(planning.findSprintByExternalId).toHaveBeenCalledWith('t1', '42');
    expect(people.resolve).toHaveBeenCalledWith('t1');
    expect(prisma.jiraWorklog.findMany.mock.calls[0][0].where.tenantId).toBe(
      't1',
    );
    expect(prisma.story.count.mock.calls[0][0].where.tenantId).toBe('t1');
  });

  it('reads every worklog on the window’s whole IST days — no item filter, no sprint items read', async () => {
    const view = await service.efforts('42');

    const where = prisma.jiraWorklog.findMany.mock.calls[0][0].where;
    expect(Object.keys(where).sort()).toEqual(['startedAt', 'tenantId']);
    // From IST midnight of the first day, not the sprint's 10:00 start…
    expect(where.startedAt.gte).toEqual(new Date('2026-08-24T18:30:00.000Z'));
    // …to the end of the seventh day (the default page).
    expect(where.startedAt.lte).toEqual(new Date('2026-08-31T18:29:59.999Z'));
    // The sprint sets only the dates (amendment 2026-12-09).
    expect(planning.listItemsForSprint).not.toHaveBeenCalled();
    expect(prisma.story.findMany).not.toHaveBeenCalled();

    expect(view!.rows).toEqual([
      expect.objectContaining({
        id: 'e-asha',
        displayName: 'ASHA RAO',
        status: 'matched',
        effortSeconds: [3600, 0, 0, 0, 0, 0, 0],
      }),
    ]);
  });

  it('counts what was logged on the day, whatever item it was on — and only listed people', async () => {
    // The repository cannot tell these apart, which is the point: a worklog
    // on a backlog story's subtask, another sprint's bug or a story counts
    // the same as one on this sprint's own subtask.
    prisma.jiraWorklog.findMany.mockResolvedValue([
      worklog('2026-08-26T05:00:00.000Z', 2),
      worklog('2026-08-26T06:00:00.000Z', 4),
      worklog('2026-08-26T07:00:00.000Z', 8, 'acc-stranger'),
    ]);
    const view = await service.efforts('42');
    expect(view!.rows[0].effortSeconds![1]).toBe((2 + 4) * 3600);
    expect(view!.rows).toHaveLength(1);
  });

  it('discloses items whose worklogs are not yet collected, tenant-wide', async () => {
    prisma.story.count.mockResolvedValue(5);
    const view = await service.efforts('42');
    expect(prisma.story.count).toHaveBeenCalledWith({
      where: { tenantId: 't1', worklogsCollectedAt: null },
    });
    expect(view!.disclosures).toEqual({ itemsWithoutWorklogSnapshot: 5 });
  });

  it('passes the caller’s range through, clamped into the elapsed window', async () => {
    await service.efforts(
      '42',
      new Date('2026-08-26T18:30:00.000Z'), // 27 Aug IST
      new Date('2026-09-30T18:29:59.999Z'), // past today — clamped
    );
    const where = prisma.jiraWorklog.findMany.mock.calls[0][0].where;
    expect(where.startedAt.gte).toEqual(new Date('2026-08-26T18:30:00.000Z'));
    // Today is 31 Aug 05:30 IST: the window ends with today's IST day.
    expect(where.startedAt.lte).toEqual(new Date('2026-08-31T18:29:59.999Z'));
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
