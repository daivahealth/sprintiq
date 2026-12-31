import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Query,
} from '@nestjs/common';
import { SprintHealthDetailService } from '../../metrics/sprint-health-detail.service';
import { parseList } from './catalog.controller';

/**
 * Sprint Health's Quality check panel, on the contract its spec names. Moved
 * out of the `dashboards/sprint-health` response on 2026-12-31.
 *
 * Counts only, no names, so it is open to every board viewer.
 */
@Controller('quality')
export class QualityController {
  constructor(private readonly detail: SprintHealthDetailService) {}

  /** `projectId` takes a comma-separated list, as on `team-activity`. */
  @Get('summary')
  async summary(
    @Query('sprintId') sprintId?: string,
    @Query('projectId') projectId?: string,
  ) {
    if (!sprintId) {
      throw new BadRequestException('Query param "sprintId" is required.');
    }
    const view = await this.detail.qualitySummary(
      sprintId,
      parseList(projectId),
    );
    if (!view) {
      throw new NotFoundException('Sprint not found, or it has not started.');
    }
    return { ...view, computedAt: new Date().toISOString() };
  }
}
