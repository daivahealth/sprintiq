import { useState } from 'react';
import {
  Badge,
  Button,
  ProvenanceNote,
  TableBodyRow,
  TableHeadRow,
} from '../../../components/ui';
import { ApiError } from '../../../lib/api/client';
import { useAuthStore } from '../../../lib/stores/auth-store';
import { timeAgo } from '../../../lib/utils';
import { ErrorCard } from '../widgets';
import { BASIS_HELP, COLUMN_HELP, STATUS_HELP, metricHelp } from './commit-activity-help';
import { Tip } from './metal';
import { Panel, SectionTitle } from './parts';
import {
  isActive,
  useStartVerification,
  useVerificationItems,
  useVerificationRuns,
  useVerificationSource,
  type ItemCategory,
  type VerificationItem,
  type VerificationRun,
} from './verification-api';
import {
  BASIS_LABEL,
  CATEGORY_LABEL,
  CATEGORY_ORDER,
  METRIC_LABEL,
  STATUS_LABEL,
  STATUS_TONE,
  codeLabel,
  formatDelta,
  formatDiffs,
  formatValue,
  shortRef,
  sourceLink,
  verifyControl,
} from './verification-format';

/**
 * Verify, under the Board's Code Commit Activity tiles (ADR-0017, admins
 * only): check those tiles against Jira and GitHub, record by record. The run
 * executes on a worker and its state is read from the stored run, so leaving
 * the page neither stops nor resets it. Other roles render nothing and send
 * no request.
 */
export function SprintVerification(props: { sprint: string; projects: string[] }) {
  const isAdmin = useAuthStore((s) => s.user?.roles.includes('admin') ?? false);
  if (!isAdmin) return null;
  // Keyed by scope: another sprint starts closed, with no leftover error.
  return (
    <SprintVerificationControls key={`${props.sprint}:${props.projects.join(',')}`} {...props} />
  );
}

export function SprintVerificationControls({
  sprint,
  projects,
}: {
  sprint: string;
  projects: string[];
}) {
  const runs = useVerificationRuns(sprint, projects);
  const start = useStartVerification();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const list = runs.data?.runs ?? [];
  const control = verifyControl(list);
  const finished = list.filter((r) => !isActive(r));
  const current = finished.find((r) => r.id === selected) ?? finished[0];
  // A 409 means someone else's run is active; the refreshed list shows it.
  const startFailed =
    start.error && !(start.error instanceof ApiError && start.error.status === 409);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          variant="secondary"
          title="Check these tiles against Jira and GitHub. Admins only; every view is logged."
          disabled={control.running || start.isPending || runs.isLoading}
          onClick={() => start.mutate({ sprint, projects })}
        >
          {start.isPending ? 'Starting…' : control.label}
        </Button>
        {current && (
          <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide results' : 'View results'}
          </Button>
        )}
        <span className="text-xs text-fg-subtle" aria-live="polite">
          {control.note}
        </span>
      </div>
      {startFailed && <p className="text-sm text-danger-fg">The run could not be started.</p>}
      {runs.isError && <ErrorCard error={runs.error} />}
      {open && current && (
        <>
          <RunReport key={current.id} run={current} />
          {finished.length > 1 && (
            <PastRuns runs={finished} selected={current.id} onSelect={setSelected} />
          )}
        </>
      )}
    </div>
  );
}

/** A term with its meaning on hover or keyboard focus, underlined like the Board's. */
function Explained({
  text,
  help,
  align = 'start',
}: {
  text: string;
  help: string;
  align?: 'start' | 'center' | 'end';
}) {
  return (
    <Tip content={help} align={align}>
      <span tabIndex={0} className="cursor-help underline decoration-dotted underline-offset-2">
        {text}
      </span>
    </Tip>
  );
}

function RunReport({ run }: { run: VerificationRun }) {
  const summary = run.summary;
  const notes = Object.entries(summary?.notes ?? {});
  return (
    <Panel>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Badge tone={STATUS_TONE[run.status]}>{STATUS_LABEL[run.status]}</Badge>
        <span className="text-sm text-fg-muted">
          As of {run.asOf ? new Date(run.asOf).toLocaleString() : '—'}
          {run.window && (run.window.sprintOpen ? ' · sprint open' : ' · sprint closed')}
        </span>
        {!run.error && <span className="basis-full text-xs text-fg-subtle">{STATUS_HELP[run.status]}</span>}
      </div>
      {run.error && <p className="mb-3 text-sm text-danger-fg">{run.error}</p>}

      {summary && (
        // Scrolls on phones only: a scroll box would cut off the tooltips.
        <div className="max-sm:overflow-x-auto">
          <table className="w-full text-sm max-sm:min-w-[32rem]">
            <thead>
              <TableHeadRow>
                <th className="py-2 text-left">Metric</th>
                <th className="text-right"><Explained text="SprintIQ" help={COLUMN_HELP.sprintiq} align="end" /></th>
                <th className="text-right"><Explained text="Jira/GitHub" help={COLUMN_HELP.source} align="end" /></th>
                <th className="text-right"><Explained text="Difference" help={COLUMN_HELP.difference} align="end" /></th>
                <th className="text-left pl-4"><Explained text="Basis" help={COLUMN_HELP.basis} align="end" /></th>
                <th className="text-left"><Explained text="Complete" help={COLUMN_HELP.complete} align="end" /></th>
              </TableHeadRow>
            </thead>
            <tbody>
              {summary.metrics.map((m) => (
                <TableBodyRow key={m.metric} hoverable={false}>
                  <td className="py-2 text-fg">
                    <Explained text={METRIC_LABEL[m.metric]} help={metricHelp(m.metric)} />
                  </td>
                  <td className="text-right tabular-nums">{formatValue(m.sprintiq)}</td>
                  <td className="text-right tabular-nums">{formatValue(m.source)}</td>
                  <td className="text-right tabular-nums">{formatDelta(m)}</td>
                  <td className="pl-4 text-fg-muted">
                    <Explained text={BASIS_LABEL[m.basis]} help={BASIS_HELP[m.basis]} align="end" />
                  </td>
                  <td className={m.complete ? 'text-fg-muted' : 'text-warning-fg'}>
                    {m.complete ? 'Yes' : 'Partly read'}
                  </td>
                </TableBodyRow>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {summary && (summary.unmapped.github > 0 || summary.unmapped.jira > 0) && (
        <p className="mt-2 text-xs text-fg-subtle">
          Unmapped people: {summary.unmapped.github} commit author(s) and {summary.unmapped.jira}{' '}
          Jira account(s) map to no developer — counted on neither side, listed below.
        </p>
      )}
      {notes.length > 0 && (
        <p className="mt-1 text-xs text-fg-subtle">
          Notes, not discrepancies:{' '}
          {notes.map(([code, n]) => `${n} ${code.replace(/_/g, ' ')}`).join(', ')}.
        </p>
      )}

      <div className="mt-4 space-y-2">
        {CATEGORY_ORDER.filter((c) => (run.itemCounts[c] ?? 0) > 0).map((c) => (
          <CategoryGroup key={c} runId={run.id} category={c} count={run.itemCounts[c] ?? 0} />
        ))}
        {(run.coverage?.itemsTruncated ?? 0) > 0 && (
          <p className="text-xs text-warning-fg">
            {run.coverage?.itemsTruncated} more items were counted but not stored (the run keeps the
            5,000 most actionable).
          </p>
        )}
      </div>

      {(run.unverified?.length ?? 0) > 0 && (
        <details className="mt-4">
          <summary className="cursor-pointer text-sm font-semibold text-fg">
            Not fully read ({run.unverified!.length})
          </summary>
          <ul className="mt-2 space-y-1 text-xs text-fg-muted">
            {run.unverified!.map((u, i) => (
              <li key={i}>
                {u.source} · {u.repoFullName ?? u.kind ?? ''} {u.branch ? `· ${u.branch}` : ''} —{' '}
                {u.detail}
              </li>
            ))}
          </ul>
        </details>
      )}

      <details className="mt-4">
        <summary className="cursor-pointer text-sm font-semibold text-fg">How records are matched</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-fg-muted">
          {run.rules.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </details>

      <ProvenanceNote className="mt-4">
        Checked rules {run.definitionVersion}
        {run.coverage?.github?.reposScanned && ` · ${run.coverage.github.reposScanned.length} repos read`}
        {run.coverage?.jira?.requests !== undefined && ` · ${run.coverage.jira.requests} Jira requests`}
        {run.coverage?.durationMs !== undefined && ` · took ${Math.round(run.coverage.durationMs / 1000)}s`}
        {run.finishedAt && ` · finished ${timeAgo(run.finishedAt)}`}
      </ProvenanceNote>
    </Panel>
  );
}

function CategoryGroup({
  runId,
  category,
  count,
}: {
  runId: string;
  category: ItemCategory;
  count: number;
}) {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const page = useVerificationItems(runId, category, offset, open);
  return (
    <details
      className="rounded-md border border-border"
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer px-3 py-2 text-sm font-semibold text-fg">
        {CATEGORY_LABEL[category]} ({count})
      </summary>
      <div className="px-3 pb-3">
        {page.isLoading && <p className="text-xs text-fg-subtle">Loading…</p>}
        {page.isError && <ErrorCard error={page.error} />}
        {page.data && (
          <table className="w-full text-xs">
            <thead>
              <TableHeadRow>
                <th className="py-1 text-left">Record</th>
                <th className="text-left">Why</th>
                <th className="text-left">Tiles</th>
                <th />
              </TableHeadRow>
            </thead>
            <tbody>
              {page.data.items.map((item) => (
                <ItemRow key={`${item.code}:${item.ref}`} runId={runId} item={item} />
              ))}
            </tbody>
          </table>
        )}
        {page.data && (offset > 0 || page.data.nextOffset !== null) && (
          <div className="mt-2 flex gap-2">
            <Button variant="secondary" size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>
              Previous
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={page.data.nextOffset === null}
              onClick={() => page.data?.nextOffset !== null && setOffset(page.data!.nextOffset!)}
            >
              Next
            </Button>
          </div>
        )}
      </div>
    </details>
  );
}

function ItemRow({ runId, item }: { runId: string; item: VerificationItem }) {
  const [open, setOpen] = useState(false);
  const link = sourceLink(item);
  return (
    <>
      <TableBodyRow hoverable={false}>
        <td className="py-1 font-mono">
          {link ? (
            <a className="text-brand-muted underline" href={link} target="_blank" rel="noreferrer">
              {shortRef(item)}
            </a>
          ) : (
            shortRef(item)
          )}
        </td>
        <td className="text-fg">
          {codeLabel(item.code)}
          {formatDiffs(item.diffs).map((d) => (
            <div key={d} className="text-fg-subtle">{d}</div>
          ))}
        </td>
        <td className="text-fg-muted">{item.metrics.map((m) => METRIC_LABEL[m]).join(', ')}</td>
        <td className="text-right">
          <Button variant="ghost" size="sm" onClick={() => setOpen(!open)}>
            {open ? 'Hide' : 'Details'}
          </Button>
        </td>
      </TableBodyRow>
      {open && (
        <tr>
          <td colSpan={4} className="pb-2">
            <SourceDetail runId={runId} item={item} />
          </td>
        </tr>
      )}
    </>
  );
}

/** Read live and never stored; the server logs the read before it makes it. */
function SourceDetail({ runId, item }: { runId: string; item: VerificationItem }) {
  const source = useVerificationSource(runId, item.ref, true);
  if (source.isLoading) return <p className="text-xs text-fg-subtle">Reading the source…</p>;
  if (source.isError) return <ErrorCard error={source.error} />;
  const data = source.data;
  if (!data) return null;
  const body =
    data.kind === 'commit'
      ? data.commit
      : data.kind === 'pull_request'
        ? data.pullRequest
        : data.kind === 'issue'
          ? data.issue
          : { note: data.note };
  if (!body) {
    return <p className="text-xs text-fg-subtle">The source returned nothing for this record.</p>;
  }
  return (
    <dl className="grid grid-cols-[10rem_1fr] gap-x-3 gap-y-1 rounded-md bg-subtle p-3 text-xs">
      {Object.entries(body).map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-fg-subtle">{k}</dt>
          <dd className="break-all text-fg">
            {typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function PastRuns({
  runs,
  selected,
  onSelect,
}: {
  runs: VerificationRun[];
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <Panel>
      <SectionTitle title="Past runs" />
      <table className="w-full text-sm">
        <thead>
          <TableHeadRow>
            <th className="py-2 text-left">Started</th>
            <th className="text-left">Result</th>
            <th className="text-right">Discrepancies</th>
            <th />
          </TableHeadRow>
        </thead>
        <tbody>
          {runs.map((r) => (
            <TableBodyRow key={r.id} hoverable={false}>
              <td className="py-2">{new Date(r.requestedAt).toLocaleString()}</td>
              <td>
                <Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge>
              </td>
              <td className="text-right tabular-nums">
                {(r.itemCounts.missing_in_db ?? 0) +
                  (r.itemCounts.only_in_db ?? 0) +
                  (r.itemCounts.mismatched ?? 0)}
              </td>
              <td className="text-right">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={r.id === selected}
                  onClick={() => onSelect(r.id)}
                >
                  {r.id === selected ? 'Shown' : 'Show'}
                </Button>
              </td>
            </TableBodyRow>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}
