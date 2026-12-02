import { Workbook } from 'exceljs';
import { DIGEST_RULE_TEXT } from '../../common/digest-rule';
import type {
  DigestDetection,
  NamedDeveloper,
} from '../../metrics/no-commit-detection.service';
import {
  buildCommitGrid,
  commitReportFilename,
  dayHeading,
  renderCommitWorkbook,
  weekdaysBetween,
  windowLength,
} from './commit-report';

const asha: NamedDeveloper = { developer: 'gh:asha', displayName: 'Asha' };
const bilal: NamedDeveloper = { developer: 'gh:bilal', displayName: 'Bilal' };
const chen: NamedDeveloper = { developer: 'gh:chen', displayName: 'Chen' };

function detection(
  day: string,
  parts: Partial<DigestDetection['evaluation']> = {},
  extra: Partial<DigestDetection> = {},
): DigestDetection {
  return {
    reportedDay: day,
    rosterCount: 3,
    evaluation: {
      flagged: [],
      unresolved: [],
      incomplete: [],
      suppressed: [],
      active: [],
      ...parts,
    },
    withhold: null,
    lastSyncAt: null,
    unattributedCommits: 0,
    githubOrganizations: ['athmahealth'],
    ...extra,
  };
}

describe('window helpers', () => {
  it('lists the weekdays in a window and leaves weekends out', () => {
    // Fri 20 Nov to Tue 24 Nov: Sat 21 and Sun 22 are not reported.
    expect(weekdaysBetween('2026-11-20', '2026-11-24')).toEqual([
      '2026-11-20',
      '2026-11-23',
      '2026-11-24',
    ]);
  });

  it('crosses a month boundary', () => {
    expect(weekdaysBetween('2026-11-30', '2026-12-01')).toEqual([
      '2026-11-30',
      '2026-12-01',
    ]);
  });

  it('has no weekdays in a weekend', () => {
    expect(weekdaysBetween('2026-11-28', '2026-11-29')).toEqual([]);
  });

  it('counts window length with both ends', () => {
    expect(windowLength('2026-11-17', '2026-11-17')).toBe(1);
    expect(windowLength('2026-11-17', '2026-12-17')).toBe(31);
  });

  it('formats headings and filenames', () => {
    expect(dayHeading('2026-11-23')).toBe('Mon 23 Nov');
    expect(commitReportFilename('2026-11-17', '2026-11-27')).toBe(
      'commit-report-2026-11-17_to_2026-11-27.xlsx',
    );
  });
});

describe('buildCommitGrid', () => {
  it('marks committed green, named red, and lists people A–Z', () => {
    const grid = buildCommitGrid('2026-11-23', '2026-11-24', [
      detection('2026-11-23', { active: [chen, asha], flagged: [bilal] }),
      detection('2026-11-24', { active: [bilal], flagged: [asha, chen] }),
    ]);

    expect(grid.days.map((d) => d.day)).toEqual(['2026-11-23', '2026-11-24']);
    expect(grid.rows.map((r) => r.displayName)).toEqual([
      'Asha',
      'Bilal',
      'Chen',
    ]);
    expect(grid.rows.map((r) => r.cells)).toEqual([
      ['committed', 'no_commit'],
      ['no_commit', 'committed'],
      ['committed', 'no_commit'],
    ]);
    expect(grid.ruleText).toBe(DIGEST_RULE_TEXT);
    expect(grid.githubOrganizations).toEqual(['athmahealth']);
  });

  it('greys a withheld day for everyone, never red', () => {
    const grid = buildCommitGrid('2026-11-23', '2026-11-24', [
      detection('2026-11-23', { active: [asha], flagged: [bilal] }),
      // Gate 4: flagged already emptied, active survives.
      detection(
        '2026-11-24',
        { active: [asha] },
        { withhold: { outcome: 'withheld_implausible', detail: 'holiday?' } },
      ),
    ]);

    expect(grid.rows.find((r) => r.displayName === 'Bilal')?.cells).toEqual([
      'no_commit',
      'withheld',
    ]);
    expect(grid.rows.find((r) => r.displayName === 'Asha')?.cells).toEqual([
      'committed',
      'withheld',
    ]);
    expect(grid.days[1]).toMatchObject({
      status: 'withheld',
      withheld: { outcome: 'withheld_implausible' },
    });
  });

  it('greys incomplete data', () => {
    const grid = buildCommitGrid('2026-11-30', '2026-11-30', [
      detection('2026-11-30', { incomplete: [asha] }),
    ]);
    expect(grid.rows[0].cells).toEqual(['incomplete']);
  });

  it('never lists unresolved or suppressed people, and counts unresolved per day', () => {
    const grid = buildCommitGrid('2026-11-23', '2026-11-23', [
      detection('2026-11-23', {
        active: [asha],
        suppressed: [bilal],
        unresolved: [{ developer: 'gh:ghost', addedAs: 'ghost' }],
      }),
    ]);

    expect(grid.rows.map((r) => r.developer)).toEqual(['gh:asha']);
    expect(grid.days[0].unresolvedCount).toBe(1);
  });

  it('marks someone missing from one day as not evaluated, not red', () => {
    const grid = buildCommitGrid('2026-11-23', '2026-11-24', [
      detection('2026-11-23', { active: [asha] }),
      detection('2026-11-24', { active: [] }),
    ]);
    expect(grid.rows[0].cells).toEqual(['committed', 'not_evaluated']);
  });
});

describe('renderCommitWorkbook', () => {
  it('writes the window, the weekday count, the rule, the grid and coloured cells', async () => {
    const grid = buildCommitGrid('2026-11-20', '2026-11-23', [
      detection('2026-11-20', { active: [asha], flagged: [bilal] }),
      detection(
        '2026-11-23',
        { active: [asha, bilal] },
        { unattributedCommits: 2 },
      ),
    ]);

    const buffer = await renderCommitWorkbook(
      grid,
      new Date('2026-11-30T04:00:00.000Z'),
    );
    const workbook = new Workbook();
    // exceljs types its own Buffer; Node 22's generic Buffer is the same bytes.
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Daily commits');
    const text: string[][] = [];
    sheet?.eachRow((row) => {
      text.push((row.values as unknown[]).slice(1).map((v) => String(v ?? '')));
    });

    expect(text[0][0]).toBe('Commit check-in — Fri 20 Nov to Mon 23 Nov (IST)');
    expect(text[1][0]).toBe(
      '2 weekdays in this window; weekends are not included.',
    );
    expect(text.some((r) => r[0] === `Rule: ${DIGEST_RULE_TEXT}`)).toBe(true);
    const header = text.findIndex((r) => r[0] === 'Developer');
    expect(text[header]).toEqual(['Developer', 'Fri 20 Nov', 'Mon 23 Nov']);
    expect(text[header + 1]).toEqual(['Asha', 'Committed', 'Committed']);
    expect(text[header + 2]).toEqual(['Bilal', 'No commit', 'Committed']);
    expect(
      text.some((r) => r[1]?.includes('2 commits could not be attributed')),
    ).toBe(true);

    // eachRow skips blank rows, so find Bilal's row by name, not by offset.
    let bilalCell: import('exceljs').Cell | undefined;
    sheet?.eachRow((row) => {
      if (row.getCell(1).value === 'Bilal') bilalCell = row.getCell(2);
    });
    expect(
      (bilalCell?.fill as { fgColor?: { argb?: string } }).fgColor?.argb,
    ).toBe('FFFFC7CE');
  });
});
