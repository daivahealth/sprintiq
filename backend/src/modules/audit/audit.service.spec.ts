import { AuditService } from './audit.service';

/**
 * `record` is best effort (auditing never breaks a request); `recordStrict`
 * is the guarantee "audited before it happens" rests on (ADR-0014's Efforts
 * CSV export) — so a failed write must reject there, and only there.
 */
describe('AuditService', () => {
  const entry = {
    tenantId: 't1',
    actorType: 'user' as const,
    actorId: 'u1',
    action: 'dashboards.sprint_health.efforts.export',
    targetType: 'sprint',
    targetId: '42',
    metadata: { format: 'csv' },
  };

  function service(create: jest.Mock) {
    return new AuditService({ auditLog: { create } } as never);
  }

  it('record swallows a failed write', async () => {
    const create = jest.fn().mockRejectedValue(new Error('db down'));
    await expect(service(create).record(entry)).resolves.toBeUndefined();
  });

  it('recordStrict rejects a failed write', async () => {
    const create = jest.fn().mockRejectedValue(new Error('db down'));
    await expect(service(create).recordStrict(entry)).rejects.toThrow(
      'db down',
    );
  });

  it('both write the same row', async () => {
    const create = jest.fn().mockResolvedValue({});
    await service(create).record(entry);
    await service(create).recordStrict(entry);
    const [a, b] = create.mock.calls.map(([arg]) => {
      const { id, ...rest } = arg.data;
      expect(typeof id).toBe('string');
      return rest;
    });
    expect(a).toEqual(b);
    expect(a).toMatchObject({
      tenantId: 't1',
      action: entry.action,
      metadata: { format: 'csv' },
    });
  });
});
