import { CalendarDays, ExternalLink } from 'lucide-react';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Spinner, TableBodyRow, TableHeadRow } from '../../../components/ui';
import { cn } from '../../../lib/utils';
import { rangeParams } from '../activity-range';
import {
  useSprintCommitDetail,
  useSprintCommits,
  type CommitGridRow,
  type SprintCommitDetail,
  type TicketLinkSource,
} from '../useInsights';
import { ErrorCard, LoadingCard } from '../widgets';
import { ListPager, ListSearch, usePagedList } from './ListPager';
import { checkInPages } from './pager';
import { DevName, Panel, SectionTitle } from './parts';
import {
  checkInBucket,
  formatDateRange,
  messageSegments,
  MOCKUP_HEAD,
  type CheckInBucket,
} from './presentation';

/** "2026-08-14" -> "Thu 14" — same header as the check-ins grid. */
function formatDayHeader(dateKey: string): string {
  const d = new Date(`${dateKey}T00:00:00.000Z`);
  const weekday = d.toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' });
  return `${weekday} ${d.getUTCDate()}`;
}

/** Cell weight against the busiest cell in the week — a scanning aid only. */
const BUCKET_CLASS: Record<CheckInBucket, string> = {
  zero: 'text-fg-faint',
  low: 'bg-muted text-fg-muted',
  mid: 'bg-chart-3/15 text-chart-3',
  high: 'bg-success-bg font-bold text-success-fg',
};

const LINK_LABEL: Record<TicketLinkSource, string> = {
  message: 'message',
  branch: 'branch',
};

/** Commits shown in an opened cell before "Show N more". */
const DETAIL_PREVIEW = 8;

/** Which figure is opened: one developer over one day, or over the week shown. */
interface Pick {
  developer: string;
  from: string;
  to: string;
}

const samePick = (a: Pick | null, b: Pick) =>
  a !== null && a.developer === b.developer && a.from === b.from && a.to === b.to;

/**
 * The Engineering Activity Developer page for one person over the week shown
 * — absolute, since this board lives outside that section (see
 * `developer-activity/developer-href.ts` for why the range must travel).
 */
function developerPageHref(developer: string, from: string, to: string): string {
  const params = rangeParams({ kind: 'custom', from, to });
  params.set('developer', developer);
  return `/engineering-activity/developer?${params.toString()}`;
}

/**
 * Sprint Health §Daily commits — the daily check-in: each of the sprint's
 * developers' own commits per IST day, counted exactly as Engineering
 * Activity counts them (`sprint-health-detail.service.ts#commitGrid`). The
 * sprint picks who is shown — its assignees and anyone whose commits name
 * its tickets — never which commits count. Paged seven days at a time inside
 * the sprint's elapsed window, exactly as the check-ins grid it replaced
 * (`CheckInGrid`, kept for when ticket movement returns): the grid fetches
 * once with no range, learns `sprintFrom`/`sprintTo` from the response, and
 * builds its pages from those.
 *
 * Any non-zero count opens, inline under its row, the commits behind it —
 * message, repository, time, and the sprint tickets each names, if any — so
 * a reader can see how much of the day was sprint work. Fetched only on
 * open, one figure at a time.
 */
export function DailyCommitsGrid({
  sprint,
  projects,
}: {
  sprint: string;
  /** Projects selected on the board. */
  projects: string[];
}) {
  const [page, setPage] = useState<number | null>(null);
  const [bounds, setBounds] = useState<{ from: string; to: string } | null>(null);
  const [open, setOpen] = useState<Pick | null>(null);

  // Reset during render, not in an effect — see CheckInGrid.
  const scopeKey = `${sprint}|${projects.join(',')}`;
  const [trackedScope, setTrackedScope] = useState(scopeKey);
  if (scopeKey !== trackedScope) {
    setTrackedScope(scopeKey);
    setPage(null);
    setBounds(null);
    setOpen(null);
  }

  const pages = useMemo(
    () => (bounds ? checkInPages(bounds.from, bounds.to) : []),
    [bounds],
  );
  const current = page === null ? undefined : pages[page];

  const query = useSprintCommits(sprint, projects, current?.from ?? null, current?.to ?? null);
  const d = query.data;

  useEffect(() => {
    if (d?.sprintFrom && d?.sprintTo) {
      const sprintFrom = d.sprintFrom;
      const sprintTo = d.sprintTo;
      setBounds((prev) =>
        prev && prev.from === sprintFrom && prev.to === sprintTo
          ? prev
          : { from: sprintFrom, to: sprintTo },
      );
    }
  }, [d?.sprintFrom, d?.sprintTo]);

  // Esc closes the opened figure.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  const goToPage = (next: number) => {
    setPage(next);
    setOpen(null);
  };
  const toggle = (pick: Pick) => setOpen((prev) => (samePick(prev, pick) ? null : pick));

  const activePage = page ?? 0;
  const active = current ?? pages[0];
  const weekFrom = d?.days[0];
  const weekTo = d?.days[d.days.length - 1];
  const shownRange = weekFrom && weekTo ? formatDateRange(weekFrom, weekTo) : null;
  const quiet = d ? Math.max(0, d.sprintDevelopers - d.rows.length) : 0;

  return (
    <section>
      <SectionTitle
        title="Daily commits"
        echo="Each of this sprint's developers' own commits per day, as Engineering Activity counts them"
      />

      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <span className="mb-1 block text-xs font-medium text-fg-subtle">Date range</span>
          <div className="flex min-w-[13rem] items-center justify-between gap-2.5 rounded-md border border-border-strong bg-surface px-3.5 py-2 text-sm tabular-nums text-fg">
            {shownRange ?? '—'}
            <CalendarDays aria-hidden className="h-3.5 w-3.5 text-fg-faint" />
          </div>
        </div>
        {active && (
          <div className="flex items-center gap-3">
            <Button
              variant="secondary"
              size="sm"
              aria-label="Previous week"
              disabled={activePage <= 0}
              onClick={() => goToPage(Math.max(0, activePage - 1))}
            >
              ‹ Prev
            </Button>
            <span className="whitespace-nowrap text-sm text-fg-subtle">
              {active.label}
              <span className="text-xs text-fg-faint">
                {' '}
                · sprint days {active.firstDay}–{active.lastDay}
              </span>
            </span>
            <Button
              variant="secondary"
              size="sm"
              aria-label="Next week"
              disabled={activePage >= pages.length - 1}
              onClick={() => goToPage(Math.min(pages.length - 1, activePage + 1))}
            >
              Next ›
            </Button>
          </div>
        )}
      </div>

      {query.isLoading && <LoadingCard />}
      {query.isError && <ErrorCard error={query.error} />}

      {d && (
        <Panel>
          {d.rows.length === 0 ? (
            <p className="py-4 text-center text-sm text-fg-faint">
              {d.sprintDevelopers === 0
                ? "No developers resolved for this sprint's items yet."
                : "None of this sprint's developers committed in this range."}
            </p>
          ) : (
            <CommitRows
              sprint={sprint}
              projects={projects}
              days={d.days}
              rows={d.rows}
              resetKey={scopeKey}
              open={open}
              onToggle={toggle}
            />
          )}

          {(quiet > 0 || d.unresolvedAssignees > 0) && (
            <p className="mt-3 text-xs text-fg-subtle">
              {quiet > 0 &&
                `${quiet} of this sprint's ${d.sprintDevelopers} developers made no commit in this range — counted, not named.`}
              {quiet > 0 && d.unresolvedAssignees > 0 && ' '}
              {d.unresolvedAssignees > 0 &&
                `${d.unresolvedAssignees} assignee${d.unresolvedAssignees === 1 ? ' has' : 's have'} no linked GitHub identity, so their commits can't be shown.`}
            </p>
          )}

          <p className="mt-3 text-xs text-fg-faint">
            Every commit a developer authored that day, in any repository — the same count as their
            Engineering Activity page; a commit held by several repositories counts once, merge
            commits not at all
            {d.mergeCommitsExcluded > 0 ? ` (${d.mergeCommitsExcluded} in this range)` : ''}. The
            sprint decides who is listed — its assignees, and anyone whose commits name its tickets
            {d.trackedOnly ? ', limited to tracked developers' : ''}; bots and withheld accounts are
            never listed. "Sprint" is how many of the total name one of this sprint's tickets in
            their message or first branch. Open any count to see its commits. Listed A–Z — a
            check-in, not a ranking.
            {bounds &&
              ` Range limited to this sprint's active days (${formatDateRange(bounds.from, bounds.to)}).`}
            {d.truncated && ' The commit read hit its row limit, so these counts are a floor.'}
          </p>
        </Panel>
      )}
    </section>
  );
}

/** Ten developers at a time, searchable by name — as the check-ins grid. */
function CommitRows({
  sprint,
  projects,
  days,
  rows,
  resetKey,
  open,
  onToggle,
}: {
  sprint: string;
  projects: string[];
  days: string[];
  rows: CommitGridRow[];
  resetKey: string;
  open: Pick | null;
  onToggle: (pick: Pick) => void;
}) {
  const paged = usePagedList(rows, resetKey, (r) => r.displayName);
  const max = Math.max(0, ...rows.flatMap((r) => r.counts));
  const columns = days.length + 3;
  const weekFrom = days[0];
  const weekTo = days[days.length - 1];

  return (
    <>
      <ListSearch paged={paged} noun="developers" className="mb-3 sm:ml-auto" />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead>
            <TableHeadRow className={MOCKUP_HEAD}>
              <th className="py-2 pr-4">Developer</th>
              {days.map((day) => (
                <th key={day} className="px-1 py-2 text-center">
                  {formatDayHeader(day)}
                </th>
              ))}
              <th className="py-2 pl-2 text-center">Total</th>
              <th
                className="py-2 pl-2 text-center"
                title="Of the total, commits naming one of this sprint's tickets"
              >
                Sprint
              </th>
            </TableHeadRow>
          </thead>
          <tbody>
            {paged.items.map((row) => {
              const weekPick = { developer: row.developer, from: weekFrom, to: weekTo };
              const rowOpen = open !== null && open.developer === row.developer;
              const panelId = `commits-${row.developer}`;
              return (
                <Fragment key={row.developer}>
                  <TableBodyRow>
                    <td className="py-2 pr-4">
                      <Link
                        to={developerPageHref(row.developer, weekFrom, weekTo)}
                        title="Open this developer's Engineering Activity page for this week"
                        className="hover:underline"
                      >
                        <DevName name={row.displayName} />
                      </Link>
                    </td>
                    {row.counts.map((count, i) => {
                      const pick = { developer: row.developer, from: days[i], to: days[i] };
                      return (
                        <td key={days[i]} className="px-1 py-2 text-center">
                          <CountCell
                            count={count}
                            bucket={checkInBucket(count, max)}
                            expanded={samePick(open, pick)}
                            controls={panelId}
                            label={`${count} commits by ${row.displayName} on ${formatDayHeader(days[i])}`}
                            onClick={() => onToggle(pick)}
                          />
                        </td>
                      );
                    })}
                    <td className="py-2 pl-2 text-center">
                      <CountCell
                        count={row.total}
                        bold
                        expanded={samePick(open, weekPick)}
                        controls={panelId}
                        label={`${row.total} commits by ${row.displayName} this week`}
                        onClick={() => onToggle(weekPick)}
                      />
                    </td>
                    <td
                      className="py-2 pl-2 text-center tabular-nums text-fg-subtle"
                      aria-label={`${row.linked} of ${row.total} on this sprint's tickets`}
                    >
                      {row.linked}
                    </td>
                  </TableBodyRow>
                  {rowOpen && open && (
                    <tr id={panelId} className="border-b border-border-subtle bg-subtle">
                      <td colSpan={columns} className="px-3 pb-3 pt-2">
                        <CommitDetailPanel
                          key={`${open.from}|${open.to}`}
                          sprint={sprint}
                          projects={projects}
                          pick={open}
                          heading={`${row.displayName} · ${
                            open.from === open.to
                              ? formatDayHeader(open.from)
                              : formatDateRange(open.from, open.to)
                          }`}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <ListPager paged={paged} noun="developers" />
    </>
  );
}

/** A count; a button that opens its commits when there are any. */
function CountCell({
  count,
  bucket,
  bold,
  expanded,
  controls,
  label,
  onClick,
}: {
  count: number;
  bucket?: CheckInBucket;
  bold?: boolean;
  expanded: boolean;
  controls: string;
  label: string;
  onClick: () => void;
}) {
  const shape = cn(
    'inline-block min-w-[1.75rem] rounded px-1 py-0.5 tabular-nums',
    bucket ? BUCKET_CLASS[bucket] : 'text-fg',
    bold && 'font-bold',
  );
  if (count <= 0) {
    return <span className={shape}>{count}</span>;
  }
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={controls}
      aria-label={label}
      title="Show these commits"
      onClick={onClick}
      className={cn(
        shape,
        'cursor-pointer underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
        expanded && 'ring-2 ring-brand/50',
      )}
    >
      {count}
    </button>
  );
}

/** The commits behind one opened figure, fetched on open. */
function CommitDetailPanel({
  sprint,
  projects,
  pick,
  heading,
}: {
  sprint: string;
  projects: string[];
  pick: Pick;
  heading?: string;
}) {
  const query = useSprintCommitDetail(sprint, projects, pick);
  const [showAll, setShowAll] = useState(false);
  const commits = query.data?.commits ?? [];
  const shown = showAll ? commits : commits.slice(0, DETAIL_PREVIEW);

  return (
    <div className="space-y-1.5">
      {heading && <div className="text-xs font-medium text-fg-muted">{heading}</div>}
      {query.isLoading && (
        <div className="flex items-center gap-2 py-2 text-xs text-fg-faint">
          <Spinner /> Loading commits…
        </div>
      )}
      {query.isError && <ErrorCard error={query.error} />}
      {query.data && commits.length === 0 && (
        <p className="py-1 text-xs text-fg-faint">No commits to list.</p>
      )}
      {commits.length > 0 && (
        <ul className="max-h-80 divide-y divide-border-subtle overflow-y-auto">
          {shown.map((c) => (
            <CommitLine key={`${c.repo}@${c.sha}`} commit={c} />
          ))}
        </ul>
      )}
      {commits.length > DETAIL_PREVIEW && (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          className="text-xs text-fg-subtle underline decoration-dotted underline-offset-2 hover:text-fg"
        >
          {showAll ? 'Show fewer' : `Show ${commits.length - DETAIL_PREVIEW} more`}
        </button>
      )}
    </div>
  );
}

const istTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Kolkata',
  });

/**
 * One commit: SHA (links to GitHub), repo, IST time, the message's first line
 * with the sprint ticket keys marked, and where each key was found. The
 * message is untrusted repository text — rendered as text nodes, never HTML.
 */
function CommitLine({ commit: c }: { commit: SprintCommitDetail }) {
  const segments = messageSegments(
    c.message,
    c.tickets.map((t) => t.key),
  );
  return (
    <li className="flex flex-col gap-1 py-2 text-sm sm:flex-row sm:items-start sm:gap-3">
      <div className="flex shrink-0 items-center gap-2">
        <a
          href={`https://github.com/${c.repo}/commit/${c.sha}`}
          target="_blank"
          rel="noopener noreferrer"
          title="Open this commit on GitHub"
          className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-fg-subtle hover:text-fg"
        >
          {c.sha.slice(0, 7)}
          <ExternalLink aria-hidden className="h-3 w-3" />
        </a>
        <span className="w-32 truncate text-xs text-fg-subtle" title={c.repo}>
          {c.repo.replace(/^[^/]+\//, '')}
        </span>
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-fg-secondary" title={c.message}>
          {segments.map((s, i) =>
            s.ticket ? (
              <mark key={i} className="rounded bg-chart-3/15 px-0.5 font-medium text-chart-3">
                {s.text}
              </mark>
            ) : (
              <Fragment key={i}>{s.text}</Fragment>
            ),
          )}
        </div>
        <div className="mt-0.5 text-xs text-fg-faint">
          {c.tickets.length > 0
            ? c.tickets
                .map((t) => `${t.key} via ${t.via.map((v) => LINK_LABEL[v]).join(' + ')}`)
                .join(' · ')
            : "Names none of this sprint's tickets"}
        </div>
      </div>
      <span className="shrink-0 text-xs tabular-nums text-fg-faint">{istTime(c.committedAt)} IST</span>
    </li>
  );
}
