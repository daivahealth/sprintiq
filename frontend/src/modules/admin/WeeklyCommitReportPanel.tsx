import { useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError } from '../../lib/api/client';
import { istTodayKey } from '../../lib/utils';
import { Button } from '../../components/ui';
import {
  WEEKLY_REPORT_URL,
  defaultWeek,
  fallbackFilename,
  weekOptions,
  type WeekOption,
} from './weekly-report-logic';

export interface WeeklyCommitReportPanelViewProps {
  options: WeekOption[];
  selected: string;
  pending: boolean;
  errorMessage: string | null;
  onSelect: (weekStart: string) => void;
  onDownload: () => void;
}

/** Pure view, rendered in tests via `react-dom/server`. */
export function WeeklyCommitReportPanelView({
  options,
  selected,
  pending,
  errorMessage,
  onSelect,
  onDownload,
}: WeeklyCommitReportPanelViewProps) {
  return (
    <div className="space-y-2 rounded-md border border-border bg-surface-sunken p-3">
      <p className="text-sm font-semibold text-fg">Weekly insights</p>
      <p className="text-xs text-fg-subtle">
        Downloads an Excel sheet of the tracked developers for one Mon–Fri week:{' '}
        <strong className="text-fg-secondary">green</strong> if they committed
        that day, <strong className="text-fg-secondary">red</strong> if the daily
        digest would have named them, grey where a day was withheld, unfinished
        or someone's data was incomplete. Computed by the digest's own detection,
        listed A–Z — not a ranking. Admins only; every download is audit-logged.
      </p>
      <p className="text-xs text-fg-subtle">
        The sheet opens with the rule it is computed from — the same rule as the
        daily digest and the Watchlist.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-xs text-fg-subtle">
          Week
          <select
            value={selected}
            disabled={pending}
            onChange={(e) => onSelect(e.target.value)}
            aria-label="Week to report on"
            className="rounded-md border border-border bg-surface px-1.5 py-1 text-xs text-fg outline-none focus:border-brand disabled:opacity-50"
          >
            {options.map((o) => (
              <option key={o.weekStart} value={o.weekStart}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <Button type="button" variant="secondary" onClick={onDownload} disabled={pending}>
          {pending ? 'Building report…' : 'Download weekly report (.xlsx)'}
        </Button>
        {errorMessage ? <p className="text-xs text-danger-fg">{errorMessage}</p> : null}
      </div>
    </div>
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

export function WeeklyCommitReportPanel() {
  const options = useMemo(() => weekOptions(istTodayKey()), []);
  const [selected, setSelected] = useState(() => defaultWeek(options));

  const download = useMutation({
    mutationFn: async (weekStart: string) => {
      const file = await api.download(
        `${WEEKLY_REPORT_URL}?weekStart=${encodeURIComponent(weekStart)}`,
      );
      saveBlob(file.blob, file.filename ?? fallbackFilename(weekStart));
    },
  });

  return (
    <WeeklyCommitReportPanelView
      options={options}
      selected={selected}
      pending={download.isPending}
      errorMessage={
        download.isError
          ? download.error instanceof ApiError
            ? download.error.message
            : 'The report could not be downloaded.'
          : null
      }
      onSelect={setSelected}
      onDownload={() => download.mutate(selected)}
    />
  );
}
