import { Inject, Injectable } from '@nestjs/common';
import { AUDIT_SINK, AuditSink } from '../../common/audit/audit-sink';
import { istDateKey } from '../../common/time';
import { NoCommitDetectionService } from '../../metrics/no-commit-detection.service';
import {
  buildWeeklyGrid,
  lastCompletedWeekStart,
  renderWeeklyWorkbook,
  weekdayKeys,
  weeklyReportFilename,
  WeeklyDayInput,
} from './weekly-commit-report';

export interface WeeklyReportFile {
  filename: string;
  buffer: Buffer;
}

/**
 * Builds the admin-only weekly commit report (ADR-0009, 2026-12-02
 * amendment). Read-only against the digest: it runs `detect` for each
 * finished weekday and writes no run row and no message.
 */
@Injectable()
export class WeeklyCommitReportService {
  constructor(
    private readonly detection: NoCommitDetectionService,
    // Required, not `@Optional()`: an audit row for every download is a
    // condition of the ADR amendment, so a module graph without a sink must
    // fail at boot rather than hand out names unrecorded.
    @Inject(AUDIT_SINK) private readonly audit: AuditSink,
  ) {}

  async build(
    tenantId: string,
    actorUserId: string,
    weekStart?: string,
    now: Date = new Date(),
  ): Promise<WeeklyReportFile> {
    const todayKey = istDateKey(now);
    const start = weekStart ?? lastCompletedWeekStart(todayKey);

    // Sequential: five detections, each several reads; no need to burst the pool.
    const inputs: WeeklyDayInput[] = [];
    for (const day of weekdayKeys(start)) {
      inputs.push({
        day,
        // A day is evaluated only once it has finished in IST.
        detection:
          day < todayKey ? await this.detection.detect(tenantId, day) : null,
      });
    }
    const grid = buildWeeklyGrid(start, inputs);

    // Recorded before the file is produced: if the audit write fails, no
    // names leave the server.
    await this.audit.record({
      tenantId,
      actorType: 'user',
      actorId: actorUserId,
      action: 'notification.weekly_commit_report.download',
      targetType: 'weekly_commit_report',
      targetId: start,
      metadata: {
        weekStart: start,
        rowCount: grid.rows.length,
        withheldDays: grid.days
          .filter((d) => d.status === 'withheld')
          .map((d) => d.day),
        pendingDays: grid.days
          .filter((d) => d.status === 'pending')
          .map((d) => d.day),
      },
    });

    return {
      filename: weeklyReportFilename(start),
      buffer: await renderWeeklyWorkbook(grid, now),
    };
  }
}
