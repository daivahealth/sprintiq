import { istDayKeyOffset } from '../../lib/utils';

/** Server routes for the commit check-in report (ADR-0009, 2026-12-02 amendment). */
export const COMMIT_REPORT_URL = '/api/admin/notifications/no-commit-digest/commit-report';
export const COMMIT_REPORT_BOUNDS_URL = `${COMMIT_REPORT_URL}/bounds`;

/** What `GET …/commit-report/bounds` returns. */
export interface CommitReportBounds {
  /** Earliest allowed `from`: the audit route's coverage floor; null when none applies. */
  earliestDay: string | null;
  /** Latest allowed `to`: the last finished IST day. */
  latestDay: string;
  maxDays: number;
  /**
   * Why the digest's audit-coverage gate would withhold days right now (the
   * GitHub sync still catching up). Empty when it would not.
   */
  syncGaps: string[];
}

/** How many sync gaps the panel lists before summarising the rest. */
export const SYNC_GAPS_SHOWN = 3;

/**
 * The warning the panel shows before download while the sync is behind, or
 * null when nothing would be withheld for that reason.
 */
export function syncNotice(bounds: CommitReportBounds): { gaps: string[]; more: number } | null {
  if (bounds.syncGaps.length === 0) return null;
  return {
    gaps: bounds.syncGaps.slice(0, SYNC_GAPS_SHOWN),
    more: Math.max(0, bounds.syncGaps.length - SYNC_GAPS_SHOWN),
  };
}

export interface CommitReportWindow {
  from: string;
  to: string;
}

function weekday(key: string): number {
  return new Date(`${key}T00:00:00.000Z`).getUTCDay();
}

/** Calendar days from `from` to `to`, counting both ends. Mirrors the backend. */
export function windowLength(from: string, to: string): number {
  const ms = new Date(`${to}T00:00:00.000Z`).getTime() - new Date(`${from}T00:00:00.000Z`).getTime();
  return Math.round(ms / 86_400_000) + 1;
}

/** Mon–Fri days from `from` to `to` inclusive. Mirrors the backend's `weekdaysBetween`. */
export function weekdayCount(from: string, to: string): number {
  let count = 0;
  for (let key = from; key <= to; key = istDayKeyOffset(key, 1)) {
    const w = weekday(key);
    if (w !== 0 && w !== 6) count += 1;
  }
  return count;
}

/**
 * The window the pickers open on: the most recent finished Mon–Fri week,
 * clipped to the bounds so it is always a window the server accepts.
 */
export function defaultWindow(bounds: CommitReportBounds): CommitReportWindow {
  const latest = bounds.latestDay;
  // The Friday on or before the last finished day.
  const back = (weekday(latest) + 2) % 7;
  const friday = istDayKeyOffset(latest, -back);
  let from = istDayKeyOffset(friday, -4);
  if (bounds.earliestDay && from < bounds.earliestDay) from = bounds.earliestDay;
  const to = friday < from ? latest : friday;
  return { from, to };
}

/** Why the server would refuse this window, in the same words, or null if it is fine. */
export function windowProblem(window: CommitReportWindow, bounds: CommitReportBounds): string | null {
  const { from, to } = window;
  if (!from || !to) return 'Choose both a from and a to date.';
  if (from > to) return 'From must be on or before To.';
  if (bounds.earliestDay && from < bounds.earliestDay) {
    return `From can't be before ${bounds.earliestDay} — GitHub audit collection covers every organisation only from then.`;
  }
  if (to > bounds.latestDay) return `To can't be after ${bounds.latestDay}, the last finished day.`;
  if (windowLength(from, to) > bounds.maxDays) return `The window can be at most ${bounds.maxDays} days.`;
  if (weekdayCount(from, to) === 0) return 'The window has no weekdays — weekends are not reported.';
  return null;
}

export function commitReportUrl(window: CommitReportWindow): string {
  const params = new URLSearchParams({ from: window.from, to: window.to });
  return `${COMMIT_REPORT_URL}?${params.toString()}`;
}

/** Used when the server's Content-Disposition header can't be read. */
export function fallbackFilename(window: CommitReportWindow): string {
  return `commit-report-${window.from}_to_${window.to}.xlsx`;
}
