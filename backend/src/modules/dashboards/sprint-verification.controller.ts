import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Optional,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { AUDIT_SINK, AuditSink } from '../../common/audit/audit-sink';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { Role } from '../../common/auth/role.enum';
import { Roles } from '../../common/auth/roles.decorator';
import { AuthUser } from '../../common/tenancy/tenant-context.service';
import { SprintVerificationService } from '../../metrics/sprint-verification.service';

class StartVerificationDto {
  @IsString()
  @Matches(/^\d{1,12}$/)
  sprint!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(20, { each: true })
  projects?: string[];
}

const RUN_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const METRICS = new Set([
  'committers',
  'assignees',
  'commits',
  'prsRaised',
  'prsReviewed',
  'firstReview',
]);
const CATEGORIES = new Set([
  'missing_in_db',
  'only_in_db',
  'mismatched',
  'pending_sync',
  'unverifiable',
  'unmapped',
]);

function runId(id: string): string {
  if (!RUN_ID.test(id)) throw new BadRequestException('Not a run id.');
  return id;
}

function projectsParam(raw?: string): string[] | undefined {
  return raw === undefined
    ? undefined
    : raw
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
}

/**
 * Sprint verification (ADR-0017), started from the Sprint Health board:
 * admin-only, read-only checks of the Code Commit Activity tiles against Jira
 * and GitHub. Every route is
 * admin-only, takes the tenant from the JWT and reads rows by `{id, tenantId}`,
 * so another tenant's run id is a 404. Every call is audit-logged; the source
 * drill-down strictly, before it reads anything.
 */
@Controller('dashboards/sprint-health/verifications')
export class SprintVerificationController {
  constructor(
    private readonly verification: SprintVerificationService,
    @Optional() @Inject(AUDIT_SINK) private readonly audit?: AuditSink,
  ) {}

  /** Queue a run: 202 with its id; 409 with the active run's id while one runs. */
  @Roles(Role.ADMIN)
  @Post()
  @HttpCode(202)
  start(@CurrentUser() user: AuthUser, @Body() dto: StartVerificationDto) {
    return this.verification.start(
      user.tenantId,
      user.userId,
      dto.sprint,
      dto.projects ?? [],
    );
  }

  /** Past runs for a sprint (and scope, when given), newest first, without items. */
  @Roles(Role.ADMIN)
  @Get()
  async list(
    @CurrentUser() user: AuthUser,
    @Query('sprint') sprint?: string,
    @Query('projects') projects?: string,
    @Query('before') before?: string,
  ) {
    if (!sprint || !/^\d{1,12}$/.test(sprint)) {
      throw new BadRequestException('sprint is required.');
    }
    const runs = await this.verification.list(
      user.tenantId,
      sprint,
      projectsParam(projects),
      before ? runId(before) : undefined,
    );
    this.record(user, 'list', 'sprint', sprint, { runs: runs.length });
    return { runs };
  }

  /** One run: summary, window, coverage, unverified scopes, rules. */
  @Roles(Role.ADMIN)
  @Get(':id')
  async get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const run = await this.verification.get(user.tenantId, runId(id));
    this.record(user, 'view', 'sprint_verification_run', id, {
      status: run.status,
    });
    return run;
  }

  /** A run's discrepancies, 50 a page, filtered by metric and category. */
  @Roles(Role.ADMIN)
  @Get(':id/items')
  async items(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('metric') metric?: string,
    @Query('category') category?: string,
    @Query('offset') offset?: string,
  ) {
    if (metric && !METRICS.has(metric)) {
      throw new BadRequestException('Unknown metric.');
    }
    if (category && !CATEGORIES.has(category)) {
      throw new BadRequestException('Unknown category.');
    }
    const page = await this.verification.items(user.tenantId, runId(id), {
      metric,
      category,
      offset: offset ? Number(offset) || 0 : 0,
    });
    this.record(user, 'items.view', 'sprint_verification_run', id, {
      metric,
      category,
      offset,
    });
    return page;
  }

  /** One item's live Jira or GitHub record — read now, never stored. */
  @Roles(Role.ADMIN)
  @Get(':id/source')
  source(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('ref') ref?: string,
  ) {
    if (!ref || ref.length > 300) {
      throw new BadRequestException('ref is required.');
    }
    return this.verification.source(user.tenantId, user.userId, runId(id), ref);
  }

  private record(
    user: AuthUser,
    action: string,
    targetType: string,
    targetId: string,
    metadata: Record<string, unknown>,
  ) {
    this.audit?.record({
      tenantId: user.tenantId,
      actorType: 'user',
      actorId: user.userId,
      action: `dashboards.sprint_health.verification.${action}`,
      targetType,
      targetId,
      metadata,
    });
  }
}
