import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  Matches,
  Max,
  Min,
  registerDecorator,
  ValidationOptions,
} from 'class-validator';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { Role } from '../../common/auth/role.enum';
import { Roles } from '../../common/auth/roles.decorator';
import { AuthUser } from '../../common/tenancy/tenant-context.service';
import { MAX_RUNS_LISTED, NotificationsService } from './notifications.service';
import { CommitReportService } from './commit-report.service';

/**
 * Whether a `YYYY-MM-DD` string names a real calendar date, not merely a
 * value that matches the shape.
 *
 * `2026-02-30` matches `\d{4}-\d{2}-\d{2}` and silently rolls forward to 2
 * March under `new Date(...)`/`Date.UTC(...)` arithmetic — the window queried
 * would then disagree with the `reportedDay` recorded on the run row.
 * `9999-99-99` matches the same shape and produces an Invalid Date, against
 * which `no-commit-detection.service.ts`'s freshness gate (`!collectedThroughAt
 * || collectedThroughAt < to`) is false on both sides — the gate fails OPEN
 * instead of withholding. Round-tripping the parsed parts back to the same
 * `YYYY-MM-DD` string catches both: a real date is the only input for which
 * the round trip is lossless.
 */
function isRealCalendarDateKey(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return false;
  }
  const [year, month, day] = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  ];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(date.getTime())) {
    return false;
  }
  const roundTrip = `${date.getUTCFullYear().toString().padStart(4, '0')}-${(
    date.getUTCMonth() + 1
  )
    .toString()
    .padStart(2, '0')}-${date.getUTCDate().toString().padStart(2, '0')}`;
  return roundTrip === value;
}

/** class-validator decorator wrapping `isRealCalendarDateKey`. */
function IsRealCalendarDateKey(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isRealCalendarDateKey',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown): boolean {
          return typeof value === 'string' && isRealCalendarDateKey(value);
        },
      },
    });
  };
}

export class RunDigestDto {
  /** IST day key. Defaults to the previous working day. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'day must be an IST date key, YYYY-MM-DD',
  })
  @IsRealCalendarDateKey({
    message: 'day must be a real calendar date, YYYY-MM-DD',
  })
  day?: string;

  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

export class CommitReportDto {
  /** First day of the window, IST date key. Not before the coverage floor. */
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'from must be an IST date key, YYYY-MM-DD',
  })
  @IsRealCalendarDateKey({
    message: 'from must be a real calendar date, YYYY-MM-DD',
  })
  from!: string;

  /** Last day of the window, IST date key. Not after the last finished day. */
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'to must be an IST date key, YYYY-MM-DD',
  })
  @IsRealCalendarDateKey({
    message: 'to must be a real calendar date, YYYY-MM-DD',
  })
  to!: string;
}

export class ListDigestRunsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_RUNS_LISTED)
  limit?: number;
}

/**
 * Manual control over the daily digest.
 *
 * `dryRun` is the important one: it returns the full computation — who would
 * be named, which roster entries did not resolve, whose data is incomplete,
 * and the collection freshness — and posts nothing. It is how the rule is
 * validated against real data before a single name reaches a channel, and how
 * a failed morning is inspected afterwards.
 *
 * **Deliberately not gated by `DIGEST_CRON_ENABLED`.** This calls
 * `NotificationsService.runNoCommitDigest()` directly, never through
 * `NotificationSchedulerService` — so the deployment-wide env kill switch
 * (`configuration.ts`'s `notifications.digestCronEnabled`) has no effect
 * here, on purpose. That switch disarms the *unattended* 09:30 IST cron; it
 * is not a statement that nobody may trigger a digest right now. This
 * endpoint is how a human performs one deliberate send and how the rollout's
 * dry run is performed (docs/deployment/README.md §6.4) — both must keep
 * working during an env-level disarm, e.g. investigating why the cron is
 * quiet, or validating output before turning per-tenant `dailyDigestEnabled`
 * on. Do not add an env-switch check here to "match" the scheduler.
 */
@Controller('admin/notifications/no-commit-digest')
export class DigestAdminController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly commitReport: CommitReportService,
  ) {}

  @Roles(Role.ADMIN)
  @Post('run')
  async run(@CurrentUser() user: AuthUser, @Body() dto: RunDigestDto) {
    return this.notifications.runNoCommitDigest(user.tenantId, {
      ...(dto.day ? { day: dto.day } : {}),
      ...(dto.dryRun === undefined ? {} : { dryRun: dto.dryRun }),
      ...(dto.force === undefined ? {} : { force: dto.force }),
      trigger: 'manual',
      actorUserId: user.userId,
    });
  }

  /**
   * Recent runs for the caller's tenant, newest first, without names — how an
   * admin confirms the weekday cron fired (`trigger: 'cron'`).
   */
  @Roles(Role.ADMIN)
  @Get('runs')
  async runs(@CurrentUser() user: AuthUser, @Query() dto: ListDigestRunsDto) {
    return {
      runs: await this.notifications.listRuns(user.tenantId, dto.limit ?? 10),
    };
  }

  /**
   * The window a commit report may cover: the audit coverage floor, the last
   * finished day, and the longest window. Names nobody, so not audited.
   */
  @Roles(Role.ADMIN)
  @Get('commit-report/bounds')
  async commitReportBounds(@CurrentUser() user: AuthUser) {
    return this.commitReport.bounds(user.tenantId);
  }

  /**
   * The commit check-in report as an Excel file (ADR-0009, 2026-12-02
   * amendment): the digest's own per-day list for each weekday from `from` to
   * `to`, admins only, every download audit-logged by the service.
   */
  @Roles(Role.ADMIN)
  @Get('commit-report')
  async commitReportFile(
    @CurrentUser() user: AuthUser,
    @Query() dto: CommitReportDto,
  ): Promise<StreamableFile> {
    const file = await this.commitReport.build(
      user.tenantId,
      user.userId,
      dto.from,
      dto.to,
    );
    return new StreamableFile(file.buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="${file.filename}"`,
    });
  }
}
