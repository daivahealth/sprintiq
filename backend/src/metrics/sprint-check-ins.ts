import { istDateKey } from '../common/time';
import { jiraSourceKeyOf } from '../correlation/developer-identity.util';
import { PersonMatchStatus, ResolvedPerson } from './sprint-health-people';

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
   * On the people list (`population: 'people_list'`): the entry's developer
   * when settled, else `person:<entry id>`.
   */
  developer: string;
  /** On the people list, the name as it stands on the list. */
  displayName: string;
  /**
   * Only with `population: 'people_list'`: how the entry matched Jira. Only
   * `matched`/`pinned` carry counts; any other status is a gap row.
   */
  status?: PersonMatchStatus;
  /** Distinct sub-tasks moved, one entry per `days`; null where not counted. */
  counts: (number | null)[];
  /** The sub-tasks each count is made of, in the order first moved. */
  tickets: (CheckInTicket[] | null)[];
  /**
   * Sum of the visible days — a sub-task moved on two days counts twice.
   * `null` for a people-list gap row, whose `counts` are all null.
   */
  total: number | null;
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
  /**
   * Who the rows are (2026-12-17). `people_list`: the people on Sprint Health →
   * People, matched to Jira as the Efforts page matches them, who were
   * involved in at least one of the selected projects' sprint tickets in the
   * sprint window (2026-12-21). `everyone`: everyone who moved a sub-task —
   * only while that list is empty.
   */
  population: 'people_list' | 'everyone';
  /** Present for `people_list`, `null` for `everyone`. */
  roster: PeopleRoster | null;
  /**
   * Status changes on the page's days by people not shown: not on the list,
   * suppressed, or a listed name with no settled Jira account. Always 0 for
   * `everyone`.
   */
  transitionsUncounted: number;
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

export interface PeopleRoster {
  /** Active entries on Sprint Health's people list. */
  listed: number;
  /** Rows shown. */
  shown: number;
  /**
   * Entries with no settled Jira account. Not shown (2026-12-21): with no
   * account they cannot be tied to any ticket of the selected projects.
   */
  gaps: number;
  /**
   * Settled entries not involved in any of the selected projects' sprint
   * tickets in the sprint window — neither assignee nor status changer.
   */
  notInvolved: number;
  /** Bots, admin exclusions, live Watchlist exclusions. Counted, never named. */
  suppressed: number;
}

/** A move as `checkIns` attributed it, with the identities it was read from. */
export interface ListedMove extends AttributedMove {
  /** The Jira account id that made the change. */
  jiraLogin: string;
  /** The canonical developer it bridges to, if any. */
  developer?: string;
}

const SETTLED: ReadonlySet<PersonMatchStatus> = new Set(['matched', 'pinned']);

/**
 * Who on the list can own a Jira account or a developer: settled,
 * unsuppressed entries. Gaps and suppressed entries own nothing.
 */
function peopleMembership(people: ResolvedPerson[]): {
  byAccount: Map<string, ResolvedPerson>;
  byDeveloper: Map<string, ResolvedPerson>;
  settled: ResolvedPerson[];
  gaps: ResolvedPerson[];
  suppressed: number;
} {
  const byAccount = new Map<string, ResolvedPerson>();
  const byDeveloper = new Map<string, ResolvedPerson>();
  const settled: ResolvedPerson[] = [];
  const gaps: ResolvedPerson[] = [];
  let suppressed = 0;
  for (const person of people) {
    if (person.suppressed) {
      suppressed++;
      continue;
    }
    if (!SETTLED.has(person.status)) {
      gaps.push(person);
      continue;
    }
    settled.push(person);
    for (const key of person.accountKeys) {
      byAccount.set(key, person);
    }
    if (person.developer) {
      byDeveloper.set(person.developer, person);
    }
  }
  return { byAccount, byDeveloper, settled, gaps, suppressed };
}

/** A Jira account tied to a sprint ticket: its assignee or a status changer. */
export interface TicketInvolvement {
  login: string | null;
  name: string | null;
  /** The canonical developer the account bridges to, if any. */
  developer?: string;
}

/**
 * The people-list entries involved in at least one of the given tickets
 * (2026-12-21): the entry owning the account, else the entry whose developer
 * it bridges to — the same matching `scopeToPeopleList` credits moves by.
 * Only settled, unsuppressed entries can be involved. Returns entry ids.
 */
export function involvedEntryIds(
  people: ResolvedPerson[],
  involvement: TicketInvolvement[],
): Set<string> {
  const { byAccount, byDeveloper } = peopleMembership(people);
  const ids = new Set<string>();
  for (const account of involvement) {
    const key = jiraSourceKeyOf({
      login: account.login ?? undefined,
      name: account.name ?? undefined,
    });
    const owner =
      (key ? byAccount.get(key) : undefined) ??
      (account.developer ? byDeveloper.get(account.developer) : undefined);
    if (owner) {
      ids.add(owner.id);
    }
  }
  return ids;
}

/**
 * The grid scoped to Sprint Health's own people list (2026-12-17, ADR-0014
 * amendment): the list's entries, matched to Jira by
 * `resolveSprintHealthPeople` exactly as the Efforts page matches them.
 *
 *  - Suppressed entries (admin exclusions, bots, live Watchlist exclusions)
 *    are counted in `roster.suppressed`, never named.
 *  - Only entries in `involved` are rows (2026-12-21): those tied to at least
 *    one of the selected projects' sprint tickets in the sprint window
 *    (`involvedEntryIds`). Settled entries left out are counted in
 *    `roster.notInvolved`.
 *  - An entry no Jira account could be settled for cannot be tied to any
 *    ticket, so it is never a row; it is counted in `roster.gaps`.
 *  - A shown entry with no moves this week reads 0 on the days that happened.
 *  - A move counts for the entry owning its Jira account (`accountKeys`), or
 *    — when that account was never seen as an assignee or worklog author —
 *    the entry whose developer the move bridges to. Moves by anyone not shown
 *    are counted in `transitionsUncounted`, credited to no row.
 *  - Order is the grid's own: busiest first, then A–Z.
 */
export function scopeToPeopleList(input: {
  days: CheckInDay[];
  moves: ListedMove[];
  people: ResolvedPerson[];
  /** Entry ids from `involvedEntryIds`. */
  involved: ReadonlySet<string>;
}): { rows: CheckInRow[]; roster: PeopleRoster; transitionsUncounted: number } {
  const { byAccount, byDeveloper, settled, gaps, suppressed } =
    peopleMembership(input.people);
  const shown = settled.filter((person) => input.involved.has(person.id));

  const rowKey = (person: ResolvedPerson) =>
    person.developer ? person.developer : `person:${person.id}`;

  const countedDays = new Set(
    input.days.filter((d) => d.counted).map((d) => d.date),
  );
  let transitionsUncounted = 0;
  const credited: AttributedMove[] = [];
  for (const move of input.moves) {
    const key = jiraSourceKeyOf({ login: move.jiraLogin });
    const owner =
      (key ? byAccount.get(key) : undefined) ??
      (move.developer ? byDeveloper.get(move.developer) : undefined);
    // An owner who moved one of these tickets is involved by definition; the
    // check only keeps a row from appearing that the roster would not count.
    if (!owner || !input.involved.has(owner.id)) {
      if (countedDays.has(istDateKey(move.transitionedAt))) {
        transitionsUncounted++;
      }
      continue;
    }
    credited.push({ ...move, person: rowKey(owner), displayName: owner.name });
  }

  const status = new Map(shown.map((p) => [rowKey(p), p.status]));
  const moved = buildCheckInRows(input.days, credited).map((row) => ({
    ...row,
    status: status.get(row.developer),
  }));
  const present = new Set(moved.map((row) => row.developer));
  const quiet: CheckInRow[] = [];
  for (const person of shown) {
    const key = rowKey(person);
    if (present.has(key)) {
      continue;
    }
    quiet.push({
      developer: key,
      displayName: person.name,
      status: person.status,
      counts: input.days.map((d) => (d.counted ? 0 : null)),
      tickets: input.days.map((d) => (d.counted ? [] : null)),
      total: 0,
    });
  }
  const rows = [...moved, ...quiet].sort(
    (a, b) =>
      (b.total ?? 0) - (a.total ?? 0) ||
      a.displayName.localeCompare(b.displayName) ||
      a.developer.localeCompare(b.developer),
  );

  return {
    rows,
    roster: {
      listed: input.people.length,
      shown: rows.length,
      gaps: gaps.length,
      notInvolved: settled.length - shown.length,
      suppressed,
    },
    transitionsUncounted,
  };
}
