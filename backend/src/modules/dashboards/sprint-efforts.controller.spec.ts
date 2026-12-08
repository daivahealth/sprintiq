import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Role } from '../../common/auth/role.enum';
import { ROLES_KEY } from '../../common/auth/roles.decorator';
import { InsightsController } from './insights.controller';

/**
 * Efforts names people beside their logged hours, and the decision that
 * permits it (ADR-0014) covers admins only with every view audited — so both
 * are conditions of the feature, pinned here, not details.
 */
describe('InsightsController.sprintEfforts', () => {
  const user = { userId: 'u1', tenantId: 't1', roles: ['admin'] } as never;

  function setup(
    view: unknown = {
      days: ['2026-11-17', '2026-11-18'],
      rows: [{ displayName: 'ASHA RAO' }, { displayName: 'BALA IYER' }],
    },
  ) {
    const detail = { efforts: jest.fn().mockResolvedValue(view) };
    const audit = {
      record: jest.fn().mockResolvedValue(undefined),
      recordStrict: jest.fn().mockResolvedValue(undefined),
    };
    const controller = new InsightsController(
      {} as never,
      detail as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      audit as never,
    );
    return { controller, detail, audit };
  }

  it('is restricted to the admin role', () => {
    expect(
      Reflect.getMetadata(
        ROLES_KEY,
        InsightsController.prototype.sprintEfforts,
      ),
    ).toEqual([Role.ADMIN]);
  });

  it('passes IST day bounds through, reads the whole sprint, and audits who was shown', async () => {
    const { controller, detail, audit } = setup();
    await controller.sprintEfforts(user, '42', '2026-11-17', '2026-11-18');

    // No project filter: the page follows people, not projects.
    expect(detail.efforts).toHaveBeenCalledWith(
      '42',
      [],
      new Date('2026-11-16T18:30:00.000Z'),
      new Date('2026-11-18T18:29:59.999Z'),
    );
    expect(audit.record).toHaveBeenCalledWith({
      tenantId: 't1',
      actorType: 'user',
      actorId: 'u1',
      action: 'dashboards.sprint_health.efforts.view',
      targetType: 'sprint',
      targetId: '42',
      metadata: {
        from: '2026-11-17',
        to: '2026-11-18',
        shown: ['ASHA RAO', 'BALA IYER'],
      },
    });
  });

  it('restricts the sprint picker to admins too', () => {
    expect(
      Reflect.getMetadata(
        ROLES_KEY,
        InsightsController.prototype.sprintEffortsSprints,
      ),
    ).toEqual([Role.ADMIN]);
  });

  describe('sprintEffortsExport (CSV, amendment 2026-12-08)', () => {
    const csvView = {
      days: ['2026-11-17', '2026-11-18'],
      rows: [
        {
          id: 'p1',
          displayName: 'ASHA RAO',
          status: 'matched',
          effortSeconds: [3600, 0],
        },
      ],
      sprintFrom: '2026-11-17',
      sprintTo: '2026-11-18',
      sprintName: 'Nov Sprint',
      rule: 'the rule',
      roster: { listed: 1, shown: 1, gaps: 0, suppressed: 0 },
      disclosures: {
        itemsInScope: 0,
        itemsWithoutWorklogSnapshot: 0,
        worklogsUncounted: 0,
      },
    };

    async function body(file: { getStream(): NodeJS.ReadableStream }) {
      const chunks: Buffer[] = [];
      for await (const chunk of file.getStream()) {
        chunks.push(Buffer.from(chunk as Buffer));
      }
      return Buffer.concat(chunks).toString('utf8');
    }

    it('is restricted to the admin role', () => {
      expect(
        Reflect.getMetadata(
          ROLES_KEY,
          InsightsController.prototype.sprintEffortsExport,
        ),
      ).toEqual([Role.ADMIN]);
    });

    it('defaults to the whole elapsed sprint — start to now, clamped by the service', async () => {
      const { controller, detail } = setup(csvView);
      const before = Date.now();
      await controller.sprintEffortsExport(user, '42');
      const [sprintArg, projects, from, to] = detail.efforts.mock.calls[0];
      expect(sprintArg).toBe('42');
      expect(projects).toEqual([]);
      expect(from).toBeUndefined();
      expect(to).toBeInstanceOf(Date);
      expect((to as Date).getTime()).toBeGreaterThanOrEqual(before);
    });

    it('passes explicit IST day bounds through', async () => {
      const { controller, detail } = setup(csvView);
      await controller.sprintEffortsExport(
        user,
        '42',
        '2026-11-17',
        '2026-11-18',
      );
      expect(detail.efforts).toHaveBeenCalledWith(
        '42',
        [],
        new Date('2026-11-16T18:30:00.000Z'),
        new Date('2026-11-18T18:29:59.999Z'),
      );
    });

    it('audits the download (strictly) before producing the file, and returns a named CSV', async () => {
      const { controller, audit } = setup(csvView);
      const file = await controller.sprintEffortsExport(user, '42');
      expect(audit.record).not.toHaveBeenCalled();
      expect(audit.recordStrict).toHaveBeenCalledWith({
        tenantId: 't1',
        actorType: 'user',
        actorId: 'u1',
        action: 'dashboards.sprint_health.efforts.export',
        targetType: 'sprint',
        targetId: '42',
        metadata: {
          format: 'csv',
          from: '2026-11-17',
          to: '2026-11-18',
          shown: ['ASHA RAO'],
        },
      });
      const headers = file.getHeaders();
      expect(headers.type).toBe('text/csv; charset=utf-8');
      expect(headers.disposition).toBe(
        'attachment; filename="sprint-efforts-42-2026-11-17_to_2026-11-18.csv"',
      );
      const text = await body(file);
      expect(text).toContain('ASHA RAO,Matched by name,1,0,');
      expect(text).toContain('Sprint,Nov Sprint (42)');
      expect(text).toContain('Rule,the rule');
    });

    it('produces no file when the audit write fails', async () => {
      const { controller, audit } = setup(csvView);
      audit.recordStrict.mockRejectedValueOnce(new Error('audit down'));
      await expect(controller.sprintEffortsExport(user, '42')).rejects.toThrow(
        'audit down',
      );
    });

    it('refuses to export with no audit sink at all', async () => {
      const detail = { efforts: jest.fn().mockResolvedValue(csvView) };
      const controller = new InsightsController(
        {} as never,
        detail as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      await expect(
        controller.sprintEffortsExport(user, '42'),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(detail.efforts).not.toHaveBeenCalled();
    });

    it('refuses with a best-effort sink only — it could swallow a failed write', async () => {
      const detail = { efforts: jest.fn().mockResolvedValue(csvView) };
      const controller = new InsightsController(
        {} as never,
        detail as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { record: jest.fn() } as never,
      );
      await expect(
        controller.sprintEffortsExport(user, '42'),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(detail.efforts).not.toHaveBeenCalled();
    });

    it('404s an unknown sprint without an audit row', async () => {
      const { controller, audit } = setup(null);
      await expect(
        controller.sprintEffortsExport(user, 'nope'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(audit.recordStrict).not.toHaveBeenCalled();
    });
  });

  it('404s an unknown sprint, without an audit row for a view that never happened', async () => {
    const { controller, audit } = setup(null);
    await expect(controller.sprintEfforts(user, 'nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(audit.record).not.toHaveBeenCalled();
  });
});
