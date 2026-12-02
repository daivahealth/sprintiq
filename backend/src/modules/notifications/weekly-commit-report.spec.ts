import { Workbook } from 'exceljs';
import { DIGEST_RULE_TEXT } from '../../common/digest-rule';
import type {
  DigestDetection,
  NamedDeveloper,
} from '../../metrics/no-commit-detection.service';
import {
  buildWeeklyGrid,
  dayHeading,
  isMonday,
  lastCompletedWeekStart,
  renderWeeklyWorkbook,
  weekdayKeys,
} from './weekly-commit-report';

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

describe('week helpers', () => {
  it('lists Mon–Fri from a Monday', () => {
    expect(weekdayKeys('2026-11-23')).toEqual([
      '2026-11-23',
      '2026-11-24',
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
    ]);
  });

  it('crosses a month boundary', () => {
    expect(weekdayKeys('2026-11-30')).toEqual([
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
    ]);
  });

  it.each([
    ['2026-12-02', '2026-11-23'], // Wednesday: this week is unfinished
    ['2026-11-30', '2026-11-23'], // Monday
    ['2026-11-27', '2026-11-16'], // Friday itself has not finished
    ['2026-11-28', '2026-11-23'], // Saturday: the week just ended
    ['2026-11-29', '2026-11-23'], // Sunday
  ])('on %s the last finished week starts %s', (today, monday) => {
    expect(lastCompletedWeekStart(today)).toBe(monday);
  });

  it('knows a Monday', () => {
    expect(isMonday('2026-11-23')).toBe(true);
    expect(isMonday('2026-11-24')).toBe(false);
  });

  it('formats a day heading', () => {
    expect(dayHeading('2026-11-23')).toBe('Mon 23 Nov');
  });
});

describe('buildWeeklyGrid', () => {
  it('marks committed green, named red, and lists people A–Z', () => {
    const grid = buildWeeklyGrid('2026-11-23', [
      {
        day: '2026-11-23',
        detection: detection('2026-11-23', {
          active: [chen, asha],
          flagged: [bilal],
        }),
      },
      {
        day: '2026-11-24',
        detection: detection('2026-11-24', {
          active: [bilal],
          flagged: [asha, chen],
        }),
      },
    ]);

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
    const grid = buildWeeklyGrid('2026-11-23', [
      {
        day: '2026-11-23',
        detection: detection('2026-11-23', {
          active: [asha],
          flagged: [bilal],
        }),
      },
      {
        day: '2026-11-24',
        // Gate 4: flagged already emptied, active survives.
        detection: detection(
          '2026-11-24',
          { active: [asha] },
          {
            withhold: {
              outcome: 'withheld_implausible',
              detail: 'holiday?',
            },
          },
        ),
      },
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

  it('greys unfinished days and incomplete data', () => {
    const grid = buildWeeklyGrid('2026-11-30', [
      {
        day: '2026-11-30',
        detection: detection('2026-11-30', { incomplete: [asha] }),
      },
      { day: '2026-12-01', detection: null },
    ]);

    expect(grid.rows[0].cells).toEqual(['incomplete', 'not_yet']);
    expect(grid.days[1].status).toBe('pending');
  });

  it('never lists unresolved or suppressed people, and counts unresolved per day', () => {
    const grid = buildWeeklyGrid('2026-11-23', [
      {
        day: '2026-11-23',
        detection: detection('2026-11-23', {
          active: [asha],
          suppressed: [bilal],
          unresolved: [{ developer: 'gh:ghost', addedAs: 'ghost' }],
        }),
      },
    ]);

    expect(grid.rows.map((r) => r.developer)).toEqual(['gh:asha']);
    expect(grid.days[0].unresolvedCount).toBe(1);
  });

  it('marks someone missing from one day as not evaluated, not red', () => {
    const grid = buildWeeklyGrid('2026-11-23', [
      {
        day: '2026-11-23',
        detection: detection('2026-11-23', { active: [asha] }),
      },
      { day: '2026-11-24', detection: detection('2026-11-24', { active: [] }) },
    ]);

    expect(grid.rows[0].cells).toEqual(['committed', 'not_evaluated']);
  });
});

describe('renderWeeklyWorkbook', () => {
  it('writes a readable sheet with the rule, the grid and coloured cells', async () => {
    const grid = buildWeeklyGrid('2026-11-23', [
      {
        day: '2026-11-23',
        detection: detection(
          '2026-11-23',
          { active: [asha], flagged: [bilal] },
          { unattributedCommits: 2 },
        ),
      },
    ]);

    const buffer = await renderWeeklyWorkbook(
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

    expect(text.some((r) => r[0] === `Rule: ${DIGEST_RULE_TEXT}`)).toBe(true);
    const header = text.findIndex((r) => r[0] === 'Developer');
    expect(text[header]).toEqual(['Developer', 'Mon 23 Nov']);
    expect(text[header + 1]).toEqual(['Asha', 'Committed']);
    expect(text[header + 2]).toEqual(['Bilal', 'No commit']);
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
