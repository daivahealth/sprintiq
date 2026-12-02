import { BadRequestException } from '@nestjs/common';
import { CommitReportService } from './commit-report.service';

function detectionFor(day: string) {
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

// Wednesday 2 Dec 2026, 10:00 IST: the last finished day is Tue 1 Dec.
const NOW = new Date('2026-12-02T04:30:00.000Z');

describe('CommitReportService', () => {
  function setup(earliestDay: string | null = '2026-11-17') {
    const detection = {
      detect: jest.fn((_tenant: string, day: string) =>
        Promise.resolve(detectionFor(day)),
      ),
      earliestReportableDay: jest.fn().mockResolvedValue(earliestDay),
      auditSyncGaps: jest.fn().mockResolvedValue([] as string[]),
    };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const service = new CommitReportService(detection as never, audit as never);
    return { detection, audit, service };
  }

  it('reports the coverage floor, the last finished day and the cap', async () => {
    const { service, detection } = setup();
    await expect(service.bounds('tenant_a', NOW)).resolves.toEqual({
      earliestDay: '2026-11-17',
      latestDay: '2026-12-01',
      maxDays: 31,
      syncGaps: [],
    });
    expect(detection.earliestReportableDay).toHaveBeenCalledWith('tenant_a');
  });

  it('checks sync coverage at both ends of the allowed range and passes the gaps on', async () => {
    const { service, detection } = setup();
    detection.auditSyncGaps.mockResolvedValue(['2 unfinished range(s): x@y']);

    const bounds = await service.bounds('tenant_a', NOW);

    expect(detection.auditSyncGaps).toHaveBeenCalledWith('tenant_a', [
      '2026-11-17',
      '2026-12-01',
    ]);
    expect(bounds.syncGaps).toEqual(['2 unfinished range(s): x@y']);
  });

  it('checks only the last finished day when there is no floor', async () => {
    const { service, detection } = setup(null);
    await service.bounds('tenant_a', NOW);
    expect(detection.auditSyncGaps).toHaveBeenCalledWith('tenant_a', [
      '2026-12-01',
    ]);
  });

  it('does not run the sync check when building a file', async () => {
    const { service, detection } = setup();
    await service.build('tenant_a', 'user_1', '2026-11-23', '2026-11-24', NOW);
    expect(detection.auditSyncGaps).not.toHaveBeenCalled();
  });

  it('runs the digest detection for each weekday in the window, in the tenant', async () => {
    const { detection, service } = setup();

    const file = await service.build(
      'tenant_a',
      'user_1',
      '2026-11-20',
      '2026-11-24',
      NOW,
    );

    expect(detection.detect.mock.calls).toEqual([
      ['tenant_a', '2026-11-20'],
      ['tenant_a', '2026-11-23'],
      ['tenant_a', '2026-11-24'],
    ]);
    expect(file.filename).toBe('commit-report-2026-11-20_to_2026-11-24.xlsx');
  });

  it('audits every download, naming the admin', async () => {
    const { audit, service } = setup();

    await service.build('tenant_a', 'user_1', '2026-11-20', '2026-11-24', NOW);

    expect(audit.record).toHaveBeenCalledWith({
      tenantId: 'tenant_a',
      actorType: 'user',
      actorId: 'user_1',
      action: 'notification.commit_report.download',
      targetType: 'commit_report',
      targetId: '2026-11-20_2026-11-24',
      metadata: {
        from: '2026-11-20',
        to: '2026-11-24',
        weekdays: 3,
        rowCount: 1,
        withheldDays: [],
      },
    });
  });

  it('hands out no file when the audit write fails', async () => {
    const { audit, service } = setup();
    audit.record.mockRejectedValue(new Error('audit down'));

    await expect(
      service.build('tenant_a', 'user_1', '2026-11-23', '2026-11-27', NOW),
    ).rejects.toThrow('audit down');
  });

  it.each([
    ['2026-11-16', '2026-11-20', 'on or after 2026-11-17'],
    ['2026-11-24', '2026-11-23', 'on or before to'],
    ['2026-11-30', '2026-12-02', 'on or before 2026-12-01'],
    ['2026-11-28', '2026-11-29', 'no weekdays'],
  ])('rejects from=%s to=%s (%s), reading nothing', async (from, to, msg) => {
    const { service, detection, audit } = setup();
    const call = service.build('tenant_a', 'user_1', from, to, NOW);
    await expect(call).rejects.toThrow(BadRequestException);
    await expect(call).rejects.toThrow(msg);
    expect(detection.detect).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('rejects a window longer than 31 days', async () => {
    const { service } = setup(null);
    await expect(
      service.build('tenant_a', 'user_1', '2026-10-01', '2026-11-01', NOW),
    ).rejects.toThrow('at most 31 days');
  });

  it('has no floor when the audit route does not apply', async () => {
    const { service, detection } = setup(null);
    await service.build('tenant_a', 'user_1', '2026-10-01', '2026-10-02', NOW);
    expect(detection.detect).toHaveBeenCalledTimes(2);
  });
});
