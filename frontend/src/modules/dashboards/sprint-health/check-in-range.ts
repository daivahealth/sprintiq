/**
 * Date helpers for the Daily check-ins grid. The server decides the weeks;
 * these only format what came back. Every value is an
 * IST date key (`YYYY-MM-DD`), which compares correctly as a string.
 */

export interface DateRange {
  from: string;
  to: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** "8–14": which days of the sprint the visible week covers. */
export function sprintDaySpan(
  days: string[],
  range: DateRange,
  sprintFrom: string,
): string {
  const inside = days.filter((d) => d >= range.from && d <= range.to);
  if (inside.length === 0) return '';
  const nth = (day: string) =>
    Math.round((anchor(day).getTime() - anchor(sprintFrom).getTime()) / DAY_MS) + 1;
  const first = nth(inside[0]);
  const last = nth(inside[inside.length - 1]);
  return first === last ? `${first}` : `${first}–${last}`;
}

/**
 * Column heading. A fixed locale, so it never reads "5 Dec" beside "Dec 5".
 * The month is named even though a page now holds one month: the read-only
 * date box above is easy to miss.
 */
export function dayHeader(day: string): { weekday: string; date: string } {
  const d = anchor(day);
  return {
    weekday: d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
    date: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }),
  };
}

function anchor(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}
