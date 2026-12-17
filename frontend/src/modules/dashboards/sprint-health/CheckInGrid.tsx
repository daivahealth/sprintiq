import { Fragment, useEffect, useState } from 'react';
import { Button, Field, Input, TableBodyRow, TableHeadRow } from '../../../components/ui';
import { cn } from '../../../lib/utils';
import {
  useSprintCheckIns,
  type CheckInDay,
  type CheckInRow,
  type CheckInTicket,
} from '../useInsights';
import { ErrorCard, LoadingCard } from '../widgets';
import { statusPaths } from './check-in-changes';
import { dayHeader, isWithinSprint, sprintDaySpan, type DateRange } from './check-in-range';
import { ListPager, ListSearch, usePagedList, type PagedList } from './ListPager';
import { DevName, SectionTitle, Panel } from './parts';
import { checkInBucket, formatDateRange, MOCKUP_HEAD, type CheckInBucket } from './presentation';

/**
 * Cell weight relative to the busiest cell in the current week (all
 * developers, not just the ten on screen). Zero gets no
 * fill — the count still renders, just recessive, so a quiet day reads as
 * quiet rather than missing.
 */
const BUCKET_CLASS: Record<CheckInBucket, string> = {
  zero: 'text-fg-faint',
  low: 'bg-muted text-fg-muted',
  mid: 'bg-chart-3/15 text-chart-3',
  high: 'bg-success-bg font-bold text-success-fg',
};

const RULE =
  'A sub-task counts once per developer per day, however many times its status changed that day. Days are IST. Credited to whoever changed the status, who is not always the assignee. Other item types are not counted.';

/** What the pager and picker need, kept while the next week loads. */
interface Frame {
  sprint: DateRange;
  pageCount: number;
}

/**
 * Sprint Health §Daily check-ins — sub-tasks moved per developer per IST day,
 * one Sunday-to-Saturday week per page.
 *
 * The server owns the calendar: this sends a page number and, when the reader
 * narrows it, a date range, and draws the seven days that come back. It does
 * no time zone or week arithmetic of its own.
 */
export function CheckInGrid({
  sprint,
  projects,
}: {
  sprint: string;
  /** Projects selected on the board — this sprint can span 25 of them. */
  projects: string[];
}) {
  const [page, setPage] = useState(1);
  /** Null means the whole sprint. */
  const [range, setRange] = useState<DateRange | null>(null);
  const [frame, setFrame] = useState<Frame | null>(null);

  // Reset during render, not in an effect: an effect would let the hook below
  // fetch the old page against the new sprint first.
  // (https://react.dev/learn/you-might-not-need-an-effect)
  const [trackedSprint, setTrackedSprint] = useState(sprint);
  if (sprint !== trackedSprint) {
    setTrackedSprint(sprint);
    setPage(1);
    setRange(null);
    setFrame(null);
  }

  const query = useSprintCheckIns(sprint, projects, range, page);
  const d = query.data;
  // Held here, not in CheckInRows, which unmounts while a week loads: the
  // search and developer page must survive Prev/Next.
  const paged = usePagedList(
    d?.rows ?? [],
    `${sprint}|${projects.join(',')}`,
    (r) => r.displayName,
  );

  useEffect(() => {
    if (!d) return;
    setFrame({
      sprint: { from: d.sprintFrom, to: d.sprintTo },
      pageCount: d.pageCount,
    });
    // The server clamps a page past the end (the sprint was shortened).
    setPage(d.page);
  }, [d]);

  const selectRange = (next: DateRange | null) => {
    setRange(next);
    setPage(1);
  };

  const daySpan = d
    ? sprintDaySpan(d.days.map((day) => day.date), { from: d.from, to: d.to }, d.sprintFrom)
    : '';

  return (
    <section>
      <SectionTitle
        title="Daily check-ins"
        echo="Jira sub-tasks worked per developer, per day"
      />

      {frame && (
        <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
          <RangePicker
            key={`${sprint}|${frame.sprint.from}|${frame.sprint.to}`}
            sprint={frame.sprint}
            range={range}
            onChange={selectRange}
          />
          {/* Always shown — a one-week range reads "Week 1 of 1" with both
              buttons disabled. */}
          <div className="flex items-center gap-3">
            <Button
              variant="secondary"
              size="sm"
              aria-label="Previous week"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              ‹ Prev
            </Button>
            <span className="whitespace-nowrap text-sm text-fg-subtle">
              Week {page} of {frame.pageCount}
              {daySpan && (
                <span className="text-xs text-fg-faint"> · sprint days {daySpan}</span>
              )}
            </span>
            <Button
              variant="secondary"
              size="sm"
              aria-label="Next week"
              disabled={page >= frame.pageCount}
              onClick={() => setPage(page + 1)}
            >
              Next ›
            </Button>
          </div>
        </div>
      )}

      {query.isLoading && <LoadingCard />}
      {query.isError && <ErrorCard error={query.error} />}

      {d && (
        <Panel>
          {d.rows.length === 0 ? (
            <p className="py-4 text-center text-sm text-fg-faint">
              {d.days.some((day) => day.counted)
                ? 'No sub-task status changes recorded this week.'
                : 'These days have not happened yet.'}
            </p>
          ) : (
            <CheckInRows days={d.days} rows={d.rows} paged={paged} />
          )}

          <p className="mt-3 text-xs text-fg-faint" title={RULE}>
            Sub-tasks only, each counted once per developer per day. Range limited to the sprint (
            {formatDateRange(d.sprintFrom, d.sprintTo)}). Totals cover only the days shown. Select a number to see its
            sub-tasks and status changes.
          </p>
        </Panel>
      )}
    </section>
  );
}

/**
 * From/To, limited to the sprint's dates. Only a valid pair is applied: while
 * one end is half-typed the grid keeps the last range it fetched.
 */
function RangePicker({
  sprint,
  range,
  onChange,
}: {
  sprint: DateRange;
  range: DateRange | null;
  onChange: (range: DateRange | null) => void;
}) {
  const [draft, setDraft] = useState<DateRange>(range ?? sprint);

  const edit = (patch: Partial<DateRange>) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    if (isWithinSprint(next, sprint)) {
      const whole = next.from === sprint.from && next.to === sprint.to;
      onChange(whole ? null : next);
    }
  };

  return (
    <div className="flex flex-wrap items-end gap-3">
      <Field label="From (IST)">
        <Input
          type="date"
          className="w-40"
          value={draft.from}
          min={sprint.from}
          max={sprint.to}
          onChange={(e) => edit({ from: e.target.value })}
        />
      </Field>
      <Field label="To (IST)">
        <Input
          type="date"
          className="w-40"
          value={draft.to}
          min={sprint.from}
          max={sprint.to}
          onChange={(e) => edit({ to: e.target.value })}
        />
      </Field>
      {(range || !isWithinSprint(draft, sprint)) && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            setDraft(sprint);
            onChange(null);
          }}
        >
          Whole sprint
        </Button>
      )}
      {!isWithinSprint(draft, sprint) && (
        <p role="alert" className="pb-2 text-xs text-warning-fg">
          Pick a start on or before the end, both within{' '}
          {formatDateRange(sprint.from, sprint.to)}. Still showing the last valid range.
        </p>
      )}
    </div>
  );
}

/**
 * Ten developers at a time, searchable by name. The page and the search are
 * kept across Prev/Next weeks (same people, another week) and reset only when
 * the sprint or projects change.
 */
function CheckInRows({
  days,
  rows,
  paged,
}: {
  days: CheckInDay[];
  rows: CheckInRow[];
  paged: PagedList<CheckInRow>;
}) {
  return (
    <>
      <ListSearch paged={paged} noun="developers" className="mb-3 sm:ml-auto" />
      {/* Wide content scrolls inside its own container — the page body
          never scrolls sideways for it. `relative` keeps the cells'
          screen-reader text inside it too. */}
      <div className="relative overflow-x-auto">
        <CheckInTable days={days} rows={paged.items} allRows={rows} />
      </div>
      <ListPager paged={paged} noun="developers" />
    </>
  );
}

function CheckInTable({
  days,
  rows,
  allRows,
}: {
  days: CheckInDay[];
  rows: CheckInRow[];
  /** Every row in the week, so cell weight doesn't shift between pages. */
  allRows: CheckInRow[];
}) {
  /** The one number whose list is open: `developer|date`. */
  const [open, setOpen] = useState<string | null>(null);
  const max = Math.max(0, ...allRows.flatMap((r) => r.counts.map((c) => c ?? 0)));
  return (
    <table className="w-full min-w-[720px] text-sm">
      <thead>
        <TableHeadRow className={MOCKUP_HEAD}>
          <th className="py-2 pr-4">Developer</th>
          {days.map((day) => {
            const { weekday, date } = dayHeader(day.date);
            return (
              <th
                key={day.date}
                className={cn(
                  'whitespace-nowrap px-1 py-2 text-center',
                  !day.counted && 'text-fg-faint',
                )}
              >
                {weekday} <span className="block text-xs font-normal">{date}</span>
              </th>
            );
          })}
          <th className="py-2 pl-2 text-center">Total</th>
        </TableHeadRow>
      </thead>
      <tbody>
        {rows.map((row) => {
          const openDay = days.findIndex((day) => open === `${row.developer}|${day.date}`);
          const listId = `check-ins-${row.developer}`;
          return (
            <Fragment key={row.developer}>
              <TableBodyRow>
                <td className="py-2 pr-4">
                  <DevName name={row.displayName} />
                </td>
                {row.counts.map((count, i) => {
                  const box = cn(
                    'inline-block min-w-[1.75rem] rounded px-1 py-0.5 tabular-nums',
                    BUCKET_CLASS[checkInBucket(count ?? 0, max)],
                  );
                  const { weekday, date } = dayHeader(days[i].date);
                  return (
                    <td key={days[i].date} className="px-1 py-2 text-center">
                      {/* Blank, not 0: the day is outside the range or still to come. */}
                      {count === null ? (
                        <span className="sr-only">Not counted</span>
                      ) : count === 0 ? (
                        <span className={box}>{count}</span>
                      ) : (
                        <button
                          type="button"
                          aria-expanded={openDay === i}
                          aria-controls={openDay === i ? listId : undefined}
                          aria-label={`${count} sub-task${count === 1 ? '' : 's'}, ${row.displayName}, ${weekday} ${date}`}
                          onClick={() =>
                            setOpen(openDay === i ? null : `${row.developer}|${days[i].date}`)
                          }
                          className={cn(
                            box,
                            'cursor-pointer outline-none hover:ring-2 hover:ring-brand/30 focus-visible:ring-2 focus-visible:ring-brand',
                            openDay === i && 'ring-2 ring-brand',
                          )}
                        >
                          {count}
                        </button>
                      )}
                    </td>
                  );
                })}
                <td className="py-2 pl-2 text-center font-bold tabular-nums text-fg">
                  {row.total}
                </td>
              </TableBodyRow>
              {openDay >= 0 && (
                <tr id={listId}>
                  <td colSpan={days.length + 2} className="pb-3">
                    <TicketChanges
                      name={row.displayName}
                      day={days[openDay].date}
                      tickets={row.tickets[openDay] ?? []}
                    />
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * The sub-tasks behind one number and how their status moved. Scrolls past
 * about ten: a bulk update can put well over a hundred on one day.
 */
function TicketChanges({
  name,
  day,
  tickets,
}: {
  name: string;
  day: string;
  tickets: CheckInTicket[];
}) {
  const { weekday, date } = dayHeader(day);
  return (
    <div className="rounded-md border border-border bg-subtle px-3 py-2">
      <p className="mb-1 text-xs font-medium text-fg-muted">
        {name} · {weekday} {date}
      </p>
      <ul className="max-h-72 divide-y divide-border-subtle overflow-y-auto text-[13px]">
        {tickets.map((ticket) => (
          <li key={ticket.key} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5">
            <span className="whitespace-nowrap font-semibold text-chart-3">{ticket.key}</span>
            <span className="min-w-0 flex-1 text-fg-subtle">{ticket.title}</span>
            <span className="text-right font-medium text-fg-secondary">
              {statusPaths(ticket.changes).map((path, i) => (
                <span key={i} className="block">
                  {path.join(' → ')}
                </span>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
