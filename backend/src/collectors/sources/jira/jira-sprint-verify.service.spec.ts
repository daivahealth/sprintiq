import {
  JiraSprintVerifyService,
  toSprintIssue,
} from './jira-sprint-verify.service';

const issue = (key: string, fields: Record<string, unknown>) => ({
  key,
  fields,
});

function build(pages: unknown[]) {
  const prisma = {
    connection: {
      findFirst: jest.fn(
        async ({ where }: { where: { id?: string; tenantId: string } }) =>
          where.tenantId === 't1'
            ? {
                id: 'c1',
                tenantId: 't1',
                secretRef: 'ref',
                lastSyncAt: new Date('2026-12-20T00:00:00Z'),
                config: { siteUrl: 'https://x.atlassian.net', email: 'a@b' },
              }
            : null,
      ),
    },
  };
  const secrets = { resolve: jest.fn(async () => 'token') };
  const client = { searchIssues: jest.fn() };
  for (const page of pages) client.searchIssues.mockResolvedValueOnce(page);
  const service = new JiraSprintVerifyService(
    prisma as never,
    secrets as never,
    client as never,
  );
  return { service, prisma, client };
}

const input = {
  tenantId: 't1',
  connectionId: 'c1',
  sprintExternalId: '42',
  projects: ['ACT', 'bad key'],
  deadline: Date.now() + 60_000,
};

describe('JiraSprintVerifyService', () => {
  it('maps types as the collector does', () => {
    expect(
      toSprintIssue(
        issue('ACT-1', {
          issuetype: { name: 'Sub-task', subtask: true },
          project: { key: 'ACT' },
          status: { name: 'Done', statusCategory: { key: 'done' } },
          assignee: { accountId: 'acc', displayName: 'A' },
          resolutiondate: '2026-12-02T00:00:00Z',
        }),
      ),
    ).toEqual({
      key: 'ACT-1',
      type: 'subtask',
      projectKey: 'ACT',
      status: 'Done',
      statusCategory: 'done',
      resolvedAt: '2026-12-02T00:00:00Z',
      assigneeAccountId: 'acc',
      assigneeName: 'A',
    });
    expect(
      toSprintIssue(issue('ACT-2', { issuetype: { name: 'Bug' } }))?.type,
    ).toBe('bug');
    expect(
      toSprintIssue(issue('ACT-3', { issuetype: { name: 'Defect' } }))?.type,
    ).toBe('other');
  });

  it('reads every page of the sprint’s Sub-tasks and Bugs, tenant-scoped', async () => {
    const { service, prisma, client } = build([
      { issues: [issue('ACT-1', {})], nextPageToken: 'p2' },
      { issues: [issue('ACT-2', {})] },
    ]);
    const snap = await service.readSprint(input);
    expect(prisma.connection.findFirst).toHaveBeenCalledWith({
      where: { id: 'c1', tenantId: 't1', sourceSystem: 'jira' },
    });
    expect(client.searchIssues.mock.calls[0][3].jql).toBe(
      'sprint = 42 AND project in (ACT) AND issuetype in (subTaskIssueTypes(), "Bug")',
    );
    expect(snap).toMatchObject({
      complete: true,
      requests: 2,
      syncedThrough: '2026-12-20T00:00:00.000Z',
    });
    expect(snap.issues.map((i) => i.key)).toEqual(['ACT-1', 'ACT-2']);
  });

  it('stops at the first 429 and says the read is incomplete', async () => {
    const { service } = build([
      { issues: [issue('ACT-1', {})], nextPageToken: 'p2' },
      { issues: [], rateLimitedUntil: new Date('2026-12-21T11:00:00Z') },
    ]);
    const snap = await service.readSprint(input);
    expect(snap.complete).toBe(false);
    expect(snap.unverified).toEqual([
      expect.objectContaining({ reason: 'jira_rate_limited' }),
    ]);
  });

  it('never reads another tenant’s connection', async () => {
    const { service, client } = build([]);
    const snap = await service.readSprint({ ...input, tenantId: 't2' });
    expect(client.searchIssues).not.toHaveBeenCalled();
    expect(snap.unverified[0].reason).toBe('jira_no_connection');
  });

  it('refuses a malformed issue key without calling Jira', async () => {
    const { service, client } = build([]);
    expect(await service.describeIssue('t1', 'ACT-1 OR x')).toBeUndefined();
    expect(client.searchIssues).not.toHaveBeenCalled();
  });
});
