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
