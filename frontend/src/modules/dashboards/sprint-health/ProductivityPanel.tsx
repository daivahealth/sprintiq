import { Badge, TableBodyRow, TableHeadRow } from '../../../components/ui';
import { cn } from '../../../lib/utils';
import {
  useSprintProductivity,
  type ProductivityGrade,
  type ProductivityRow,
} from '../useInsights';
import { ErrorCard, LoadingCard } from '../widgets';
import { ListPager, ListSearch, usePagedList } from './ListPager';
import { DevName, SectionTitle, Panel } from './parts';
import { MOCKUP_HEAD, MOCKUP_PILL_PLAIN } from './presentation';
import { productivityNotes } from './productivity-format';

const GRADE_TONE: Record<ProductivityGrade, 'good' | 'warn' | 'bad'> = {
  high: 'good',
  medium: 'warn',
  low: 'bad',
};

/**
 * Sprint Health §Team & individual productivity — two name-withheld LOC cards
 * for everyone, and for admins a per-developer table rated by lines added
 * against the team median (`team-activity/productivity`, ADR-0018).
 *
 * The server withholds the rows (`rows: null`) from everyone but admins; this
 * only draws what arrives. `gradeRule` is printed verbatim under the table: a
 * rated person is entitled to check the rule rather than trust the pill.
 */
export function ProductivityPanel({
  sprint,
  projects,
}: {
  sprint: string;
  /** Projects selected on the board. */
  projects: string[];
}) {
  const query = useSprintProductivity(sprint, projects);
  const d = query.data;
  return (
    <section>
      <SectionTitle
        title="Team & individual productivity"
        echo="lines added, tickets worked, commits, PR activity — this sprint"
      />
      {query.isLoading && <LoadingCard />}
      {query.isError && <ErrorCard error={query.error} />}
      {d && (
        <>
          {d.highest !== null && d.lowest !== null && (
            <div className="mb-2.5 grid gap-3.5 sm:grid-cols-2">
              <LocCard tone="high" additions={d.highest.additions} />
              <LocCard tone="low" additions={d.lowest.additions} />
            </div>
          )}
          <p className="mb-3.5 text-xs text-fg-faint">
            {d.rows
              ? 'Names withheld on the cards. The table below is visible to admins only, and each view is logged.'
              : 'Names withheld. The per-developer table is visible to admins only.'}
          </p>
          {d.rows && (
            <DeveloperTable
              rows={d.rows}
              resetKey={`${sprint}|${projects.join(',')}`}
            />
          )}
          <div className="mt-3 space-y-1 text-xs text-fg-faint">
            {productivityNotes(d).map((note) => (
              <p key={note}>{note}</p>
            ))}
            {/* Not optional: the decision that allows a rated table requires
                the rule to be displayed with it (ADR-0018). */}
            <p>{d.gradeRule}</p>
          </div>
        </>
      )}
    </section>
  );
}

function DeveloperTable({
  rows,
  resetKey,
}: {
  rows: ProductivityRow[];
  /** Returns the table to page one when the sprint/projects change. */
  resetKey: string;
}) {
  // Paged and searched, never re-sorted: A–Z, as the server sends it.
  const paged = usePagedList(rows, resetKey, (r) => r.displayName);
  return (
    <Panel>
      <ListSearch paged={paged} noun="developers" className="mb-3 sm:ml-auto" />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead>
            <TableHeadRow className={MOCKUP_HEAD}>
              <th className="py-2 pr-4">Developer</th>
              <th className="py-2 pr-4 text-right">Lines of code</th>
              <th className="py-2 pr-4 text-right">Tickets worked</th>
              <th className="py-2 pr-4 text-right">Commits</th>
              <th className="py-2 pr-4 text-right">PRs raised</th>
              <th className="py-2 pr-4 text-right">PRs reviewed</th>
              <th className="py-2">Productivity</th>
            </TableHeadRow>
          </thead>
          <tbody>
            {paged.items.map((row) => (
              <TableBodyRow key={row.developer}>
                <td className="py-2.5 pr-4">
                  <DevName name={row.displayName} />
                </td>
                <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums">
                  <span className="font-semibold text-success-fg">
                    +{row.additions.toLocaleString()}
                  </span>{' '}
                  <span className="text-xs font-semibold text-danger-fg">
                    −{row.deletions.toLocaleString()}
                  </span>
                </td>
                <Num>{row.ticketsWorked}</Num>
                <Num>{row.commits}</Num>
                <Num>{row.prsRaised}</Num>
                <Num>{row.prsReviewed}</Num>
                <td className="py-2.5">
                  {row.grade ? (
                    <Badge tone={GRADE_TONE[row.grade]} className={MOCKUP_PILL_PLAIN}>
                      {row.grade}
                    </Badge>
                  ) : (
                    <span className="text-fg-faint" title="Not rated">
                      —
                    </span>
                  )}
                </td>
              </TableBodyRow>
            ))}
            {rows.length === 0 && (
              <TableBodyRow>
                <td colSpan={7} className="py-4 text-center text-sm text-fg-faint">
                  No attributed activity in this sprint.
                </td>
              </TableBodyRow>
            )}
          </tbody>
        </table>
      </div>
      <ListPager paged={paged} noun="developers" />
    </Panel>
  );
}

function Num({ children }: { children: number }) {
  return (
    <td className="py-2.5 pr-4 text-right tabular-nums text-fg-muted">{children}</td>
  );
}

/** One of the two name-withheld LOC cards. */
function LocCard({ tone, additions }: { tone: 'high' | 'low'; additions: number }) {
  const high = tone === 'high';
  return (
    <div
      className={cn(
        'flex items-center gap-3 rounded-xl border px-4 py-3.5',
        high ? 'border-success-border bg-success-bg' : 'border-danger-border bg-danger-bg',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'flex h-9 w-9 flex-none items-center justify-center rounded-full border border-border-subtle bg-surface text-sm',
          high ? 'text-success-fg' : 'text-danger-fg',
        )}
      >
        {high ? '▲' : '▼'}
      </span>
      <div>
        <div
          className={cn(
            'text-[11px] font-bold uppercase tracking-[0.04em]',
            high ? 'text-success-fg' : 'text-danger-fg',
          )}
        >
          {high ? 'Highest' : 'Lowest'} contributor
        </div>
        <div className="mt-0.5 text-[17px] font-bold tabular-nums text-fg">
          {additions.toLocaleString()} LOC added
        </div>
        <div className="mt-0.5 text-[12.5px] text-fg-subtle">
          by lines of code contributed this sprint
        </div>
      </div>
    </div>
  );
}
