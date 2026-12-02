import { istDayKeyOffset } from '../../lib/utils';

/** Server route for the weekly commit report (ADR-0009, 2026-12-02 amendment). */
export const WEEKLY_REPORT_URL = '/api/admin/notifications/no-commit-digest/weekly-report';

export interface WeekOption {
  /** Monday, IST date key. */
  weekStart: string;
  label: string;
  /** The week has days that have not finished yet; they come out grey. */
  inProgress: boolean;
}

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function short(key: string): string {
  const d = new Date(`${key}T00:00:00.000Z`);
  return `${d.getUTCDate()} ${MONTH[d.getUTCMonth()]}`;
}

/** Monday of the IST week `key` falls in. */
export function mondayOf(key: string): string {
  const weekday = new Date(`${key}T00:00:00.000Z`).getUTCDay(); // 0 = Sunday
  return istDayKeyOffset(key, -((weekday + 6) % 7));
}

/**
 * The selectable weeks, newest first: this week (in progress unless it is the
 * weekend) and the `count - 1` before it. Mirrors the backend's
 * `lastCompletedWeekStart`: Friday has finished once Saturday starts.
 */
export function weekOptions(todayKey: string, count = 8): WeekOption[] {
  const thisMonday = mondayOf(todayKey);
  const weekday = new Date(`${todayKey}T00:00:00.000Z`).getUTCDay();
  const thisWeekFinished = weekday === 6 || weekday === 0;
  return Array.from({ length: count }, (_, i) => {
    const weekStart = istDayKeyOffset(thisMonday, -7 * i);
    const inProgress = i === 0 && !thisWeekFinished;
    const label = `${short(weekStart)} – ${short(istDayKeyOffset(weekStart, 4))}${inProgress ? ' (in progress)' : ''}`;
    return { weekStart, label, inProgress };
  });
}

/** The default selection: the most recent finished week. */
export function defaultWeek(options: readonly WeekOption[]): string {
  return (options.find((o) => !o.inProgress) ?? options[0]).weekStart;
}

/** Used when the server's Content-Disposition header can't be read. */
export function fallbackFilename(weekStart: string): string {
  return `weekly-commit-report-${weekStart}.xlsx`;
}
