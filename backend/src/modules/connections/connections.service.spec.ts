import { PrismaService } from '../../database/prisma.service';
import { ConnectionsService } from './connections.service';

/**
 * Tenant-isolation contract for BC-0. Uses a mock Prisma client to assert that
 * every read/write is scoped by tenantId — the enforcement the platform depends
 * on (docs/security/AUTH-AND-RBAC.md §4, ADR-0005).
 */
describe('ConnectionsService (tenant isolation)', () => {
  const prisma = {
    connection: {
      create: jest.fn().mockResolvedValue({ id: 'c1' }),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ id: 'c1' }),
    },
    rawEvent: {
      groupBy: jest.fn().mockResolvedValue([]),
    },
    schedulerTick: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    connectionSyncRun: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  } as unknown as PrismaService;

  const svc = new ConnectionsService(prisma);

  afterEach(() => jest.clearAllMocks());

  it('create() persists with the caller tenantId', async () => {
    await svc.create('tenant-a', { sourceSystem: 'github', name: 'acme' });
    expect(prisma.connection.create as jest.Mock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: 'tenant-a',
          sourceSystem: 'github',
          status: 'active',
        }),
      }),
    );
  });

  it('listByTenant() filters by tenantId only', async () => {
    await svc.listByTenant('tenant-a');
    expect(prisma.connection.findMany as jest.Mock).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-a' },
    });
  });

  it('listActive() has no tenant filter — the scheduler sweep partitions per-connection afterward', async () => {
    await svc.listActive();
    expect(prisma.connection.findMany as jest.Mock).toHaveBeenCalledWith({
      where: { status: 'active' },
    });
  });

  it('setSyncCursors() replaces the cursor blob for one connection', async () => {
    await svc.setSyncCursors('c1', { prBackfillDone: true });
    expect(prisma.connection.update as jest.Mock).toHaveBeenCalledWith({
      where: { id: 'c1' },
      data: { syncCursors: { prBackfillDone: true } },
    });
  });

  it('setRateLimitState() replaces the rate-limit blob, and {} clears a cooldown', async () => {
    await svc.setRateLimitState('c1', {});
    expect(prisma.connection.update as jest.Mock).toHaveBeenCalledWith({
      where: { id: 'c1' },
      data: { rateLimitState: {} },
    });
  });

  it('findByTenantSourceAndName() scopes by all three so it never matches an unrelated connection', async () => {
    await svc.findByTenantSourceAndName(
      'tenant-a',
      'github',
      'Managed by tenant configuration (github)',
    );
    expect(prisma.connection.findFirst as jest.Mock).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-a',
        sourceSystem: 'github',
        name: 'Managed by tenant configuration (github)',
      },
    });
  });

  it('updateConfig() writes config/secretRef/webhookSecretRef/status in one call', async () => {
    await svc.updateConfig('c1', {
      config: { repoFullName: 'acme/payments' },
      secretRef: 'GITHUB_TOKEN',
      webhookSecretRef: undefined,
      status: 'active',
    });
    expect(prisma.connection.update as jest.Mock).toHaveBeenCalledWith({
      where: { id: 'c1' },
      data: {
        config: { repoFullName: 'acme/payments' },
        secretRef: 'GITHUB_TOKEN',
        webhookSecretRef: undefined,
        status: 'active',
      },
    });
  });

  it('setStatus() only touches status', async () => {
    await svc.setStatus('c1', 'disabled');
    expect(prisma.connection.update as jest.Mock).toHaveBeenCalledWith({
      where: { id: 'c1' },
      data: { status: 'disabled' },
    });
  });

  it('setBackfillCompletedAt() sets the timestamp on that connection only', async () => {
    const at = new Date('2026-06-01T00:00:00.000Z');
    await svc.setBackfillCompletedAt('c1', at);
    expect(prisma.connection.update as jest.Mock).toHaveBeenCalledWith({
      where: { id: 'c1' },
      data: { backfillCompletedAt: at },
    });
  });
});

describe('ConnectionsService.recordRepoGeneration (ADR-0015)', () => {
  const prisma = {
    connection: {
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  } as unknown as PrismaService;
  const svc = new ConnectionsService(prisma);

  beforeEach(() => jest.clearAllMocks());

  it('first sighting fills repoId only while it is NULL and keeps sync progress', async () => {
    await svc.recordRepoGeneration('c1', '99', null);

    expect(prisma.connection.updateMany as jest.Mock).toHaveBeenCalledWith({
      where: { id: 'c1', repoId: null },
      data: { repoId: '99' },
    });
    expect(prisma.connection.update as jest.Mock).not.toHaveBeenCalled();
  });

  it('a changed id replaces repoId and clears sync progress', async () => {
    await svc.recordRepoGeneration('c1', '99', '42');

    const calls = (prisma.connection.update as jest.Mock).mock.calls;
    expect(calls[0][0]).toEqual({
      where: { id: 'c1' },
      data: { repoId: '99' },
    });
    expect(calls[1][0]).toEqual(
      expect.objectContaining({
        where: { id: 'c1' },
        data: expect.objectContaining({
          syncCursors: {},
          backfillCompletedAt: null,
          collectedThroughAt: null,
        }),
      }),
    );
  });
});

describe('ConnectionsService.getSyncStatus', () => {
  const prisma = {
    connection: { findMany: jest.fn() },
    rawEvent: { groupBy: jest.fn() },
    schedulerTick: { findMany: jest.fn() },
    connectionSyncRun: { findMany: jest.fn() },
  } as unknown as PrismaService;
  const svc = new ConnectionsService(prisma);

  afterEach(() => jest.clearAllMocks());

  function connection(overrides: Record<string, unknown> = {}) {
    return {
      id: 'conn_1',
      tenantId: 'tenant-a',
      sourceSystem: 'github',
      name: 'athmahealth/api',
      config: { backfillSince: '2026-05-01T00:00:00.000Z' },
      rateLimitState: {},
      status: 'active',
      backfillCompletedAt: null,
      lastSyncAt: null,
      ...overrides,
    };
  }

  function mockDefaults() {
    (prisma.rawEvent.groupBy as jest.Mock).mockResolvedValue([]);
    (prisma.schedulerTick.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.connectionSyncRun.findMany as jest.Mock).mockResolvedValue([]);
  }

  function github(result: Awaited<ReturnType<typeof svc.getSyncStatus>>) {
    const source = result.sources.find((s) => s.sourceSystem === 'github');
    if (!source) throw new Error('no github source in result');
    return source;
  }

  it('reports how far each source is complete through, so the two can be compared', async () => {
    // The whole point of splitting this per source: GitHub backfills far
    // slower than Jira polls, and an admin asking "will today's data be in
    // tonight?" needs to see WHICH side is behind, not one blended number.
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      connection({
        id: 'gh',
        sourceSystem: 'github',
        collectedThroughAt: new Date('2026-08-17T06:00:00.000Z'),
        backfillCompletedAt: new Date(),
      }),
      connection({
        id: 'jira',
        sourceSystem: 'jira',
        collectedThroughAt: new Date('2026-08-17T14:00:00.000Z'),
        backfillCompletedAt: new Date(),
      }),
    ]);
    mockDefaults();

    const result = await svc.getSyncStatus('tenant-a');

    expect(github(result).collectedThroughAt).toEqual(
      new Date('2026-08-17T06:00:00.000Z'),
    );
    expect(
      result.sources.find((s) => s.sourceSystem === 'jira')?.collectedThroughAt,
    ).toEqual(new Date('2026-08-17T14:00:00.000Z'));
  });

  it('reports a source as complete through nothing while any of its connections is still backfilling', async () => {
    // Same all-or-nothing rule as tenant freshness: one repo mid-backfill
    // means the source is not complete through anything, however current its
    // siblings are.
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      connection({
        id: 'done',
        collectedThroughAt: new Date('2026-08-17T06:00:00.000Z'),
        backfillCompletedAt: new Date(),
      }),
      connection({ id: 'walking', collectedThroughAt: null }),
    ]);
    mockDefaults();

    const result = await svc.getSyncStatus('tenant-a');

    expect(github(result).collectedThroughAt).toBeNull();
    expect(github(result).incomplete).toBe(1);
  });

  it('always includes github and jira as sources, even with zero connections', async () => {
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([]);
    mockDefaults();

    const result = await svc.getSyncStatus('tenant-a');

    expect(result.sources.map((s) => s.sourceSystem).sort()).toEqual([
      'github',
      'jira',
    ]);
  });

  it('splits connections into completedRuns (sorted newest-first) and inProgress, per source', async () => {
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      connection({
        id: 'done_old',
        backfillCompletedAt: new Date('2026-06-01T00:00:00.000Z'),
      }),
      connection({
        id: 'done_new',
        backfillCompletedAt: new Date('2026-06-10T00:00:00.000Z'),
      }),
      connection({ id: 'in_progress', backfillCompletedAt: null }),
    ]);
    mockDefaults();

    const result = await svc.getSyncStatus('tenant-a');

    const gh = github(result);
    expect(gh.completedRuns.map((r) => r.id)).toEqual(['done_new', 'done_old']);
    expect(gh.inProgress.map((r) => r.id)).toEqual(['in_progress']);
    expect(result.summary).toEqual({
      totalConnections: 3,
      backfillComplete: 2,
      backfillInProgress: 1,
      totalEventsIngested: 0,
      failing: [],
      rateLimited: 0,
    });
  });

  it('attaches ingested-event counts and date range from the raw-event log', async () => {
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      connection({ id: 'conn_1' }),
    ]);
    mockDefaults();
    (prisma.rawEvent.groupBy as jest.Mock).mockResolvedValue([
      {
        connectionId: 'conn_1',
        _count: { id: 42 },
        _min: { occurredAt: new Date('2026-05-01T00:00:00.000Z') },
        _max: { occurredAt: new Date('2026-06-01T00:00:00.000Z') },
      },
    ]);

    const result = await svc.getSyncStatus('tenant-a');

    expect(github(result).inProgress[0]).toMatchObject({
      eventsIngested: 42,
      earliestEventAt: new Date('2026-05-01T00:00:00.000Z'),
      latestEventAt: new Date('2026-06-01T00:00:00.000Z'),
    });
    expect(result.summary.totalEventsIngested).toBe(42);
  });

  it("reports a source's tick as running mid-sweep, with a rough ETA extrapolated from progress so far", async () => {
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([]);
    mockDefaults();
    const startedAt = new Date(Date.now() - 10_000); // 10s ago
    (prisma.schedulerTick.findMany as jest.Mock).mockResolvedValue([
      {
        sourceSystem: 'github',
        startedAt,
        finishedAt: null,
        totalConnections: 100,
        connectionsProcessed: 50, // half done in 10s → ~10s more for the rest
      },
    ]);

    const result = await svc.getSyncStatus('tenant-a');

    const gh = github(result);
    expect(gh.tick.running).toBe(true);
    expect(gh.tick.etaSeconds).toBeGreaterThanOrEqual(8);
    expect(gh.tick.etaSeconds).toBeLessThanOrEqual(12);
    // Jira's tick is untouched — sources are fully independent.
    const jira = result.sources.find((s) => s.sourceSystem === 'jira');
    expect(jira?.tick.running).toBe(false);
  });

  it("reports a source's tick as idle between sweeps", async () => {
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([]);
    mockDefaults();
    const finishedAt = new Date('2026-06-01T00:00:00.000Z');
    (prisma.schedulerTick.findMany as jest.Mock).mockResolvedValue([
      {
        sourceSystem: 'github',
        startedAt: new Date('2026-06-01T00:00:00.000Z'),
        finishedAt,
        totalConnections: 10,
        connectionsProcessed: 10,
      },
    ]);

    const result = await svc.getSyncStatus('tenant-a');

    const gh = github(result);
    expect(gh.tick.running).toBe(false);
    expect(gh.tick.etaSeconds).toBeNull();
    expect(gh.tick.finishedAt).toEqual(finishedAt);
  });

  it('surfaces an active rate-limit cooldown but not an expired one', async () => {
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      connection({
        id: 'cooling_down',
        rateLimitState: {
          resetAt: new Date(Date.now() + 60_000).toISOString(),
        },
      }),
      connection({
        id: 'expired_cooldown',
        rateLimitState: {
          resetAt: new Date(Date.now() - 60_000).toISOString(),
        },
      }),
    ]);
    mockDefaults();

    const result = await svc.getSyncStatus('tenant-a');

    const byId = new Map(github(result).inProgress.map((r) => [r.id, r]));
    expect(byId.get('cooling_down')?.rateLimitedUntil).not.toBeNull();
    expect(byId.get('expired_cooldown')?.rateLimitedUntil).toBeNull();
  });

  it('computes nextSyncDueAt from lastSyncAt + the connection’s own syncIntervalMinutes', async () => {
    const lastSyncAt = new Date('2026-06-01T00:00:00.000Z');
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      connection({
        id: 'conn_1',
        lastSyncAt,
        config: { syncIntervalMinutes: 60 },
      }),
    ]);
    mockDefaults();

    const result = await svc.getSyncStatus('tenant-a');

    expect(github(result).inProgress[0].nextSyncDueAt).toEqual(
      new Date('2026-06-01T01:00:00.000Z'),
    );
  });

  it('defaults syncIntervalMinutes to 240 (4h) when a connection has none set', async () => {
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      connection({ id: 'conn_1', config: {} }),
    ]);
    mockDefaults();

    const result = await svc.getSyncStatus('tenant-a');

    expect(github(result).inProgress[0].syncIntervalMinutes).toBe(240);
  });

  it('rolls failing connections up into the summary, so one call answers "is the backfill healthy?"', async () => {
    const lastErrorAt = new Date('2026-08-14T06:00:00.000Z');
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      connection({ id: 'healthy', lastError: null, lastErrorAt: null }),
      connection({
        id: 'stuck',
        name: 'athmahealth/billing',
        lastError: 'GitHub rejected the token',
        lastErrorAt,
      }),
    ]);
    mockDefaults();

    const result = await svc.getSyncStatus('tenant-a');

    // Per-connection lastError already exists deeper in the tree — the summary
    // list is what makes "all 17 backfilled AND nothing failing" a single read.
    expect(result.summary.failing).toEqual([
      {
        sourceSystem: 'github',
        name: 'athmahealth/billing',
        error: 'GitHub rejected the token',
        lastErrorAt,
      },
    ]);
  });

  it('counts actively rate-limited connections in the summary — a pause, not a failure', async () => {
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      connection({
        id: 'cooling_down',
        rateLimitState: {
          resetAt: new Date(Date.now() + 60_000).toISOString(),
        },
      }),
      connection({
        id: 'expired_cooldown',
        rateLimitState: {
          resetAt: new Date(Date.now() - 60_000).toISOString(),
        },
      }),
    ]);
    mockDefaults();

    const result = await svc.getSyncStatus('tenant-a');

    // Distinguished from `failing`: a reserve pause during a deep backfill is
    // expected behavior, but it explains why progress has a slow tail.
    expect(result.summary.rateLimited).toBe(1);
    expect(result.summary.failing).toEqual([]);
  });

  it('scopes recent run history per source, newest first, with connection names attached', async () => {
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      connection({ id: 'conn_1', name: 'athmahealth/api' }),
    ]);
    mockDefaults();
    (prisma.connectionSyncRun.findMany as jest.Mock)
      .mockResolvedValueOnce([
        {
          id: 'run_2',
          connectionId: 'conn_1',
          sourceSystem: 'github',
          startedAt: new Date('2026-06-02T00:00:00.000Z'),
          finishedAt: new Date('2026-06-02T00:00:05.000Z'),
          eventsFetched: 5,
          eventsIngested: 5,
          status: 'success',
          errorMessage: null,
        },
      ])
      .mockResolvedValueOnce([]); // jira: no runs yet

    const result = await svc.getSyncStatus('tenant-a');

    expect(github(result).history).toEqual([
      expect.objectContaining({
        id: 'run_2',
        connectionName: 'athmahealth/api',
        eventsIngested: 5,
        status: 'success',
      }),
    ]);
    expect(
      result.sources.find((s) => s.sourceSystem === 'jira')?.history,
    ).toEqual([]);
  });
});

/**
 * `data_freshness` (METRICS.md §9). Poll-only ingestion runs on a 4-hour
 * default interval, so a board's numbers can be hours old while the page was
 * rendered a second ago — these assertions pin the "report the worst case,
 * never an average" contract that makes the disclosure honest.
 */
describe('ConnectionsService.getDataFreshness', () => {
  const prisma = {
    connection: { findMany: jest.fn() },
  } as unknown as PrismaService;

  const svc = new ConnectionsService(prisma);
  const findMany = prisma.connection.findMany as jest.Mock;

  afterEach(() => jest.clearAllMocks());

  it('reads only the calling tenant, and only active connections', async () => {
    findMany.mockResolvedValue([]);

    await svc.getDataFreshness('tenant-a');

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: 'tenant-a', status: 'active' },
      }),
    );
  });

  it('reports the OLDEST sync, because a board mixes sources', async () => {
    const recent = new Date(Date.now() - 60_000);
    const old = new Date(Date.now() - 4 * 60 * 60_000);
    findMany.mockResolvedValue([
      {
        sourceSystem: 'github',
        name: 'acme/api',
        lastSyncAt: recent,
        collectedThroughAt: null,
        lastError: null,
      },
      {
        sourceSystem: 'jira',
        name: 'acme jira',
        lastSyncAt: old,
        collectedThroughAt: null,
        lastError: null,
      },
    ]);

    const f = await svc.getDataFreshness('tenant-a');

    // Reporting `recent` here would tell a PM the Jira-derived sprint numbers
    // beside it were a minute old when they are four hours old.
    expect(f.lastSyncAt).toEqual(old);
    expect(f.staleSeconds).toBeGreaterThanOrEqual(4 * 60 * 60 - 5);
    expect(f.sources).toEqual([
      {
        sourceSystem: 'github',
        lastSyncAt: recent,
        collectedThroughAt: null,
      },
      { sourceSystem: 'jira', lastSyncAt: old, collectedThroughAt: null },
    ]);
  });

  it('counts never-synced connections separately from stale ones', async () => {
    const recent = new Date(Date.now() - 60_000);
    findMany.mockResolvedValue([
      {
        sourceSystem: 'github',
        name: 'acme/api',
        lastSyncAt: recent,
        lastError: null,
      },
      {
        sourceSystem: 'jira',
        name: 'acme jira',
        lastSyncAt: null,
        lastError: null,
      },
    ]);

    const f = await svc.getDataFreshness('tenant-a');

    // A connection that never ran has no age — its data is absent, not old.
    // Folding it into `lastSyncAt` would report a healthy-looking timestamp.
    expect(f.neverSynced).toBe(1);
    expect(f.lastSyncAt).toEqual(recent);
  });

  it("a never-synced connection doesn't pin its source to null once a sibling has synced", async () => {
    const recent = new Date(Date.now() - 60_000);
    findMany.mockResolvedValue([
      {
        sourceSystem: 'github',
        name: 'acme/new',
        lastSyncAt: null,
        collectedThroughAt: null,
        lastError: null,
      },
      {
        sourceSystem: 'github',
        name: 'acme/api',
        lastSyncAt: recent,
        collectedThroughAt: null,
        lastError: null,
      },
    ]);

    const f = await svc.getDataFreshness('tenant-a');

    expect(f.sources).toEqual([
      { sourceSystem: 'github', lastSyncAt: recent, collectedThroughAt: null },
    ]);
    expect(f.neverSynced).toBe(1);
  });

  it('reports completeness from collectedThroughAt, not from when we last called the API', async () => {
    // The distinction the whole freshness contract turns on. This connection
    // talked to GitHub a minute ago and is still 80 pages behind: "synced 1
    // minute ago" is true and useless. What a board needs to know is that
    // nothing after 06:00 has been collected.
    const justNow = new Date(Date.now() - 60_000);
    const throughEarlyMorning = new Date('2026-08-17T06:00:00.000Z');
    findMany.mockResolvedValue([
      {
        sourceSystem: 'github',
        name: 'acme/api',
        lastSyncAt: justNow,
        collectedThroughAt: throughEarlyMorning,
        lastError: null,
      },
    ]);

    const f = await svc.getDataFreshness('tenant-a');

    expect(f.collectedThroughAt).toEqual(throughEarlyMorning);
    expect(f.lastSyncAt).toEqual(justNow);
  });

  it('reports the OLDEST completeness across sources, because a board mixes them', async () => {
    const githubThrough = new Date('2026-08-17T06:00:00.000Z');
    const jiraThrough = new Date('2026-08-17T14:00:00.000Z');
    findMany.mockResolvedValue([
      {
        sourceSystem: 'github',
        name: 'acme/api',
        lastSyncAt: new Date(),
        collectedThroughAt: githubThrough,
        lastError: null,
      },
      {
        sourceSystem: 'jira',
        name: 'acme jira',
        lastSyncAt: new Date(),
        collectedThroughAt: jiraThrough,
        lastError: null,
      },
    ]);

    const f = await svc.getDataFreshness('tenant-a');

    // GitHub backfills slower than Jira polls — the exact asymmetry that makes
    // a mixed board disagree with itself. The older bound is the honest one.
    expect(f.collectedThroughAt).toEqual(githubThrough);
    expect(f.sources).toEqual([
      {
        sourceSystem: 'github',
        lastSyncAt: expect.any(Date),
        collectedThroughAt: githubThrough,
      },
      {
        sourceSystem: 'jira',
        lastSyncAt: expect.any(Date),
        collectedThroughAt: jiraThrough,
      },
    ]);
  });

  it('counts a still-backfilling connection as incomplete rather than letting siblings speak for it', async () => {
    // A connection mid-backfill has no completeness at all. Averaging it away
    // — or letting the finished sibling set the tenant's watermark — would
    // report the tenant complete through a time half its data predates.
    findMany.mockResolvedValue([
      {
        sourceSystem: 'github',
        name: 'acme/api',
        lastSyncAt: new Date(),
        collectedThroughAt: new Date('2026-08-17T06:00:00.000Z'),
        lastError: null,
      },
      {
        sourceSystem: 'github',
        name: 'acme/web',
        lastSyncAt: new Date(),
        collectedThroughAt: null,
        lastError: null,
      },
    ]);

    const f = await svc.getDataFreshness('tenant-a');

    expect(f.incomplete).toBe(1);
    expect(f.collectedThroughAt).toBeNull();
  });

  it('surfaces failing connections, whose slice is frozen at an unknown age', async () => {
    findMany.mockResolvedValue([
      {
        sourceSystem: 'jira',
        name: 'acme jira',
        lastSyncAt: new Date(Date.now() - 60_000),
        lastError: 'Jira rejected the search request',
      },
    ]);

    const f = await svc.getDataFreshness('tenant-a');

    // lastSyncAt alone looks healthy — a rejected pass still stamps it.
    expect(f.failing).toEqual([
      {
        sourceSystem: 'jira',
        name: 'acme jira',
        error: 'Jira rejected the search request',
      },
    ]);
  });
});
