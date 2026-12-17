import { istDateKey } from '../common/time';

/**
 * Sprint Health → Daily check-ins: the calendar and the counting, free of any
 * data access. `SprintHealthDetailService#checkIns` does the reads.
 *
 * Everything here speaks IST date keys (`YYYY-MM-DD`). They are parsed as UTC
 * midnight purely as a stable anchor for day arithmetic.
 */

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;

export interface DateRange {
  from: string;
  to: string;
}

export interface CheckInDay {
  /** IST date key. */
  date: string;
  /**
   * False for a day that has not happened yet. Its counts are `null`: a zero
   * there would read as "nobody moved anything". (Days outside the sprint, the
   * range or the page's month are not columns at all.)
   */
  counted: boolean;
}

/** A sub-task behind one number, with what that person changed that day. */
export interface CheckInTicket {
  key: string;
  title: string;
  /** In time order. `from` is null when Jira recorded no earlier status. */
  changes: { from: string | null; to: string }[];
}

export interface CheckInRow {
  /**
   * Canonical developer id where the Jira author bridges to one (the same
   * identity `productivity` reports under), else the raw Jira author login.
   */
  developer: string;
  displayName: string;
  /** Distinct sub-tasks moved, one entry per `days`; null where not counted. */
  counts: (number | null)[];
  /** The sub-tasks each count is made of, in the order first moved. */
  tickets: (CheckInTicket[] | null)[];
  /** Sum of the visible days — a sub-task moved on two days counts twice. */
  total: number;
}

export interface CheckInWeek {
  /**
   * The page's days, one to seven: a Sunday-to-Saturday week cut to the range
   * and to a single calendar month (2026-12-17).
   */
  days: CheckInDay[];
  /** The range the pages cover: the request clamped into the sprint. */
  from: string;
  to: string;
  /** 1-based, clamped into `pageCount`. */
  page: number;
  pageCount: number;
}

export interface CheckInsView extends CheckInWeek {
  /** Sorted by `total` descending — an activity picture, not a register. */
  rows: CheckInRow[];
  /** The sprint's own dates — what the date picker is limited to. */
  sprintFrom: string;
  sprintTo: string;
}

/** A status change already attributed to a person. */
export interface AttributedMove {
  person: string;
  displayName: string;
  externalKey: string;
  title: string;
  fromStatus: string | null;
  toStatus: string;
  transitionedAt: Date;
}

/**
 * The calendar days a sprint covers, both ends included.
 *
 * The planned dates, not the elapsed ones, so the page count is the same on
 * the sprint's third day as after it closes. The end date always
 * counts, even when the sprint ends at 00:00 on it: Jira sprints are set by
 * date, and "ends 31 Dec 00:00" means the 31st included. A sprint with no end
 * date runs to today.
 */
export function sprintDateBounds(
  startAt: Date,
  endAt: Date | null,
  today: string,
): DateRange {
  const from = istDateKey(startAt);
  const to = endAt ? istDateKey(endAt) : today;
  return { from, to: to < from ? from : to };
}

/**
 * One page of the chosen range: a Sunday-to-Saturday week, cut to the range
 * and split where a month begins (2026-12-17). A week reaching into another
 * month is two pages, so a page never shows days from two months and no day
 * of the range is lost: a Dec 1–31 sprint is Dec 1–5, 6–12, 13–19, 20–26 and
 * 27–31; a sprint over Nov 29 – Dec 5 is Nov 29–30, then Dec 1–5.
 *
 * A range reaching outside the sprint is clamped into it, and one wholly
 * outside degrades to the sprint's nearest day, so a stale link still shows a
 * real week.
 */
export function checkInWeek(
  sprint: DateRange,
  requested: Partial<DateRange>,
  page: number,
  today: string,
): CheckInWeek {
  const clamp = (key: string) =>
    key < sprint.from ? sprint.from : key > sprint.to ? sprint.to : key;
  const from = clamp(requested.from ?? sprint.from);
  const end = clamp(requested.to ?? sprint.to);
  const to = end < from ? from : end;

  const pages = monthWeekPages(from, to);
  const current = Math.min(Math.max(1, page), pages.length);
  const [first, last] = pages[current - 1];

  const days: CheckInDay[] = [];
  for (let at = anchorOf(first); at <= anchorOf(last); at += DAY_MS) {
    const date = keyOf(at);
    days.push({ date, counted: date <= today });
  }
  return { days, from, to, page: current, pageCount: pages.length };
}

/**
 * The range as [first, last] date-key pairs: a page ends on a Saturday, on the
 * last day of a month, or on the range's last day, whichever comes first.
 */
export function monthWeekPages(from: string, to: string): [string, string][] {
  const pages: [string, string][] = [];
  const stop = anchorOf(to);
  let at = anchorOf(from);
  while (at <= stop) {
    const d = new Date(at);
    const saturday = at + (WEEK_DAYS - 1 - d.getUTCDay()) * DAY_MS;
    const monthEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0);
    const pageEnd = Math.min(saturday, monthEnd, stop);
    pages.push([keyOf(at), keyOf(pageEnd)]);
    at = pageEnd + DAY_MS;
  }
  return pages;
}

/** Distinct tickets moved per person per counted day. */
export function buildCheckInRows(
  days: CheckInDay[],
  moves: AttributedMove[],
): CheckInRow[] {
  const dayIndex = new Map(
    days.flatMap((d, i) => (d.counted ? [[d.date, i] as const] : [])),
  );
  const people = new Map<
    string,
    { displayName: string; tickets: Map<string, CheckInTicket>[] }
  >();
  const inOrder = [...moves].sort(
    (a, b) => a.transitionedAt.getTime() - b.transitionedAt.getTime(),
  );
  for (const move of inOrder) {
    const idx = dayIndex.get(istDateKey(move.transitionedAt));
    if (idx === undefined) {
      continue;
    }
    let acc = people.get(move.person);
    if (!acc) {
      acc = {
        displayName: move.displayName,
        tickets: days.map(() => new Map<string, CheckInTicket>()),
      };
      people.set(move.person, acc);
    }
    let ticket = acc.tickets[idx].get(move.externalKey);
    if (!ticket) {
      ticket = { key: move.externalKey, title: move.title, changes: [] };
      acc.tickets[idx].set(move.externalKey, ticket);
    }
    ticket.changes.push({ from: move.fromStatus, to: move.toStatus });
  }

  return [...people.entries()]
    .map(([developer, acc]) => ({
      developer,
      displayName: acc.displayName,
      counts: days.map((d, i) => (d.counted ? acc.tickets[i].size : null)),
      tickets: days.map((d, i) =>
        d.counted ? [...acc.tickets[i].values()] : null,
      ),
      total: acc.tickets.reduce((sum, t) => sum + t.size, 0),
    }))
    .sort(
      (a, b) => b.total - a.total || a.displayName.localeCompare(b.displayName),
    );
}

/** UTC-midnight anchor of a date key — for day arithmetic only. */
function anchorOf(key: string): number {
  return Date.parse(`${key}T00:00:00.000Z`);
}

function keyOf(anchor: number): string {
  return new Date(anchor).toISOString().slice(0, 10);
}
