import { WeeklyCommitReportService } from './weekly-commit-report.service';

function emptyDetection(day: string) {
  return {
    reportedDay: day,
    rosterCount: 1,
    evaluation: {
      flagged: [],
      unresolved: [],
      incomplete: [],
      suppressed: [],
      active: [{ developer: 'gh:asha', displayName: 'Asha' }],
    },
    withhold: null,
    lastSyncAt: null,
    unattributedCommits: 0,
  };
}

describe('WeeklyCommitReportService', () => {
  function setup() {
    const detection = {
      detect: jest.fn((_tenant: string, day: string) =>
        Promise.resolve(emptyDetection(day)),
      ),
    };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const service = new WeeklyCommitReportService(
      detection as never,
      audit as never,
    );
    return { detection, audit, service };
  }

  it('runs the digest detection for each finished weekday only, in the tenant', async () => {
    const { detection, service } = setup();
    // Wednesday 2 Dec 2026, 10:00 IST: Mon and Tue have finished.
    const now = new Date('2026-12-02T04:30:00.000Z');

    await service.build('tenant_a', 'user_1', '2026-11-30', now);

    expect(detection.detect.mock.calls).toEqual([
      ['tenant_a', '2026-11-30'],
      ['tenant_a', '2026-12-01'],
    ]);
  });

  it('defaults to the last finished week', async () => {
    const { detection, service } = setup();
    const now = new Date('2026-12-02T04:30:00.000Z');

    const file = await service.build('tenant_a', 'user_1', undefined, now);

    expect(file.filename).toBe('weekly-commit-report-2026-11-23.xlsx');
    expect(detection.detect).toHaveBeenCalledTimes(5);
  });

  it('audits every download, naming the admin', async () => {
    const { audit, service } = setup();
    const now = new Date('2026-12-02T04:30:00.000Z');

    await service.build('tenant_a', 'user_1', '2026-11-30', now);

    expect(audit.record).toHaveBeenCalledWith({
      tenantId: 'tenant_a',
      actorType: 'user',
      actorId: 'user_1',
      action: 'notification.weekly_commit_report.download',
      targetType: 'weekly_commit_report',
      targetId: '2026-11-30',
      metadata: {
        weekStart: '2026-11-30',
        rowCount: 1,
        withheldDays: [],
        pendingDays: ['2026-12-02', '2026-12-03', '2026-12-04'],
      },
    });
  });

  it('hands out no file when the audit write fails', async () => {
    const { audit, service } = setup();
    audit.record.mockRejectedValue(new Error('audit down'));

    await expect(
      service.build(
        'tenant_a',
        'user_1',
        '2026-11-23',
        new Date('2026-12-02T04:30:00.000Z'),
      ),
    ).rejects.toThrow('audit down');
  });
});
