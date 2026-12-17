import { BadRequestException, NotFoundException } from '@nestjs/common';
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
