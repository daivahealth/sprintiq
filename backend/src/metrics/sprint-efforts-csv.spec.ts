import { EffortsView } from './sprint-efforts';
import {
  effortsCsv,
  effortsCsvDisclosures,
  effortsCsvFilename,
} from './sprint-efforts-csv';

/**
 * The CSV leaves the page behind, so ADR-0014's conditions have to travel in
 * the file itself: A–Z order untouched, no totals, gaps never zeros, the rule
 * and disclosures written in. Each is pinned here.
 */
function view(overrides: Partial<EffortsView> = {}): EffortsView {
  return {
    days: ['2026-12-01', '2026-12-02'],
    rows: [
      {
        id: 'p1',
        displayName: 'ASHA RAO',
        status: 'matched',
        effortSeconds: [9000, 0],
      },
      {
        id: 'p2',
        displayName: 'BALA IYER',
        status: 'ambiguous',
        effortSeconds: null,
      },
      {
        id: 'p3',
        displayName: 'CHITRA, K',
        status: 'pinned',
        effortSeconds: [1800, 3600],
      },
    ],
    sprintFrom: '2026-12-01',
    sprintTo: '2026-12-02',
    sprintName: 'Dec Sprint',
    rule: 'Hours are Jira worklogs, "A–Z", never ranked.',
    roster: { listed: 4, shown: 3, gaps: 1, suppressed: 1 },
    disclosures: { itemsWithoutWorklogSnapshot: 2 },
    ...overrides,
  };
}

const ctx = {
  sprintName: 'Dec Sprint',
  sprintExternalId: '42',
  generatedAt: '2026-12-08T10:00:00.000Z',
};

function lines(csv: string): string[] {
  return csv.replace(/^﻿/, '').split('\r\n');
}

describe('effortsCsv', () => {
  it('starts with a BOM and uses CRLF line endings', () => {
    const csv = effortsCsv(view(), ctx);
    expect(csv.startsWith('﻿')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv.replace(/\r\n/g, '')).not.toMatch(/\n/);
  });

  it('writes the header, then the rows in the view’s own order, in decimal hours', () => {
    const [header, a, b, c] = lines(effortsCsv(view(), ctx));
    expect(header).toBe('Person,Jira match,2026-12-01,2026-12-02,Note');
    expect(a).toBe('ASHA RAO,Matched by name,2.5,0,');
    // A gap: empty day cells and the reason — never zeros.
    expect(b).toBe(
      'BALA IYER,Several Jira accounts,,,More than one Jira account has this name — pin the right one on the People tab.',
    );
    // A comma in a name is quoted, not split.
    expect(c).toBe('"CHITRA, K",Pinned,0.5,1,');
  });

  it('has no totals — no total column and no total row', () => {
    const csv = effortsCsv(view(), ctx);
    expect(csv).not.toMatch(/total/i);
    const [header] = lines(csv);
    expect(header.split(',')).toHaveLength(2 + 2 + 1);
  });

  it('writes the sprint, range, unit, rule, applicable disclosures and time below the table', () => {
    const all = lines(effortsCsv(view(), ctx));
    const blank = all.indexOf('');
    expect(blank).toBe(4);
    const notes = all.slice(blank + 1);
    expect(notes[0]).toBe('Sprint,Dec Sprint (42)');
    expect(notes[1]).toBe('Range,2026-12-01 to 2026-12-02 (IST days)');
    expect(notes[2]).toMatch(/^Unit,/);
    // The rule ships with the figures; its quotes are escaped.
    expect(notes[3]).toBe(
      'Rule,"Hours are Jira worklogs, ""A–Z"", never ranked."',
    );
    expect(notes.filter((l) => l.startsWith('Note,'))).toEqual([
      'Note,1 of 3 listed people have no settled Jira account and no figures — see the People tab.',
      'Note,"1 person on the list is not shown (bots, admin exclusions or Watchlist exclusions)."',
      'Note,Worklogs not yet collected for 2 Jira items — hours may be understated until the backfill catches up.',
    ]);
    expect(notes[notes.length - 2]).toBe('Generated,2026-12-08T10:00:00.000Z');
    expect(notes[notes.length - 1]).toBe('');
  });

  it('neutralises a name a spreadsheet would run as a formula', () => {
    const csv = effortsCsv(
      view({
        rows: [
          {
            id: 'x',
            displayName: '=HYPERLINK("http://evil","x")',
            status: 'matched',
            effortSeconds: [0, 0],
          },
          {
            id: 'y',
            displayName: '-1+2',
            status: 'matched',
            effortSeconds: [0, 0],
          },
        ],
      }),
      ctx,
    );
    const [, x, y] = lines(csv);
    expect(x.startsWith(`"'=HYPERLINK(""http://evil""`)).toBe(true);
    expect(y.startsWith("'-1+2,")).toBe(true);
  });

  it('still writes a header and the rule when nobody can be shown', () => {
    const all = lines(
      effortsCsv(
        view({
          rows: [],
          roster: { listed: 0, shown: 0, gaps: 0, suppressed: 0 },
          disclosures: { itemsWithoutWorklogSnapshot: 0 },
        }),
        { ...ctx, sprintName: null },
      ),
    );
    expect(all[0]).toBe('Person,Jira match,2026-12-01,2026-12-02,Note');
    expect(all[1]).toBe('');
    expect(all).toContain('Sprint,42');
    expect(all.some((l) => l.startsWith('Rule,'))).toBe(true);
    expect(all.some((l) => l.startsWith('Note,'))).toBe(false);
  });
});

describe('effortsCsvDisclosures', () => {
  it('states only the disclosures that apply', () => {
    expect(
      effortsCsvDisclosures(
        view({
          roster: { listed: 1, shown: 1, gaps: 0, suppressed: 0 },
          disclosures: { itemsWithoutWorklogSnapshot: 1 },
        }),
      ),
    ).toEqual([
      'Worklogs not yet collected for 1 Jira item — hours may be understated until the backfill catches up.',
    ]);
  });
});

describe('effortsCsvFilename', () => {
  it('names the sprint and the range, safe for a header and a filesystem', () => {
    expect(effortsCsvFilename('42', ['2026-12-01', '2026-12-05'])).toBe(
      'sprint-efforts-42-2026-12-01_to_2026-12-05.csv',
    );
    expect(effortsCsvFilename('a"b/c', [])).toBe('sprint-efforts-a_b_c.csv');
  });
});
