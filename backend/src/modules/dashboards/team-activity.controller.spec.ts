import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InsightsController } from './insights.controller';
import { TeamActivityController } from './team-activity.controller';

describe('TeamActivityController.checkIns', () => {
  function setup(
    view: unknown = { days: [], rows: [], page: 1, pageCount: 2 },
  ) {
    const detail = { checkIns: jest.fn().mockResolvedValue(view) };
    return {
      detail,
      controller: new TeamActivityController(detail as never),
    };
  }

  it('passes projects, date keys and the page through', async () => {
    const { controller, detail } = setup();
    const res = await controller.checkIns(
      '42',
      'ACT, NHC',
      '2026-12-06',
      '2026-12-12',
      '2',
    );
    expect(detail.checkIns).toHaveBeenCalledWith('42', ['ACT', 'NHC'], {
      from: '2026-12-06',
      to: '2026-12-12',
      page: 2,
    });
    expect(res).toMatchObject({ page: 1, pageCount: 2 });
    expect(res.computedAt).toEqual(expect.any(String));
  });

  it('defaults to page one of the whole sprint across every project', async () => {
    const { controller, detail } = setup();
    await controller.checkIns('42');
    expect(detail.checkIns).toHaveBeenCalledWith('42', [], {
      from: undefined,
      to: undefined,
      page: 1,
    });
  });

  it.each(['0', '-1', '1.5', 'two', '1e3'])('rejects page=%s', async (page) => {
    const { controller } = setup();
    await expect(
      controller.checkIns('42', undefined, undefined, undefined, page),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a missing sprint, a malformed date and an inverted range', async () => {
    const { controller, detail } = setup();
    await expect(controller.checkIns()).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      controller.checkIns('42', undefined, '06-12-2026'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.checkIns('42', undefined, '2026-12-12', '2026-12-06'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(detail.checkIns).not.toHaveBeenCalled();
  });

  it('404s an unknown sprint', async () => {
    const { controller } = setup(null);
    await expect(controller.checkIns('99')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('TeamActivityController.productivity', () => {
  const admin = { userId: 'u1', tenantId: 't1', roles: ['admin'] } as never;
  const manager = {
    userId: 'u2',
    tenantId: 't1',
    roles: ['eng_manager', 'developer'],
  } as never;

  const VIEW = {
    rows: [
      { developer: 'asha-r', displayName: 'Asha Rao', additions: 2450 },
      { developer: 'bala-i', displayName: 'Bala Iyer', additions: 90 },
    ],
    highest: { additions: 2450 },
    lowest: { additions: 90 },
    medianAdditions: 1205,
    gradeRule: 'the rule',
    commitsWithUnknownMergeStatus: 0,
    commitsWithoutLineChanges: 0,
  };

  function setup(view: unknown = VIEW) {
    const detail = { productivity: jest.fn().mockResolvedValue(view) };
    const audit = {
      record: jest.fn(),
      recordStrict: jest.fn().mockResolvedValue(undefined),
    };
    return {
      detail,
      audit,
      controller: new TeamActivityController(detail as never, audit as never),
    };
  }

  it('gives an admin the named table and audits who was shown', async () => {
    const { controller, detail, audit } = setup();
    const res = await controller.productivity(admin, '42', 'ACT, NHC');
    expect(detail.productivity).toHaveBeenCalledWith('42', ['ACT', 'NHC']);
    expect(res.rows).toEqual(VIEW.rows);
    expect(audit.recordStrict).toHaveBeenCalledWith({
      tenantId: 't1',
      actorType: 'user',
      actorId: 'u1',
      action: 'team_activity.productivity.view',
      targetType: 'sprint',
      targetId: '42',
      metadata: { projects: ['ACT', 'NHC'], shown: ['Asha Rao', 'Bala Iyer'] },
    });
  });

  it('gives every other role the cards with no name anywhere in the response', async () => {
    const { controller, audit } = setup();
    const res = await controller.productivity(manager, '42');
    expect(res).toMatchObject({
      rows: null,
      highest: { additions: 2450 },
      lowest: { additions: 90 },
    });
    expect(JSON.stringify(res)).not.toMatch(/asha|bala/i);
    expect(audit.recordStrict).not.toHaveBeenCalled();
  });

  it('returns no names when the audit write fails', async () => {
    const { controller, audit } = setup();
    audit.recordStrict.mockRejectedValue(new Error('db down'));
    await expect(controller.productivity(admin, '42')).rejects.toThrow(
      'db down',
    );
  });

  it('refuses the named table when no audit log is wired', async () => {
    const { detail } = setup();
    await expect(
      new TeamActivityController(detail as never).productivity(admin, '42'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rejects a missing sprint and 404s an unknown one without auditing', async () => {
    const { controller, audit } = setup(null);
    await expect(controller.productivity(admin)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(controller.productivity(admin, '99')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(audit.recordStrict).not.toHaveBeenCalled();
  });
});

// The board response is open to every role, so it must not carry the table.
describe('InsightsController.sprintHealth', () => {
  it('does not carry the productivity table', async () => {
    const panel = jest.fn().mockResolvedValue({});
    const productivity = jest.fn().mockResolvedValue({ rows: ['named'] });
    const controller = new InsightsController(
      { sprintHealth: panel } as never,
      {
        commitActivity: panel,
        qualityCheck: panel,
        workBreakdown: panel,
        productivity,
      } as never,
      ...([{}, {}, {}, {}, {}, {}] as unknown as [
        never,
        never,
        never,
        never,
        never,
        never,
      ]),
    );
    expect(await controller.sprintHealth('42')).not.toHaveProperty(
      'productivity',
    );
    expect(productivity).not.toHaveBeenCalled();
  });
});
