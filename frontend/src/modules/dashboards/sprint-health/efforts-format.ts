import type { EffortsView, PersonMatchStatus } from '../useInsights';

/**
 * Logged seconds → "2h 30m", "45m", "8h". Minutes are rounded; anything
 * logged under half a minute still shows as "<1m" rather than "0m", so a cell
 * with a real (if tiny) worklog never reads as empty.
 */
export function formatLogged(seconds: number): string {
  if (seconds <= 0) return '0';
  const minutes = Math.round(seconds / 60);
  if (minutes === 0) return '<1m';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/**
 * How a list entry matched Jira, in words — shared by Efforts (the gap row)
 * and People (the match column), so the two pages never describe the same
 * entry differently.
 */
export function matchLabel(status: PersonMatchStatus): {
  label: string;
  tone: 'good' | 'warn' | 'bad' | 'neutral';
  /** Why there are no figures — only for a gap. */
  gap: string | null;
} {
  switch (status) {
    case 'matched':
      return { label: 'Matched by name', tone: 'good', gap: null };
    case 'pinned':
      return { label: 'Pinned', tone: 'good', gap: null };
    case 'unmatched':
      return {
        label: 'No Jira match',
        tone: 'warn',
        gap: 'No Jira account matches this name — pin one on the People tab.',
      };
    case 'ambiguous':
      return {
        label: 'Several Jira accounts',
        tone: 'warn',
        gap: 'More than one Jira account has this name — pin the right one on the People tab.',
      };
    case 'conflict':
      return {
        label: 'Shared with another entry',
        tone: 'bad',
        gap: 'Another entry on the list matches the same Jira account — fix it on the People tab.',
      };
    case 'pin_missing':
      return {
        label: 'Pinned account not seen',
        tone: 'bad',
        gap: 'The pinned Jira account has never been seen — re-pin it on the People tab.',
      };
  }
}

/**
 * The page's disclosures as sentences, only for the ones that apply — each is
 * a reason a cell could understate, and saying nothing when nothing applies
 * keeps the ones that do from being skimmed past.
 */
export function effortsDisclosures(view: EffortsView): string[] {
  const out: string[] = [];
  const { roster, disclosures } = view;
  if (roster.gaps > 0) {
    out.push(
      `${roster.gaps} of ${roster.shown} ${plural(roster.shown, 'person has', 'people have')} no settled Jira account and ${roster.gaps === 1 ? 'shows' : 'show'} no figures — see the People tab.`,
    );
  }
  if (roster.suppressed > 0) {
    out.push(
      `${roster.suppressed} ${plural(roster.suppressed, 'person', 'people')} on the list ${roster.suppressed === 1 ? 'is' : 'are'} not shown (bots, admin exclusions or Watchlist exclusions).`,
    );
  }
  if (disclosures.itemsWithoutWorklogSnapshot > 0) {
    out.push(
      `Worklogs not yet collected for ${disclosures.itemsWithoutWorklogSnapshot} of ${disclosures.itemsInScope} sprint ${plural(disclosures.itemsInScope, 'item', 'items')} — hours may be understated until the backfill catches up.`,
    );
  }
  if (disclosures.worklogsUncounted > 0) {
    out.push(
      `${disclosures.worklogsUncounted} ${plural(disclosures.worklogsUncounted, 'worklog', 'worklogs')} in this range ${disclosures.worklogsUncounted === 1 ? 'is' : 'are'} not counted in any row — by people not on the list, or listed people whose Jira account is not settled.`,
    );
  }
  return out;
}

/**
 * The Efforts CSV download (ADR-0014, amendment 2026-12-08). No range: the
 * server exports the whole elapsed sprint, not the week on screen.
 */
export function effortsExportUrl(sprint: string): string {
  const params = new URLSearchParams({ sprint });
  return `/api/dashboards/sprint-health/efforts/export?${params.toString()}`;
}

/** Used when the server's Content-Disposition header can't be read. */
export function effortsExportFallbackFilename(sprint: string): string {
  return `sprint-efforts-${sprint.replace(/[^A-Za-z0-9_-]/g, '_') || 'sprint'}.csv`;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}
