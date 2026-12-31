import { BadRequestException, NotFoundException } from '@nestjs/common';
import { QualityController } from './quality.controller';

describe('QualityController.summary', () => {
  function setup(view: unknown = { storiesReleased: 18 }) {
    const detail = { qualitySummary: jest.fn().mockResolvedValue(view) };
    return { detail, controller: new QualityController(detail as never) };
  }

  it('passes the sprint and the project list through', async () => {
    const { controller, detail } = setup();
    const res = await controller.summary('42', 'ACT, NHC');
    expect(detail.qualitySummary).toHaveBeenCalledWith('42', ['ACT', 'NHC']);
    expect(res).toMatchObject({ storiesReleased: 18 });
    expect(res.computedAt).toEqual(expect.any(String));
  });

  it('rejects a missing sprint and an unknown one', async () => {
    const { controller } = setup(null);
    await expect(controller.summary()).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(controller.summary('99')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
