import { cn } from '../../../lib/utils';
import { useSprintQuality, type QualitySummaryView } from '../useInsights';
import { ErrorCard, LoadingCard } from '../widgets';
import { SectionTitle, Panel } from './parts';
import { PRIORITY_FILL, PRIORITY_TEXT, priorityBand } from './presentation';

/** Always drawn, so the axis does not change shape between sprints. */
const FIXED_PRIORITIES = ['Highest', 'High', 'Medium', 'Low'];

/**
 * Sprint Health §Quality check — releases, rollbacks and bugs logged
 * (`quality/summary`, METRICS.md `sprint_quality_check`). The server's
 * `rule` is printed with the figures.
 */
export function QualityCheckPanel({
  sprint,
  projects,
}: {
  sprint: string;
  /** Projects selected on the board. */
  projects: string[];
}) {
  const query = useSprintQuality(sprint, projects);
  return (
    <section>
      <SectionTitle
        title="Quality check"
        echo="stories released vs. bugs logged this sprint"
      />
      {query.isLoading && <LoadingCard />}
      {query.isError && <ErrorCard error={query.error} />}
      {query.data && <QualityFigures data={query.data} />}
    </section>
  );
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function QualityFigures({ data }: { data: QualitySummaryView }) {
  // Lowest, Unprioritised and unknown names appear only when they hold bugs,
  // so the bars always add up to the total.
  const bars = data.bugsByPriority.filter(
    (b) => b.count > 0 || FIXED_PRIORITIES.includes(b.priority),
  );
  const maxBugs = Math.max(1, ...bars.map((b) => b.count));
  const stable = data.storiesReleased - data.rolledBack;
  const undated = data.storiesInUndatedReleases;

  return (
    <>
      <div className="grid gap-4 lg:grid-cols-[1fr_1.3fr]">
        <Panel>
          <div className="text-3xl font-bold tabular-nums text-fg">
            {data.storiesReleased}
          </div>
          <div className="text-sm text-fg-subtle">Stories released this sprint</div>

          <div className="mt-4 flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
            {data.rolledBackPct !== null && (
              <>
                <div
                  className="h-full bg-success"
                  style={{ width: `${100 - data.rolledBackPct}%` }}
                />
                <div
                  className="h-full bg-danger"
                  style={{ width: `${data.rolledBackPct}%` }}
                />
              </>
            )}
          </div>
          <p className="mt-1.5 text-xs text-fg-subtle">
            {data.rolledBackPct === null
              ? 'No stories released in this sprint yet.'
              : `${stable} stable · ${data.rolledBack} rolled back / reopened (${data.rolledBackPct}%)`}
          </p>
          {undated > 0 && (
            <p className="mt-1.5 text-xs text-fg-faint">
              {undated === 1 ? '1 story is' : `${undated} stories are`} in a
              released version with no release date in Jira, so not counted.
            </p>
          )}
        </Panel>

        <Panel>
          <h4 className="mb-3 text-[12.5px] font-semibold text-fg-muted">
            Bugs logged, by priority ({data.bugsLogged})
          </h4>
          <div className="space-y-2.5">
            {bars.map((b) => {
              const band = priorityBand(b.priority);
              return (
                <div
                  key={b.priority}
                  className="grid grid-cols-[5.5rem_1fr_3rem] items-center gap-3 text-sm"
                >
                  <span className={cn('truncate font-semibold', PRIORITY_TEXT[band])}>
                    {b.priority}
                  </span>
                  <div className="h-2.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn('h-full rounded-full', PRIORITY_FILL[band])}
                      style={{ width: `${(b.count / maxBugs) * 100}%` }}
                    />
                  </div>
                  <span className="text-right tabular-nums text-fg-subtle">
                    {b.count}
                  </span>
                </div>
              );
            })}
          </div>

          <p
            className={cn(
              'mt-3 text-xs',
              data.highestOpen > 0 ? 'text-warning-fg' : 'text-fg-faint',
            )}
          >
            {data.bugsPerStoryReleased === null
              ? `No stories released, so no bugs-per-story figure (${data.bugsLogged} bugs logged)`
              : `${data.bugsPerStoryReleased} bugs logged per story released (${count(data.bugsLogged, 'bug', 'bugs')} ÷ ${count(data.storiesReleased, 'story', 'stories')})`}
            {data.highestOpen > 0
              ? ` — ${data.highestOpen} Highest-priority ${data.highestOpen === 1 ? 'bug needs' : 'bugs need'} triage before next release.`
              : '.'}
          </p>
        </Panel>
      </div>
      <p className="mt-3 text-xs text-fg-faint">{data.rule}</p>
    </>
  );
}
