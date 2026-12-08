import { EffortsView } from './sprint-efforts';
import { PersonMatchStatus } from './sprint-health-people';

/**
 * Sprint Health → Efforts as a CSV file (ADR-0014, amendment 2026-12-08).
 *
 * The file carries the page's conditions with it, because once downloaded it
 * is read without the page around it:
 *
 * - rows in the view's own A–Z order, never re-sorted, with **no totals
 *   column or row** (condition 3);
 * - a gap row has **empty** day cells and says why, never zeros (condition 5);
 * - the rule (`view.rule`, `EFFORTS_RULE_TEXT`) and the disclosures that apply
 *   are written into the file below the table (condition 2).
 *
 * The table comes first, so the first row is the header a spreadsheet or a
 * CSV reader expects; the notes follow after one blank line.
 *
 * Pure, so the whole file is testable without a database.
 */

/** Why a row has no figures, in the People tab's own words. */
const MATCH_LABEL: Record<PersonMatchStatus, string> = {
  matched: 'Matched by name',
  pinned: 'Pinned',
  unmatched: 'No Jira match',
  ambiguous: 'Several Jira accounts',
  conflict: 'Shared with another entry',
  pin_missing: 'Pinned account not seen',
};

const GAP_NOTE: Partial<Record<PersonMatchStatus, string>> = {
  unmatched:
    'No Jira account matches this name — pin one on the People tab.',
  ambiguous:
    'More than one Jira account has this name — pin the right one on the People tab.',
  conflict:
    'Another entry on the list matches the same Jira account — fix it on the People tab.',
  pin_missing:
    'The pinned Jira account has never been seen — re-pin it on the People tab.',
};

export interface EffortsCsvContext {
  /** The sprint's display name, when known — written into the notes. */
  sprintName: string | null;
  sprintExternalId: string;
  /** When the file was produced (ISO). */
  generatedAt: string;
}

/**
 * The whole file as a string: UTF-8 BOM (so Excel reads names with non-ASCII
 * characters correctly) and CRLF line endings (RFC 4180).
 */
export function effortsCsv(view: EffortsView, ctx: EffortsCsvContext): string {
  const lines: string[] = [];
  lines.push(
    csvRow(['Person', 'Jira match', ...view.days, 'Note']),
  );
  for (const row of view.rows) {
    const series = row.effortSeconds;
    const cells: Cell[] = [row.displayName, MATCH_LABEL[row.status]];
    if (series) {
      for (const seconds of series) cells.push(hours(seconds));
      cells.push('');
    } else {
      for (let i = 0; i < view.days.length; i++) cells.push('');
      cells.push(GAP_NOTE[row.status] ?? 'No settled Jira account.');
    }
    lines.push(csvRow(cells));
  }

  lines.push('');
  const range =
    view.days.length > 0
      ? `${view.days[0]} to ${view.days[view.days.length - 1]} (IST days)`
      : 'No elapsed days';
  lines.push(
    csvRow([
      'Sprint',
      ctx.sprintName
        ? `${ctx.sprintName} (${ctx.sprintExternalId})`
        : ctx.sprintExternalId,
    ]),
  );
  lines.push(csvRow(['Range', range]));
  lines.push(
    csvRow([
      'Unit',
      'Hours logged per IST day, in decimal hours (2.5 = 2h 30m). An empty cell is a gap, not zero.',
    ]),
  );
  lines.push(csvRow(['Rule', view.rule]));
  for (const note of effortsCsvDisclosures(view)) {
    lines.push(csvRow(['Note', note]));
  }
  lines.push(csvRow(['Generated', ctx.generatedAt]));

  return '﻿' + lines.join('\r\n') + '\r\n';
}

/**
 * The disclosures that apply, as sentences — the same four the page states
 * under its grid (`efforts-format.ts#effortsDisclosures` on the frontend),
 * each a reason a cell could understate.
 */
export function effortsCsvDisclosures(view: EffortsView): string[] {
  const out: string[] = [];
  const { roster, disclosures } = view;
  if (roster.gaps > 0) {
    out.push(
      `${roster.gaps} of ${roster.shown} listed ${roster.shown === 1 ? 'person has' : 'people have'} no settled Jira account and no figures — see the People tab.`,
    );
  }
  if (roster.suppressed > 0) {
    out.push(
      `${roster.suppressed} ${roster.suppressed === 1 ? 'person' : 'people'} on the list ${roster.suppressed === 1 ? 'is' : 'are'} not shown (bots, admin exclusions or Watchlist exclusions).`,
    );
  }
  if (disclosures.itemsWithoutWorklogSnapshot > 0) {
    out.push(
      `Worklogs not yet collected for ${disclosures.itemsWithoutWorklogSnapshot} of ${disclosures.itemsInScope} sprint items — hours may be understated until the backfill catches up.`,
    );
  }
  if (disclosures.worklogsUncounted > 0) {
    out.push(
      `${disclosures.worklogsUncounted} ${disclosures.worklogsUncounted === 1 ? 'worklog' : 'worklogs'} in this range ${disclosures.worklogsUncounted === 1 ? 'is' : 'are'} not counted in any row — by people not on the list, or listed people whose Jira account is not settled.`,
    );
  }
  return out;
}

/** `sprint-efforts-<sprint>-<from>_to_<to>.csv`, filesystem- and header-safe. */
export function effortsCsvFilename(
  sprintExternalId: string,
  days: string[],
): string {
  const sprint = sprintExternalId.replace(/[^A-Za-z0-9_-]/g, '_') || 'sprint';
  const range =
    days.length > 0 ? `-${days[0]}_to_${days[days.length - 1]}` : '';
  return `sprint-efforts-${sprint}${range}.csv`;
}

type Cell = string | number;

/** Seconds → decimal hours, two places; a quiet day is a real 0. */
function hours(seconds: number): number {
  return Math.round((seconds / 3600) * 100) / 100;
}

function csvRow(cells: Cell[]): string {
  return cells.map(csvCell).join(',');
}

/**
 * One RFC 4180 field. Text that a spreadsheet would run as a formula
 * (leading `=`, `+`, `-`, `@`, tab or CR) is prefixed with `'` — names on the
 * list are typed by admins and must not execute when the file is opened.
 * Numbers are written bare so they stay numbers.
 */
function csvCell(cell: Cell): string {
  if (typeof cell === 'number') return String(cell);
  let text = cell;
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
