import { Workbook } from 'exceljs';
import { DIGEST_RULE_TEXT } from '../../common/digest-rule';
import type {
  DigestDetection,
  DigestOutcome,
} from '../../metrics/no-commit-detection.service';

/**
 * The admin-only weekly commit report (ADR-0009, 2026-12-02 amendment): the
 * daily digest's own list, one Mon–Fri week at a time, as an Excel grid.
 *
 * Every cell comes from `NoCommitDetectionService.detect` for that day, so a
 * red cell is exactly a name the digest would have sent, and a day the digest
 * would withhold is grey for everyone. Nothing here decides who is active.
 */

/**
 * - `committed`: green — a qualifying commit that day (`DIGEST_RULE_TEXT`).
 * - `no_commit`: red — named on that day's digest list.
 * - `incomplete`: grey — their commit data for the day is incomplete.
 * - `withheld`: grey — the digest would withhold every name that day.
 * - `not_evaluated`: grey — unresolved or suppressed that day.
 * - `not_yet`: grey — the day has not finished in IST.
 */
export type WeeklyCellState =
  | 'committed'
  | 'no_commit'
  | 'incomplete'
  | 'withheld'
  | 'not_evaluated'
  | 'not_yet';

export interface WeeklyReportDay {
  day: string;
  /** `pending` when the day has not finished; detection was not run. */
  status: 'evaluated' | 'withheld' | 'pending';
  /** Why names are withheld that day, as the digest would record it. */
  withheld: { outcome: DigestOutcome; detail: string } | null;
  unresolvedCount: number;
  unattributedCommits: number;
}

export interface WeeklyReportRow {
  developer: string;
  displayName: string;
  cells: WeeklyCellState[];
}

export interface WeeklyReportGrid {
  weekStart: string;
  days: WeeklyReportDay[];
  /** Alphabetical by display name, never by count. No totals. */
  rows: WeeklyReportRow[];
  ruleText: string;
  githubOrganizations: string[];
}

/** One weekday's input: its detection, or null when the day has not finished. */
export interface WeeklyDayInput {
  day: string;
  detection: DigestDetection | null;
}

/** Whether a `YYYY-MM-DD` key names a Monday, independent of server timezone. */
export function isMonday(key: string): boolean {
  return new Date(`${key}T00:00:00.000Z`).getUTCDay() === 1;
}

/** The five IST date keys Mon–Fri of the week starting `weekStart` (a Monday). */
export function weekdayKeys(weekStart: string): string[] {
  const start = new Date(`${weekStart}T00:00:00.000Z`).getTime();
  return [0, 1, 2, 3, 4].map((offset) =>
    new Date(start + offset * 86_400_000).toISOString().slice(0, 10),
  );
}

/**
 * The Monday of the most recent fully finished Mon–Fri week, as of `todayKey`
 * (an IST date key). On a Saturday or Sunday that is the week just ended.
 */
export function lastCompletedWeekStart(todayKey: string): string {
  const today = new Date(`${todayKey}T00:00:00.000Z`);
  const weekday = today.getUTCDay(); // 0 = Sunday
  const daysSinceMonday = (weekday + 6) % 7;
  const thisMonday = today.getTime() - daysSinceMonday * 86_400_000;
  // Friday has finished only once Saturday starts.
  const finished = weekday === 6 || weekday === 0;
  const monday = finished ? thisMonday : thisMonday - 7 * 86_400_000;
  return new Date(monday).toISOString().slice(0, 10);
}

/**
 * Pure: five days' detections into one grid.
 *
 * Rows are everyone evaluated on at least one day (active, named or
 * incomplete). Unresolved and suppressed people are never rows — the digest
 * never names them, so neither does this.
 */
export function buildWeeklyGrid(
  weekStart: string,
  inputs: readonly WeeklyDayInput[],
): WeeklyReportGrid {
  const names = new Map<string, string>();
  const perDay: Map<string, WeeklyCellState>[] = [];
  const days: WeeklyReportDay[] = [];
  const organisations = new Set<string>();

  for (const { day, detection } of inputs) {
    const states = new Map<string, WeeklyCellState>();
    perDay.push(states);
    if (!detection) {
      days.push({
        day,
        status: 'pending',
        withheld: null,
        unresolvedCount: 0,
        unattributedCommits: 0,
      });
      continue;
    }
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
      day,
      status: withhold ? 'withheld' : 'evaluated',
      withheld: withhold,
      unresolvedCount: evaluation.unresolved.length,
      unattributedCommits: detection.unattributedCommits,
    });
  }

  const rows: WeeklyReportRow[] = [...names.entries()]
    .map(([developer, displayName]) => ({
      developer,
      displayName,
      cells: days.map((d, i): WeeklyCellState => {
        if (d.status === 'pending') return 'not_yet';
        if (d.status === 'withheld') return 'withheld';
        return perDay[i].get(developer) ?? 'not_evaluated';
      }),
    }))
    // Alphabetical, always — see `evaluateRoster`.
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  return {
    weekStart,
    days,
    rows,
    ruleText: DIGEST_RULE_TEXT,
    githubOrganizations: [...organisations].sort(),
  };
}

/** Cell text, so the sheet still reads in greyscale or for colour-blind readers. */
export const CELL_LABEL: Record<WeeklyCellState, string> = {
  committed: 'Committed',
  no_commit: 'No commit',
  incomplete: 'Data incomplete',
  withheld: 'Withheld',
  not_evaluated: 'Not evaluated',
  not_yet: 'Not yet',
};

const FILL: Record<WeeklyCellState, string> = {
  committed: 'FFC6EFCE',
  no_commit: 'FFFFC7CE',
  incomplete: 'FFE7E6E6',
  withheld: 'FFE7E6E6',
  not_evaluated: 'FFE7E6E6',
  not_yet: 'FFE7E6E6',
};

const FONT: Record<WeeklyCellState, string> = {
  committed: 'FF006100',
  no_commit: 'FF9C0006',
  incomplete: 'FF595959',
  withheld: 'FF595959',
  not_evaluated: 'FF595959',
  not_yet: 'FF595959',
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

/** Download filename for a week. */
export function weeklyReportFilename(weekStart: string): string {
  return `weekly-commit-report-${weekStart}.xlsx`;
}

/** Renders the grid as a one-sheet workbook. */
export async function renderWeeklyWorkbook(
  grid: WeeklyReportGrid,
  generatedAt: Date,
): Promise<Buffer> {
  const workbook = new Workbook();
  workbook.creator = 'SprintIQ';
  workbook.created = generatedAt;
  const sheet = workbook.addWorksheet('Daily commits');
  const lastDay = grid.days[grid.days.length - 1]?.day ?? grid.weekStart;

  sheet.addRow([
    `Weekly commit check-in — ${dayHeading(grid.weekStart)} to ${dayHeading(lastDay)} (IST)`,
  ]).font = { bold: true, size: 14 };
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
      'Nobody can be listed for this week — every day was withheld or has not finished.',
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
    if (day.status === 'pending') {
      parts.push('Day not finished yet — not evaluated.');
    }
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
    sheet.getColumn(i + 2).width = 16;
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}
