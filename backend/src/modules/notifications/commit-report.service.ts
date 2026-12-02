import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { AUDIT_SINK, AuditSink } from '../../common/audit/audit-sink';
import { istDateKey } from '../../common/time';
import {
  DigestDetection,
  NoCommitDetectionService,
} from '../../metrics/no-commit-detection.service';
import {
  buildCommitGrid,
  commitReportFilename,
  MAX_REPORT_DAYS,
  renderCommitWorkbook,
  weekdaysBetween,
  windowLength,
} from './commit-report';

export interface CommitReportFile {
  filename: string;
  buffer: Buffer;
}

export interface CommitReportBounds {
  /** Earliest `from` allowed — the audit route's coverage floor; null when none applies. */
  earliestDay: string | null;
  /** Latest `to` allowed — the last day that has finished in IST. */
  latestDay: string;
  maxDays: number;
  /**
   * Why the digest's audit-coverage gate would withhold days in the allowed
   * range right now (sync still catching up); empty when it would not. Names
   * repositories and branches, never people.
   */
  syncGaps: string[];
}

/** The IST date key one calendar day before `key`. */
function dayBefore(key: string): string {
  return new Date(new Date(`${key}T00:00:00.000Z`).getTime() - 86_400_000)
    .toISOString()
    .slice(0, 10);
}

/**
 * Builds the admin-only commit check-in report (ADR-0009, 2026-12-02
 * amendment). Read-only against the digest: it runs `detect` for each weekday
 * in the window and writes no run row and no message.
 */
@Injectable()
export class CommitReportService {
  constructor(
    private readonly detection: NoCommitDetectionService,
    // Required, not `@Optional()`: an audit row for every download is a
    // condition of the ADR amendment, so a module graph without a sink must
    // fail at boot rather than hand out names unrecorded.
    @Inject(AUDIT_SINK) private readonly audit: AuditSink,
  ) {}

  async bounds(
    tenantId: string,
    now: Date = new Date(),
  ): Promise<CommitReportBounds> {
    const { earliestDay, latestDay } = await this.limits(tenantId, now);
    // Gate 1b's conditions are monotone in the day: unfinished ranges block
    // every day since they were created (strictest at the earliest day), and
    // "a sweep since the day ended" is strictest at the latest. Checking both
    // ends covers every day between them.
    const ends =
      earliestDay && earliestDay <= latestDay
        ? [earliestDay, latestDay]
        : [latestDay];
    return {
      earliestDay,
      latestDay,
      maxDays: MAX_REPORT_DAYS,
      syncGaps: await this.detection.auditSyncGaps(tenantId, ends),
    };
  }

  private async limits(tenantId: string, now: Date) {
    return {
      earliestDay: await this.detection.earliestReportableDay(tenantId),
      latestDay: dayBefore(istDateKey(now)),
    };
  }

  async build(
    tenantId: string,
    actorUserId: string,
    from: string,
    to: string,
    now: Date = new Date(),
  ): Promise<CommitReportFile> {
    const { earliestDay, latestDay } = await this.limits(tenantId, now);
    if (from > to) {
      throw new BadRequestException('from must be on or before to');
    }
    if (earliestDay && from < earliestDay) {
      throw new BadRequestException(
        `from must be on or after ${earliestDay}, the first day GitHub audit collection covers for every included organisation`,
      );
    }
    if (to > latestDay) {
      throw new BadRequestException(
        `to must be on or before ${latestDay}, the last finished day`,
      );
    }
    if (windowLength(from, to) > MAX_REPORT_DAYS) {
      throw new BadRequestException(
        `the window can be at most ${MAX_REPORT_DAYS} days`,
      );
    }
    const days = weekdaysBetween(from, to);
    if (days.length === 0) {
      throw new BadRequestException(
        'the window has no weekdays — weekends are not reported',
      );
    }

    // Sequential: each detection is several reads; no need to burst the pool.
    const detections: DigestDetection[] = [];
    for (const day of days) {
      detections.push(await this.detection.detect(tenantId, day));
    }
    const grid = buildCommitGrid(from, to, detections);

    // Recorded before the file is produced: if the audit write fails, no
    // names leave the server.
    await this.audit.record({
      tenantId,
      actorType: 'user',
      actorId: actorUserId,
      action: 'notification.commit_report.download',
      targetType: 'commit_report',
      targetId: `${from}_${to}`,
      metadata: {
        from,
        to,
        weekdays: days.length,
        rowCount: grid.rows.length,
        withheldDays: grid.days
          .filter((d) => d.status === 'withheld')
          .map((d) => d.day),
      },
    });

    return {
      filename: commitReportFilename(from, to),
      buffer: await renderCommitWorkbook(grid, now),
    };
  }
}
