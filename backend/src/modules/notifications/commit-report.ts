import { Workbook } from 'exceljs';
import { DIGEST_RULE_TEXT } from '../../common/digest-rule';
import type {
  DigestDetection,
  DigestOutcome,
} from '../../metrics/no-commit-detection.service';

/**
 * The admin-only commit check-in report (ADR-0009, 2026-12-02 amendment): the
 * daily digest's own list over a from–to window, one column per weekday, as
 * an Excel grid.
 *
 * Every cell comes from `NoCommitDetectionService.detect` for that day, so a
 * red cell is exactly a name the digest would have sent, and a day the digest
 * would withhold is grey for everyone. Nothing here decides who is active.
 */

/** Longest window, in calendar days counting both ends. Each weekday is a full detection. */
export const MAX_REPORT_DAYS = 31;

/**
 * - `committed`: green — a qualifying commit that day (`DIGEST_RULE_TEXT`).
 * - `no_commit`: red — named on that day's digest list.
 * - `incomplete`: grey — their commit data for the day is incomplete.
 * - `withheld`: grey — the digest would withhold every name that day.
 * - `not_evaluated`: grey — unresolved or suppressed that day.
 */
export type CommitCellState =
  'committed' | 'no_commit' | 'incomplete' | 'withheld' | 'not_evaluated';

export interface CommitReportDay {
  day: string;
  status: 'evaluated' | 'withheld';
  /** Why names are withheld that day, as the digest would record it. */
  withheld: { outcome: DigestOutcome; detail: string } | null;
  unresolvedCount: number;
  unattributedCommits: number;
}

export interface CommitReportRow {
  developer: string;
  displayName: string;
  cells: CommitCellState[];
}

export interface CommitReportGrid {
  from: string;
  to: string;
  /** The weekdays in the window, in order — one column each. */
  days: CommitReportDay[];
  /** Alphabetical by display name, never by count. No totals. */
  rows: CommitReportRow[];
  ruleText: string;
  githubOrganizations: string[];
}

function weekday(key: string): number {
  return new Date(`${key}T00:00:00.000Z`).getUTCDay();
}

/** Calendar days from `from` to `to`, counting both ends. */
export function windowLength(from: string, to: string): number {
  const ms =
    new Date(`${to}T00:00:00.000Z`).getTime() -
    new Date(`${from}T00:00:00.000Z`).getTime();
  return Math.round(ms / 86_400_000) + 1;
}

/** The Mon–Fri IST date keys from `from` to `to` inclusive. Weekends are left out. */
export function weekdaysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let ms = new Date(`${from}T00:00:00.000Z`).getTime();
  const end = new Date(`${to}T00:00:00.000Z`).getTime();
  for (; ms <= end; ms += 86_400_000) {
    const key = new Date(ms).toISOString().slice(0, 10);
    const w = weekday(key);
    if (w !== 0 && w !== 6) out.push(key);
  }
  return out;
}

/**
 * Pure: one detection per weekday into one grid.
 *
 * Rows are everyone evaluated on at least one day (active, named or
 * incomplete). Unresolved and suppressed people are never rows — the digest
 * never names them, so neither does this.
 */
export function buildCommitGrid(
  from: string,
  to: string,
  detections: readonly DigestDetection[],
): CommitReportGrid {
  const names = new Map<string, string>();
  const perDay: Map<string, CommitCellState>[] = [];
  const days: CommitReportDay[] = [];
  const organisations = new Set<string>();

  for (const detection of detections) {
    const states = new Map<string, CommitCellState>();
    perDay.push(states);
    for (const org of detection.githubOrganizations ?? []) {
      organisations.add(org);
    }
    const { evaluation, withhold } = detection;
    const seen = [
      ...evaluation.active.map((d) => [d, 'committed'] as const),
      ...evaluation.flagged.map((d) => [d, 'no_commit'] as const),
      ...evaluation.incomplete.map((d) => [d, 'incomplete'] as const),
    ];
    for (const [person, state] of seen) {
      names.set(person.developer, person.displayName);
      // A withheld day is grey for everyone, whatever the evaluation said.
      states.set(person.developer, withhold ? 'withheld' : state);
    }
    days.push({
      day: detection.reportedDay,
      status: withhold ? 'withheld' : 'evaluated',
      withheld: withhold,
      unresolvedCount: evaluation.unresolved.length,
      unattributedCommits: detection.unattributedCommits,
    });
  }

  const rows: CommitReportRow[] = [...names.entries()]
    .map(([developer, displayName]) => ({
      developer,
      displayName,
      cells: days.map((d, i): CommitCellState => {
        if (d.status === 'withheld') return 'withheld';
        return perDay[i].get(developer) ?? 'not_evaluated';
      }),
    }))
    // Alphabetical, always — see `evaluateRoster`.
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  return {
    from,
    to,
    days,
    rows,
    ruleText: DIGEST_RULE_TEXT,
    githubOrganizations: [...organisations].sort(),
  };
}

/** Cell text, so the sheet still reads in greyscale or for colour-blind readers. */
export const CELL_LABEL: Record<CommitCellState, string> = {
  committed: 'Committed',
  no_commit: 'No commit',
  incomplete: 'Data incomplete',
  withheld: 'Withheld',
  not_evaluated: 'Not evaluated',
};

const GREY_FILL = 'FFE7E6E6';
const GREY_FONT = 'FF595959';

const FILL: Record<CommitCellState, string> = {
  committed: 'FFC6EFCE',
  no_commit: 'FFFFC7CE',
  incomplete: GREY_FILL,
  withheld: GREY_FILL,
  not_evaluated: GREY_FILL,
};

const FONT: Record<CommitCellState, string> = {
  committed: 'FF006100',
  no_commit: 'FF9C0006',
  incomplete: GREY_FONT,
  withheld: GREY_FONT,
  not_evaluated: GREY_FONT,
};

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** `Mon 23 Nov` for an IST date key. */
export function dayHeading(key: string): string {
  const d = new Date(`${key}T00:00:00.000Z`);
  return `${WEEKDAY[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH[d.getUTCMonth()]}`;
}

/** Download filename for a window. */
export function commitReportFilename(from: string, to: string): string {
  return `commit-report-${from}_to_${to}.xlsx`;
}

/** Renders the grid as a one-sheet workbook. */
export async function renderCommitWorkbook(
  grid: CommitReportGrid,
  generatedAt: Date,
): Promise<Buffer> {
  const workbook = new Workbook();
  workbook.creator = 'SprintIQ';
  workbook.created = generatedAt;
  const sheet = workbook.addWorksheet('Daily commits');

  sheet.addRow([
    `Commit check-in — ${dayHeading(grid.from)} to ${dayHeading(grid.to)} (IST)`,
  ]).font = { bold: true, size: 14 };
  sheet.addRow([
    `${grid.days.length} weekday${grid.days.length === 1 ? '' : 's'} in this window; weekends are not included.`,
  ]);
  sheet.addRow([`Rule: ${grid.ruleText}`]);
  if (grid.githubOrganizations.length > 0) {
    sheet.addRow([
      `GitHub organisations: ${grid.githubOrganizations.join(', ')}`,
    ]);
  }
  sheet.addRow([
    "Green = committed. Red = named on that day's digest list. Grey = not evaluated (reason in the cell). Listed A–Z; not a ranking.",
  ]);
  sheet.addRow([]);

  const header = sheet.addRow([
    'Developer',
    ...grid.days.map((d) => dayHeading(d.day)),
  ]);
  header.font = { bold: true };
  header.eachCell((cell) => {
    cell.border = { bottom: { style: 'thin' } };
  });
  sheet.views = [{ state: 'frozen', xSplit: 1, ySplit: header.number }];

  if (grid.rows.length === 0) {
    sheet.addRow([
      'Nobody can be listed for this window — every day in it was withheld.',
    ]);
  }
  for (const row of grid.rows) {
    const added = sheet.addRow([
      row.displayName,
      ...row.cells.map((state) => CELL_LABEL[state]),
    ]);
    row.cells.forEach((state, i) => {
      const cell = added.getCell(i + 2);
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: FILL[state] },
      };
      cell.font = { color: { argb: FONT[state] } };
      cell.alignment = { horizontal: 'center' };
    });
  }

  sheet.addRow([]);
  sheet.addRow(['Notes']).font = { bold: true };
  for (const day of grid.days) {
    const parts: string[] = [];
    if (day.withheld) {
      parts.push(`Withheld (${day.withheld.outcome}): ${day.withheld.detail}`);
    }
    if (day.unresolvedCount > 0) {
      parts.push(
        `${day.unresolvedCount} tracked roster ${day.unresolvedCount === 1 ? 'entry' : 'entries'} could not be resolved and ${day.unresolvedCount === 1 ? 'is' : 'are'} not listed.`,
      );
    }
    if (day.unattributedCommits > 0) {
      parts.push(
        `${day.unattributedCommits} commit${day.unattributedCommits === 1 ? '' : 's'} could not be attributed to anyone — a red cell may hide one of them.`,
      );
    }
    if (parts.length > 0) {
      sheet.addRow([dayHeading(day.day), parts.join(' ')]);
    }
  }
  sheet.addRow([
    `Generated ${generatedAt.toISOString()} by SprintIQ from the daily digest's detection. Bots, admin-excluded and unresolved accounts are never listed.`,
  ]);

  sheet.getColumn(1).width = 28;
  for (let i = 0; i < grid.days.length; i += 1) {
    sheet.getColumn(i + 2).width = 14;
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}
