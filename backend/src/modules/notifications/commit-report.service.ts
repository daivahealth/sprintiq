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
    return {
      earliestDay: await this.detection.earliestReportableDay(tenantId),
      latestDay: dayBefore(istDateKey(now)),
      maxDays: MAX_REPORT_DAYS,
    };
  }

  async build(
    tenantId: string,
    actorUserId: string,
    from: string,
    to: string,
    now: Date = new Date(),
  ): Promise<CommitReportFile> {
    const { earliestDay, latestDay } = await this.bounds(tenantId, now);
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
