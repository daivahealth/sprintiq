import { IngestionService } from './ingestion.service';

describe('IngestionService.replay (ADR-0015 repair)', () => {
  const build = () => {
    const prisma = {
      rawEvent: {
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
    };
    const eventBus = { publish: jest.fn().mockResolvedValue(undefined) };
    const service = new IngestionService(prisma as never, eventBus as never);
    return { prisma, eventBus, service };
  };

  it('replays a stored raw event with a payload patch, without writing a raw row', async () => {
    const { prisma, eventBus, service } = build();
    prisma.rawEvent.findFirst.mockResolvedValue({
      id: 'r1',
      tenantId: 'tenant_a',
      connectionId: 'c1',
      occurredAt: new Date('2026-09-20T00:00:00Z'),
      envelope: {
        eventType: 'code.pr.opened',
        data: { repoFullName: 'athmahealth/cssd', externalNumber: '1' },
      },
    });

    await service.replay('tenant_a', 'r1', { repoId: '1359746320' });

    expect(prisma.rawEvent.findFirst).toHaveBeenCalledWith({
      where: { id: 'r1', tenantId: 'tenant_a' },
    });
    expect(eventBus.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'code.pr.opened',
        tenantId: 'tenant_a',
        connectionId: 'c1',
        sourceEventIds: ['r1'],
        payload: {
          repoFullName: 'athmahealth/cssd',
          externalNumber: '1',
          repoId: '1359746320',
        },
      }),
    );
    expect(prisma.rawEvent.create).not.toHaveBeenCalled();
    expect(prisma.rawEvent.update).not.toHaveBeenCalled();
  });

  it('refuses a raw event from another tenant', async () => {
    const { prisma, eventBus, service } = build();
    prisma.rawEvent.findFirst.mockResolvedValue(null);
    await expect(service.replay('tenant_b', 'r1', {})).rejects.toThrow(
      /not found/,
    );
    expect(eventBus.publish).not.toHaveBeenCalled();
  });
});

/**
 * At-least-once storage (api/README.md §12 #76). An event stored as `received`
 * but never published — the process died, or a projector threw — used to be
 * "a duplicate" forever after: ACT-79905 (16 Sep) and the event the 1 Dec crash
 * interrupted never reached their tables. Nothing replayed them.
 */
describe('IngestionService — stuck events', () => {
  const NOW = new Date('2026-12-08T10:00:00Z');
  const build = (failures = 0) => {
    const prisma = {
      rawEvent: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 'raw_new' }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    const eventBus = { publish: jest.fn().mockResolvedValue({ failures }) };
    const service = new IngestionService(prisma as never, eventBus as never);
    return { prisma, eventBus, service };
  };
  const envelope = (over: Record<string, unknown> = {}) =>
    ({
      sourceSystem: 'jira',
      connectionId: 'c1',
      collectionMode: 'poll',
      eventType: 'planning.issue.updated',
      idempotencyKey: 'jira:v2:ACT-1:planning.issue.updated:t1',
      occurredAt: '2026-12-01T06:00:00Z',
      collectedAt: '2026-12-01T09:10:00Z',
      data: { externalKey: 'ACT-1' },
      ...over,
    }) as never;

  beforeAll(() => jest.useFakeTimers({ now: NOW }));
  afterAll(() => jest.useRealTimers());

  describe('ingest', () => {
    it('marks an event normalized only when every handler succeeded', async () => {
      const ok = build(0);
      await ok.service.ingest('t1', envelope());
      expect(ok.prisma.rawEvent.update).toHaveBeenCalledWith({
        where: { id: 'raw_new' },
        data: { processingStatus: 'normalized', processedAt: NOW },
      });

      const failing = build(1);
      const result = await failing.service.ingest('t1', envelope());
      expect(result.status).toBe('accepted');
      // Left `received`, with the attempt recorded so a retry backs off.
      expect(failing.prisma.rawEvent.update).toHaveBeenCalledWith({
        where: { id: 'raw_new' },
        data: { processedAt: NOW },
      });
    });

    it('drops a re-delivery of an event already normalized', async () => {
      const { prisma, eventBus, service } = build();
      prisma.rawEvent.findUnique.mockResolvedValue({
        id: 'raw_1',
        processingStatus: 'normalized',
        createdAt: new Date('2026-12-01T09:10:00Z'),
      });
      expect(await service.ingest('t1', envelope())).toEqual({
        status: 'duplicate',
        eventId: 'raw_1',
      });
      expect(eventBus.publish).not.toHaveBeenCalled();
    });

    it('processes a re-delivery of an event stuck at received', async () => {
      const { prisma, eventBus, service } = build();
      prisma.rawEvent.findUnique.mockResolvedValue({
        id: 'raw_1',
        processingStatus: 'received',
        createdAt: new Date('2026-12-01T09:10:00Z'),
      });

      const result = await service.ingest('t1', envelope());

      expect(result).toEqual({ status: 'accepted', eventId: 'raw_1' });
      expect(prisma.rawEvent.create).not.toHaveBeenCalled();
      // What is stored is what is projected: a PR key is not a content hash,
      // so a re-delivered envelope can carry newer data than the stuck row.
      expect(prisma.rawEvent.update).toHaveBeenCalledWith({
        where: { id: 'raw_1' },
        data: expect.objectContaining({
          envelope: expect.objectContaining({
            data: { externalKey: 'ACT-1' },
          }),
          occurredAt: new Date('2026-12-01T06:00:00Z'),
        }),
      });
      expect(eventBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'planning.issue.updated',
          tenantId: 't1',
          sourceEventIds: ['raw_1'],
          payload: { externalKey: 'ACT-1' },
        }),
      );
      expect(prisma.rawEvent.update).toHaveBeenCalledWith({
        where: { id: 'raw_1' },
        data: { processingStatus: 'normalized', processedAt: NOW },
      });
    });

    it('backs off re-delivery of a stuck event whose last attempt failed recently', async () => {
      // Without this, the worklog reconciler re-fetched — and re-failed — the
      // same issue every run while its projector kept throwing.
      const { prisma, eventBus, service } = build();
      prisma.rawEvent.findUnique.mockResolvedValue({
        id: 'raw_1',
        processingStatus: 'received',
        createdAt: new Date('2026-12-01T09:10:00Z'),
        processedAt: new Date(NOW.getTime() - 3_600_000),
      });
      expect((await service.ingest('t1', envelope())).status).toBe('duplicate');
      expect(eventBus.publish).not.toHaveBeenCalled();
    });

    it('strips NUL characters, which PostgreSQL JSON rejects — one would block the connection for good', async () => {
      const { prisma, service } = build();
      await service.ingest(
        't1',
        envelope({ data: { externalKey: 'ACT-1', title: 'a\u0000b' } }),
      );
      const stored = prisma.rawEvent.create.mock.calls[0][0].data.envelope;
      expect(stored.data.title).toBe('ab');
    });

    it('leaves the literal text \\u0000 alone — only the NUL character goes', async () => {
      const { prisma, service } = build();
      const message = 'escape \\u0000 in JSON; and a real one: x\u0000y';
      await service.ingest(
        't1',
        envelope({
          data: { externalKey: 'ACT-1', message, list: ['a\u0000'] },
        }),
      );
      const stored = prisma.rawEvent.create.mock.calls[0][0].data.envelope;
      expect(stored.data.message).toBe(
        'escape \\u0000 in JSON; and a real one: xy',
      );
      expect(stored.data.list).toEqual(['a']);
    });

    it('treats a received event still inside the grace window as in flight, not stuck', async () => {
      const { prisma, eventBus, service } = build();
      prisma.rawEvent.findUnique.mockResolvedValue({
        id: 'raw_1',
        processingStatus: 'received',
        createdAt: new Date(NOW.getTime() - 60_000),
      });
      expect((await service.ingest('t1', envelope())).status).toBe('duplicate');
      expect(eventBus.publish).not.toHaveBeenCalled();
    });
  });

  describe('recoverStuck', () => {
    const stuck = (over: Record<string, unknown> = {}) => ({
      id: 'raw_s',
      tenantId: 't1',
      connectionId: 'c1',
      sourceSystem: 'jira',
      eventType: 'planning.issue.updated',
      occurredAt: new Date('2026-09-16T11:32:00Z'),
      envelope: envelope({ data: { externalKey: 'ACT-79905' } }),
      ...over,
    });

    it('reads only this tenant’s events stuck past the grace window, and not one retried in the last 6 hours', async () => {
      const { prisma, service } = build();
      await service.recoverStuck('t1');
      expect(prisma.rawEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            tenantId: 't1',
            processingStatus: 'received',
            createdAt: { lt: new Date(NOW.getTime() - 5 * 60_000) },
            // Types with no rule never take a batch slot (they would pin it).
            eventType: {
              in: expect.arrayContaining([
                'planning.issue.worklogs',
                'code.repo.lifecycle',
              ]),
            },
            OR: [
              { processedAt: null },
              { processedAt: { lt: new Date(NOW.getTime() - 6 * 3_600_000) } },
            ],
          },
        }),
      );
    });

    it('records when a failing replay was attempted, so the next retry waits', async () => {
      // A legacy event its projector rejects outright (no repo id, ADR-0015)
      // would otherwise be retried — and logged as an error — every tick.
      const { prisma, service } = build(1);
      prisma.rawEvent.findMany.mockResolvedValue([stuck()]);
      await service.recoverStuck('t1');
      expect(prisma.rawEvent.update).toHaveBeenCalledWith({
        where: { id: 'raw_s' },
        data: { processedAt: NOW },
      });
    });

    it('replays an issue event when nothing newer for that issue was processed', async () => {
      const { prisma, eventBus, service } = build();
      prisma.rawEvent.findMany.mockResolvedValue([stuck()]);

      const result = await service.recoverStuck('t1');

      expect(prisma.rawEvent.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tenantId: 't1',
            sourceSystem: 'jira',
            processingStatus: 'normalized',
            eventType: {
              in: ['planning.issue.created', 'planning.issue.updated'],
            },
            occurredAt: { gte: new Date('2026-09-16T11:32:00Z') },
            AND: [
              {
                envelope: {
                  path: ['data', 'externalKey'],
                  equals: 'ACT-79905',
                },
              },
            ],
          }),
        }),
      );
      expect(eventBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceEventIds: ['raw_s'],
          payload: { externalKey: 'ACT-79905' },
        }),
      );
      expect(result).toEqual({
        replayed: 1,
        superseded: 0,
        stillFailing: 0,
        unknownType: 0,
      });
    });

    it('marks it superseded — never replays it — when a newer event for that issue was processed', async () => {
      // Replaying would roll the story back to an older state (and a stale
      // complete worklog set would delete hours logged since).
      const { prisma, eventBus, service } = build();
      prisma.rawEvent.findMany.mockResolvedValue([stuck()]);
      prisma.rawEvent.findFirst.mockResolvedValue({ id: 'raw_newer' });

      const result = await service.recoverStuck('t1');

      expect(eventBus.publish).not.toHaveBeenCalled();
      expect(prisma.rawEvent.update).toHaveBeenCalledWith({
        where: { id: 'raw_s' },
        data: { processingStatus: 'superseded', processedAt: NOW },
      });
      expect(result.superseded).toBe(1);
    });

    it('keys a worklog set on its issue, separately from the issue itself', async () => {
      const { prisma, service } = build();
      prisma.rawEvent.findMany.mockResolvedValue([
        stuck({
          eventType: 'planning.issue.worklogs',
          envelope: envelope({
            eventType: 'planning.issue.worklogs',
            data: { externalKey: 'ACT-1', complete: true, worklogs: [] },
          }),
        }),
      ]);
      await service.recoverStuck('t1');
      expect(prisma.rawEvent.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            eventType: { in: ['planning.issue.worklogs'] },
          }),
        }),
      );
    });

    it('replays immutable facts without looking for anything newer', async () => {
      const { prisma, eventBus, service } = build();
      prisma.rawEvent.findMany.mockResolvedValue([
        stuck({
          sourceSystem: 'github',
          eventType: 'code.commit.pushed',
          envelope: envelope({
            sourceSystem: 'github',
            eventType: 'code.commit.pushed',
            data: { sha: 'abc', repoId: '9' },
          }),
        }),
      ]);
      const result = await service.recoverStuck('t1');
      expect(prisma.rawEvent.findFirst).not.toHaveBeenCalled();
      expect(eventBus.publish).toHaveBeenCalledTimes(1);
      expect(result.replayed).toBe(1);
    });

    it('backs off an entity event it cannot identify, so it never pins the batch', async () => {
      const { prisma, eventBus, service } = build();
      prisma.rawEvent.findMany.mockResolvedValue([
        stuck({ envelope: envelope({ data: { title: 'no key' } }) }),
      ]);
      const result = await service.recoverStuck('t1');
      expect(eventBus.publish).not.toHaveBeenCalled();
      expect(prisma.rawEvent.update).toHaveBeenCalledWith({
        where: { id: 'raw_s' },
        data: { processedAt: NOW },
      });
      expect(result.unknownType).toBe(1);
    });

    it('replays a stuck repo lifecycle entry — each is its own audit document, never superseded', async () => {
      const { prisma, eventBus, service } = build();
      prisma.rawEvent.findMany.mockResolvedValue([
        stuck({
          sourceSystem: 'github',
          eventType: 'code.repo.lifecycle',
          envelope: envelope({
            sourceSystem: 'github',
            eventType: 'code.repo.lifecycle',
            data: { repoId: '9', action: 'repo.destroy', documentId: 'd1' },
          }),
        }),
      ]);
      const result = await service.recoverStuck('t1');
      expect(prisma.rawEvent.findFirst).not.toHaveBeenCalled();
      expect(eventBus.publish).toHaveBeenCalledTimes(1);
      expect(result.replayed).toBe(1);
    });

    it('keeps an event stuck, and counts it, when a handler still fails on replay', async () => {
      const { prisma, service } = build(1);
      prisma.rawEvent.findMany.mockResolvedValue([stuck()]);
      const result = await service.recoverStuck('t1');
      expect(prisma.rawEvent.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ processingStatus: 'normalized' }),
        }),
      );
      expect(result).toMatchObject({ replayed: 0, stillFailing: 1 });
    });
  });
});
