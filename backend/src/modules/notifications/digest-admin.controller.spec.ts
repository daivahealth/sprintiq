import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  DigestAdminController,
  ListDigestRunsDto,
  RunDigestDto,
  CommitReportDto,
} from './digest-admin.controller';

describe('DigestAdminController', () => {
  const admin = {
    userId: 'user_1',
    tenantId: 'tenant_a',
    email: 'a@example.com',
    roles: ['admin'],
  };

  it('runs as a manual run attributed to the calling admin, in their tenant', async () => {
    const notifications = {
      runNoCommitDigest: jest.fn().mockResolvedValue({}),
    };
    const controller = new DigestAdminController(
      notifications as never,
      {} as never,
    );

    await controller.run(admin, { dryRun: true });

    expect(notifications.runNoCommitDigest).toHaveBeenCalledWith('tenant_a', {
      dryRun: true,
      trigger: 'manual',
      actorUserId: 'user_1',
    });
  });

  it("lists runs for the caller's tenant only, ten by default", async () => {
    const notifications = { listRuns: jest.fn().mockResolvedValue([]) };
    const controller = new DigestAdminController(
      notifications as never,
      {} as never,
    );

    await expect(controller.runs(admin, {})).resolves.toEqual({ runs: [] });
    expect(notifications.listRuns).toHaveBeenCalledWith('tenant_a', 10);
  });

  it.each([0, 31, 2.5])('rejects a runs limit of %s', (limit) => {
    const dto = plainToInstance(ListDigestRunsDto, { limit });
    expect(validateSync(dto)).toHaveLength(1);
  });
});

function errorsFor(day: unknown) {
  const dto = plainToInstance(RunDigestDto, { day });
  return validateSync(dto);
}

describe('RunDigestDto.day validation', () => {
  it('accepts a real calendar date', () => {
    expect(errorsFor('2026-09-17')).toHaveLength(0);
  });

  it('accepts a real leap-day date', () => {
    expect(errorsFor('2028-02-29')).toHaveLength(0);
  });

  it('accepts an absent day (defaults to the previous working day)', () => {
    expect(errorsFor(undefined)).toHaveLength(0);
  });

  it('rejects a date that silently rolls forward — 2026-02-30 is really 2 March', () => {
    // Shape-only validation (`\d{4}-\d{2}-\d{2}`) lets this through, and
    // `new Date('2026-02-30')` rolls to 2 March — the window queried would
    // then disagree with the `reportedDay` recorded on the run row.
    const errors = errorsFor('2026-02-30');
    expect(errors).toHaveLength(1);
    expect(errors[0].constraints).toEqual(
      expect.objectContaining({
        isRealCalendarDateKey: expect.stringContaining('real calendar date'),
      }),
    );
  });

  it('rejects a value that yields an Invalid Date — the freshness gate fails open otherwise', () => {
    // '9999-99-99' matches the shape regex but produces an Invalid Date.
    // `no-commit-detection.service.ts`'s freshness gate
    // (`!collectedThroughAt || collectedThroughAt < to`) is false on BOTH
    // sides against an Invalid Date `to`, so unguarded, the gate does not
    // withhold and execution continues on garbage input.
    const errors = errorsFor('9999-99-99');
    expect(errors).toHaveLength(1);
    expect(errors[0].constraints).toEqual(
      expect.objectContaining({
        isRealCalendarDateKey: expect.stringContaining('real calendar date'),
      }),
    );
  });

  it('still rejects a value with the wrong shape via the existing regex', () => {
    const errors = errorsFor('17-09-2026');
    expect(errors).toHaveLength(1);
    expect(errors[0].constraints).toEqual(
      expect.objectContaining({
        matches: expect.stringContaining('IST date key'),
      }),
    );
  });
});

describe('commit report', () => {
  const admin = {
    userId: 'user_1',
    tenantId: 'tenant_a',
    email: 'a@example.com',
    roles: ['admin'],
  };

  it("builds the caller's tenant's report, attributed to them, as an xlsx attachment", async () => {
    const commitReport = {
      build: jest.fn().mockResolvedValue({
        filename: 'commit-report-2026-11-17_to_2026-11-27.xlsx',
        buffer: Buffer.from('xlsx'),
      }),
    };
    const controller = new DigestAdminController(
      {} as never,
      commitReport as never,
    );

    const file = await controller.commitReportFile(admin, {
      from: '2026-11-17',
      to: '2026-11-27',
    });

    expect(commitReport.build).toHaveBeenCalledWith(
      'tenant_a',
      'user_1',
      '2026-11-17',
      '2026-11-27',
    );
    const headers = file.getHeaders();
    expect(headers.type).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(headers.disposition).toBe(
      'attachment; filename="commit-report-2026-11-17_to_2026-11-27.xlsx"',
    );
  });

  it("returns the caller's tenant's bounds", async () => {
    const commitReport = {
      bounds: jest.fn().mockResolvedValue({ earliestDay: '2026-11-17' }),
    };
    const controller = new DigestAdminController(
      {} as never,
      commitReport as never,
    );
    await controller.commitReportBounds(admin);
    expect(commitReport.bounds).toHaveBeenCalledWith('tenant_a');
  });

  function windowErrors(from: unknown, to: unknown) {
    return validateSync(plainToInstance(CommitReportDto, { from, to }));
  }

  it('accepts two real dates', () => {
    expect(windowErrors('2026-11-17', '2026-11-27')).toHaveLength(0);
  });

  it.each([
    [undefined, '2026-11-27'],
    ['2026-11-17', undefined],
    ['2026-02-30', '2026-03-02'],
    ['last-week', '2026-11-27'],
  ])('rejects from=%s to=%s', (from, to) => {
    expect(windowErrors(from, to)).toHaveLength(1);
  });
});
