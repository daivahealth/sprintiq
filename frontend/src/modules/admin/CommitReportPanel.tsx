import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../../lib/api/client';
import { Button, Card, Input, Spinner } from '../../components/ui';
import {
  COMMIT_REPORT_BOUNDS_URL,
  commitReportUrl,
  defaultWindow,
  fallbackFilename,
  weekdayCount,
  windowProblem,
  type CommitReportBounds,
  type CommitReportWindow,
} from './commit-report-logic';

export interface CommitReportPanelViewProps {
  bounds: CommitReportBounds | null;
  boundsError: string | null;
  range: CommitReportWindow;
  pending: boolean;
  errorMessage: string | null;
  onChange: (range: CommitReportWindow) => void;
  onDownload: () => void;
}

/** Pure view, rendered in tests via `react-dom/server`. */
export function CommitReportPanelView({
  bounds,
  boundsError,
  range,
  pending,
  errorMessage,
  onChange,
  onDownload,
}: CommitReportPanelViewProps) {
  const problem = bounds ? windowProblem(range, bounds) : null;
  const weekdays = bounds && !problem ? weekdayCount(range.from, range.to) : null;
  return (
    <Card className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-fg">Commit check-in report</p>
        {!bounds && !boundsError ? <Spinner /> : null}
      </div>
      <p className="text-xs text-fg-subtle">
        Downloads an Excel sheet of the developers above for every weekday from{' '}
        <strong className="text-fg-secondary">From</strong> to{' '}
        <strong className="text-fg-secondary">To</strong> (weekends are left out):{' '}
        <strong className="text-fg-secondary">green</strong> if they committed that day,{' '}
        <strong className="text-fg-secondary">red</strong> if the daily digest would have
        named them, grey where a day was withheld or someone&apos;s data was incomplete.
        Computed by the digest&apos;s own detection and opens with the rule it uses; listed
        A–Z, not a ranking. Admins only; every download is audit-logged.
      </p>
      {boundsError ? <p className="text-sm text-danger-fg">{boundsError}</p> : null}
      {bounds ? (
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-fg-subtle">
            From
            <Input
              type="date"
              aria-label="From"
              value={range.from}
              min={bounds.earliestDay ?? undefined}
              max={bounds.latestDay}
              disabled={pending}
              onChange={(e) => onChange({ ...range, from: e.target.value })}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-fg-subtle">
            To
            <Input
              type="date"
              aria-label="To"
              value={range.to}
              min={bounds.earliestDay ?? undefined}
              max={bounds.latestDay}
              disabled={pending}
              onChange={(e) => onChange({ ...range, to: e.target.value })}
            />
          </label>
          <Button type="button" variant="secondary" onClick={onDownload} disabled={pending || problem !== null}>
            {pending ? 'Building report…' : 'Download report (.xlsx)'}
          </Button>
        </div>
      ) : null}
      {bounds ? (
        <p className="text-xs text-fg-subtle">
          {problem ??
            `${weekdays} weekday${weekdays === 1 ? '' : 's'} in this window. `}
          {!problem && bounds.earliestDay
            ? `Earliest date: ${bounds.earliestDay}, when GitHub audit collection began covering every organisation. `
            : ''}
          {!problem ? `At most ${bounds.maxDays} days per report.` : ''}
        </p>
      ) : null}
      {errorMessage ? <p className="text-sm text-danger-fg">{errorMessage}</p> : null}
    </Card>
  );
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function CommitReportPanel() {
  const bounds = useQuery({
    queryKey: ['admin', 'commit-report-bounds'],
    queryFn: () => api.get<CommitReportBounds>(COMMIT_REPORT_BOUNDS_URL),
  });
  const [range, setRange] = useState<CommitReportWindow>({ from: '', to: '' });

  // Open on the last finished week once the bounds are known.
  useEffect(() => {
    if (bounds.data && range.from === '' && range.to === '') {
      setRange(defaultWindow(bounds.data));
    }
  }, [bounds.data, range.from, range.to]);

  const download = useMutation({
    mutationFn: async (w: CommitReportWindow) => {
      const file = await api.download(commitReportUrl(w));
      saveBlob(file.blob, file.filename ?? fallbackFilename(w));
    },
  });

  return (
    <CommitReportPanelView
      bounds={bounds.data ?? null}
      boundsError={bounds.isError ? 'The report window could not be loaded.' : null}
      range={range}
      pending={download.isPending}
      errorMessage={
        download.isError
          ? download.error instanceof ApiError
            ? download.error.message
            : 'The report could not be downloaded.'
          : null
      }
      onChange={setRange}
      onDownload={() => download.mutate(range)}
    />
  );
}
