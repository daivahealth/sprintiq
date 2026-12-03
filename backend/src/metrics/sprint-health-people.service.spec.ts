import { DeveloperIdentityService } from '../correlation/developer-identity.service';
import { PrismaService } from '../database/prisma.service';
import { SprintHealthPeopleService } from './sprint-health-people.service';

/**
 * `SprintHealthPeopleService` — what is READ to match the list onto Jira.
 * The matching rules themselves are sprint-health-people.spec.
 */
describe('SprintHealthPeopleService', () => {
  let prisma: {
    sprintHealthPerson: { findMany: jest.Mock };
    developerIdentity: { findMany: jest.Mock };
    jiraWorklog: { groupBy: jest.Mock };
    watchlistExclusion: { findMany: jest.Mock };
  };
  let identities: {
    attributionIndex: jest.Mock;
    resolveJiraPeople: jest.Mock;
  };
  let service: SprintHealthPeopleService;

  beforeEach(() => {
    prisma = {
      sprintHealthPerson: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'e1',
            name: 'ASHA RAO',
            nameKey: 'asharao',
            jiraAccountId: null,
          },
          { id: 'e2', name: 'Kiran', nameKey: 'kiran', jiraAccountId: null },
        ]),
      },
      // Asha is an assignee; Kiran only ever logs time.
      developerIdentity: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { sourceLogin: 'acc-asha', name: 'Asha Rao', email: null },
          ]),
      },
      jiraWorklog: {
        groupBy: jest.fn().mockResolvedValue([
          {
            authorLogin: 'acc-asha',
            authorName: 'Asha Rao',
            authorEmail: null,
          },
          { authorLogin: 'acc-kiran', authorName: 'Kiran', authorEmail: null },
        ]),
      },
      watchlistExclusion: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ canonicalDeveloperId: 'asha' }]),
      },
    };
    identities = {
      attributionIndex: jest.fn().mockResolvedValue({ excluded: new Set() }),
      resolveJiraPeople: jest.fn().mockResolvedValue(
        new Map([
          ['login:acc-asha', { developer: 'asha', excluded: false }],
          ['login:acc-kiran', { developer: null, excluded: false }],
        ]),
      ),
    };
    service = new SprintHealthPeopleService(
      prisma as unknown as PrismaService,
      identities as unknown as DeveloperIdentityService,
    );
  });

  it('reads every table for the calling tenant only, and only the live list', async () => {
    await service.resolve('t1');
    expect(prisma.sprintHealthPerson.findMany.mock.calls[0][0].where).toEqual({
      tenantId: 't1',
      active: true,
    });
    expect(prisma.developerIdentity.findMany.mock.calls[0][0].where).toEqual({
      tenantId: 't1',
      sourceSystem: 'jira',
    });
    expect(prisma.jiraWorklog.groupBy.mock.calls[0][0].where).toEqual({
      tenantId: 't1',
    });
    expect(
      prisma.watchlistExclusion.findMany.mock.calls[0][0].where.tenantId,
    ).toBe('t1');
    expect(identities.attributionIndex).toHaveBeenCalledWith('t1');
    expect(identities.resolveJiraPeople.mock.calls[0][0]).toBe('t1');
  });

  it('knows worklog authors who are never assignees, and applies live Watchlist exclusions', async () => {
    const people = await service.resolve('t1');
    expect(people.find((p) => p.id === 'e2')).toMatchObject({
      status: 'matched',
      accountKeys: ['login:acc-kiran'],
      suppressed: null,
    });
    expect(people.find((p) => p.id === 'e1')?.suppressed).toBe('watchlist');
  });

  it('builds one directory entry per Jira account', async () => {
    const directory = await service.directory('t1');
    expect(directory.map((a) => a.key).sort()).toEqual([
      'login:acc-asha',
      'login:acc-kiran',
    ]);
    expect(directory.find((a) => a.key === 'login:acc-asha')).toMatchObject({
      accountId: 'acc-asha',
      names: ['Asha Rao'],
      developer: 'asha',
    });
  });
});
