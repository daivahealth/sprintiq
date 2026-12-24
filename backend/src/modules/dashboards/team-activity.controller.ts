import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Optional,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AUDIT_SINK, AuditSink } from '../../common/audit/audit-sink';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { Role } from '../../common/auth/role.enum';
import { AuthUser } from '../../common/tenancy/tenant-context.service';
import { SprintHealthDetailService } from '../../metrics/sprint-health-detail.service';
import { parseDateKeyParam } from './activity-range';
import { parseList } from './catalog.controller';

/**
 * Sprint Health's Daily check-ins and productivity panels, on the contract the
 * Team & Code Activity spec names. Check-ins (2026-12-16) replaced
 * `dashboards/sprint-health/check-ins`; productivity (2026-12-24) moved out of
 * the `dashboards/sprint-health` response.
 *
 * Check-ins has its own route because the grid pages by week: folding it into
 * `sprint-health` would re-run every sprint aggregate on each page flip.
 */
@Controller('team-activity')
export class TeamActivityController {
  constructor(
    private readonly detail: SprintHealthDetailService,
    @Optional() @Inject(AUDIT_SINK) private readonly audit?: AuditSink,
  ) {}

  /**
   * The highest/lowest contributor cards, and the per-developer table rated by
   * lines added against the team median (ADR-0017).
   *
   * Not `@Roles(ADMIN)`: the cards are figures only and every board viewer
   * gets them. The table names people, so `rows` is `null` for anyone but an
   * admin, and **each view of it is audit-logged before the names are
   * returned** — no audit row, no names.
   */
  @Get('productivity')
  async productivity(
    @CurrentUser() user: AuthUser,
    @Query('sprintId') sprintId?: string,
    @Query('projectId') projectId?: string,
  ) {
    if (!sprintId) {
      throw new BadRequestException('Query param "sprintId" is required.');
    }
    const projects = parseList(projectId);
    const view = await this.detail.productivity(sprintId, projects);
    if (!view) {
      throw new NotFoundException('Sprint not found, or it has not started.');
    }
    const computedAt = new Date().toISOString();
    if (!user.roles.includes(Role.ADMIN)) {
      return { ...view, rows: null, computedAt };
    }
    // The strict write rejects when the row was not stored; the default
    // `record` swallows failures, which would show the names unaudited.
    if (!this.audit?.recordStrict) {
      throw new ServiceUnavailableException(
        'The audit log is unavailable, so the developer table was not returned.',
      );
    }
    await this.audit.recordStrict({
      tenantId: user.tenantId,
      actorType: 'user',
      actorId: user.userId,
      action: 'team_activity.productivity.view',
      targetType: 'sprint',
      targetId: sprintId,
      metadata: { projects, shown: view.rows.map((row) => row.displayName) },
    });
    return { ...view, computedAt };
  }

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
