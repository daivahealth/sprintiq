import { CodeService } from '../modules/code/code.service';
import { PlanningService } from '../modules/planning/planning.service';
import { PrismaService } from '../database/prisma.service';
import { TenantContextService } from '../common/tenancy/tenant-context.service';
import { SprintHealthDetailService } from './sprint-health-detail.service';
import { QUALITY_RULE_TEXT } from './sprint-quality';

const SPRINT = {
  id: 'sprint-1',
  tenantId: 't1',
  externalId: '42',
  projectKey: 'ACT',
  // 25 Aug 10:00 IST.
  startAt: new Date('2026-08-25T04:30:00.000Z'),
  // IST midnight starting 5 Sep — how Jira stores a sprint ending that day.
  endAt: new Date('2026-09-04T18:30:00.000Z'),
};

const story = (key: string, over: Record<string, unknown> = {}) => ({
  externalKey: key,
  projectKey: 'ACT',
  type: 'story',
  statusCategory: 'done',
  releases: ['R1'],
  ...over,
});
const release = (over: Record<string, unknown> = {}) => ({
  projectKey: 'ACT',
  name: 'R1',
  releaseDate: new Date('2026-08-28T00:00:00.000Z'),
  ...over,
});
const bugs = (priority: string | null, count: number, statusCategory = 'new') =>
  Array.from({ length: count }, () => ({ priority, statusCategory }));

function setup(
  over: {
    tenant?: string;
    sprint?: unknown;
    items?: unknown[];
    releases?: unknown[];
    reopened?: string[];
    bugs?: unknown[];
  } = {},
) {
  const tenant = over.tenant ?? 't1';
  const planning = {
    findSprintByExternalId: jest.fn(async (tenantId: string) =>
      tenantId === 't1' ? (over.sprint ?? SPRINT) : null,
    ),
    listItemsForSprint: jest.fn().mockResolvedValue(over.items ?? []),
    listBugsCreatedBetween: jest.fn().mockResolvedValue(over.bugs ?? []),
  };
  const prisma = {
    release: { findMany: jest.fn().mockResolvedValue(over.releases ?? []) },
    issueStatusHistory: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          (over.reopened ?? []).map((externalKey) => ({ externalKey })),
        ),
    },
  };
  const service = new SprintHealthDetailService(
    { requireTenantId: () => tenant } as unknown as TenantContextService,
    prisma as unknown as PrismaService,
    planning as unknown as PlanningService,
    {} as unknown as CodeService,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, planning, prisma };
}

describe('SprintHealthDetailService.qualitySummary', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  // The requirement's own check.
  it('reports 1.6 bugs per story for 29 bugs and 18 stories released', async () => {
    const { service } = setup({
      items: Array.from({ length: 18 }, (_, i) => story(`ACT-${i}`)),
      releases: [release()],
      bugs: [
        ...bugs('Highest', 4),
        ...bugs('High', 8),
        ...bugs('Medium', 11),
        ...bugs('Low', 6),
      ],
    });
    expect(await service.qualitySummary('42')).toEqual({
      storiesReleased: 18,
      rolledBack: 0,
      rolledBackPct: 0,
      storiesInUndatedReleases: 0,
      bugsLogged: 29,
      bugsByPriority: [
        { priority: 'Highest', count: 4 },
        { priority: 'High', count: 8 },
        { priority: 'Medium', count: 11 },
        { priority: 'Low', count: 6 },
        { priority: 'Lowest', count: 0 },
      ],
      highestOpen: 4,
      bugsPerStoryReleased: 1.6,
      rule: QUALITY_RULE_TEXT,
    });
  });

  it('counts only stories, whatever else the version carried', async () => {
    const { service } = setup({
      items: [
        story('ACT-1'),
        story('ACT-2', { type: 'bug' }),
        story('ACT-3', { type: 'subtask' }),
        story('ACT-4', { releases: [] }),
      ],
      releases: [release()],
    });
    expect((await service.qualitySummary('42'))!.storiesReleased).toBe(1);
  });

  it('asks only for released versions', async () => {
    const { service, prisma } = setup({ items: [story('ACT-1')] });
    const view = await service.qualitySummary('42');
    expect(prisma.release.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 't1', released: true }),
      }),
    );
    expect(view!.storiesReleased).toBe(0);
  });

  // Jira's release date is a calendar date stored at UTC midnight; compared
  // as an instant, a release on the sprint's first day would precede it.
  it.each([
    ['2026-08-24', 0],
    ['2026-08-25', 1],
    ['2026-09-05', 1],
    ['2026-09-06', 0],
  ])('places a version released on %s by calendar day', async (day, count) => {
    const { service } = setup({
      items: [story('ACT-1')],
      releases: [release({ releaseDate: new Date(`${day}T00:00:00.000Z`) })],
    });
    expect((await service.qualitySummary('42'))!.storiesReleased).toBe(count);
  });

  it('matches a version name within its own project only', async () => {
    const { service } = setup({
      items: [story('ACT-1'), story('NHC-1', { projectKey: 'NHC' })],
      releases: [release()],
    });
    expect((await service.qualitySummary('42'))!.storiesReleased).toBe(1);
  });

  it('discloses stories whose released version has no date', async () => {
    const { service } = setup({
      items: [
        story('ACT-1', { releases: ['R0'] }),
        story('ACT-2', { releases: ['R0', 'R1'] }),
      ],
      releases: [release(), release({ name: 'R0', releaseDate: null })],
    });
    const view = await service.qualitySummary('42');
    expect(view!.storiesReleased).toBe(1);
    expect(view!.storiesInUndatedReleases).toBe(1);
  });

  // Gross: a rolled-back story still counts as released, so the share is
  // always of a population it belongs to.
  it('keeps rolled-back stories in the released count', async () => {
    const { service, prisma } = setup({
      items: ['1', '2', '3', '4'].map((n) => story(`ACT-${n}`)),
      releases: [release()],
      reopened: ['ACT-2', 'ACT-2'],
      bugs: bugs('High', 6),
    });
    const view = await service.qualitySummary('42');
    expect(view).toMatchObject({
      storiesReleased: 4,
      rolledBack: 1,
      rolledBackPct: 25,
      bugsPerStoryReleased: 1.5,
    });
    expect(prisma.issueStatusHistory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: 't1',
          externalKey: { in: ['ACT-1', 'ACT-2', 'ACT-3', 'ACT-4'] },
          fromCategory: 'done',
          toCategory: { not: 'done' },
          transitionedAt: {
            gte: new Date('2026-08-24T18:30:00.000Z'),
            lte: new Date('2026-09-05T18:29:59.999Z'),
          },
        },
      }),
    );
  });

  it('reports null, not zero, when nothing was released', async () => {
    const { service, prisma } = setup({ bugs: bugs('Medium', 2) });
    expect(await service.qualitySummary('42')).toMatchObject({
      storiesReleased: 0,
      rolledBackPct: null,
      bugsLogged: 2,
      bugsPerStoryReleased: null,
    });
    expect(prisma.release.findMany).not.toHaveBeenCalled();
    expect(prisma.issueStatusHistory.findMany).not.toHaveBeenCalled();
  });

  it('reads bugs by creation day in the selected projects', async () => {
    const { service, planning } = setup();
    await service.qualitySummary('42', ['ACT', 'NHC']);
    expect(planning.listBugsCreatedBetween).toHaveBeenCalledWith(
      't1',
      new Date('2026-08-24T18:30:00.000Z'),
      new Date('2026-09-05T18:29:59.999Z'),
      ['ACT', 'NHC'],
    );
    expect(planning.listItemsForSprint).toHaveBeenCalledWith('t1', '42', [
      'ACT',
      'NHC',
    ]);
  });

  it('asks for triage only of Highest bugs that are still open', async () => {
    const { service } = setup({
      bugs: [
        ...bugs('Highest', 3, 'done'),
        ...bugs('Highest', 2),
        ...bugs('High', 1),
      ],
    });
    expect((await service.qualitySummary('42'))!.highestOpen).toBe(2);
  });

  it('labels a bug with no priority Unprioritised', async () => {
    const { service } = setup({ bugs: bugs(null, 1) });
    expect((await service.qualitySummary('42'))!.bugsByPriority).toContainEqual(
      { priority: 'Unprioritised', count: 1 },
    );
  });

  it('returns null for another tenant’s sprint, reading nothing else', async () => {
    const { service, planning, prisma } = setup({ tenant: 't-other' });
    expect(await service.qualitySummary('42')).toBeNull();
    expect(planning.listItemsForSprint).not.toHaveBeenCalled();
    expect(planning.listBugsCreatedBetween).not.toHaveBeenCalled();
    expect(prisma.release.findMany).not.toHaveBeenCalled();
  });

  it('returns null for a sprint that has not started', async () => {
    const { service } = setup({
      sprint: {
        ...SPRINT,
        startAt: new Date('2026-11-01T00:00:00.000Z'),
        endAt: new Date('2026-11-30T00:00:00.000Z'),
      },
    });
    expect(await service.qualitySummary('42')).toBeNull();
  });
});

describe('PlanningService.listBugsCreatedBetween', () => {
  it('filters by tenant, type, creation time and project', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const planning = Object.create(
      PlanningService.prototype,
    ) as PlanningService;
    Object.assign(planning, { prisma: { story: { findMany } } });
    const from = new Date('2026-08-01');
    const to = new Date('2026-08-31');
    await planning.listBugsCreatedBetween('t1', from, to, ['ACT']);
    expect(findMany.mock.calls[0][0].where).toEqual({
      tenantId: 't1',
      type: 'bug',
      sourceCreatedAt: { gte: from, lte: to },
      projectKey: { in: ['ACT'] },
    });
    await planning.listBugsCreatedBetween('t1', from, to, []);
    expect(findMany.mock.calls[1][0].where).not.toHaveProperty('projectKey');
  });
});
