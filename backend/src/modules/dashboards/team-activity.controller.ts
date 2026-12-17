import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Query,
} from '@nestjs/common';
import { SprintHealthDetailService } from '../../metrics/sprint-health-detail.service';
import { parseDateKeyParam } from './activity-range';
import { parseList } from './catalog.controller';

/**
 * Sprint Health → Daily check-ins, on the contract the Team & Code Activity
 * spec names (2026-12-16). It replaced `dashboards/sprint-health/check-ins`.
 *
 * Its own route because the grid pages by week: folding it into
 * `sprint-health` would re-run every sprint aggregate on each page flip.
 */
@Controller('team-activity')
export class TeamActivityController {
  constructor(private readonly detail: SprintHealthDetailService) {}

  /**
   * Sub-tasks moved per developer per IST day, one Sunday-to-Saturday week a
   * page, split where a month begins (`checkInWeek`). `projectId` takes a comma-separated list of project keys, because
   * the board can select several. `from`/`to` are IST date keys, clamped into
   * the sprint's dates.
   */
  @Get('check-ins')
  async checkIns(
    @Query('sprintId') sprintId?: string,
    @Query('projectId') projectId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
  ) {
    if (!sprintId) {
      throw new BadRequestException('Query param "sprintId" is required.');
    }
    const fromKey = parseDateKeyParam(from, 'from');
    const toKey = parseDateKeyParam(to, 'to');
    if (fromKey && toKey && fromKey > toKey) {
      throw new BadRequestException(
        'Query param "from" must not be later than "to".',
      );
    }
    const view = await this.detail.checkIns(sprintId, parseList(projectId), {
      from: fromKey,
      to: toKey,
      page: parsePageParam(page),
    });
    if (!view) {
      throw new NotFoundException('Sprint not found.');
    }
    return { ...view, computedAt: new Date().toISOString() };
  }
}

function parsePageParam(value?: string): number {
  if (!value) {
    return 1;
  }
  if (!/^[1-9]\d{0,5}$/.test(value)) {
    throw new BadRequestException(
      'Query param "page" must be a whole number from 1.',
    );
  }
  return Number(value);
}
