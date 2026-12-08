import { describe, expect, it } from 'vitest';
import type { EffortsView } from '../useInsights';
import {
  effortsDisclosures,
  effortsExportFallbackFilename,
  effortsExportUrl,
  formatLogged,
  matchLabel,
} from './efforts-format';

describe('formatLogged', () => {
  it('formats hours and minutes', () => {
    expect(formatLogged(0)).toBe('0');
    expect(formatLogged(20)).toBe('<1m');
    expect(formatLogged(45 * 60)).toBe('45m');
    expect(formatLogged(8 * 3600)).toBe('8h');
    expect(formatLogged(2.5 * 3600)).toBe('2h 30m');
  });
});

function view(overrides: Partial<EffortsView> = {}): EffortsView {
  return {
    days: [],
    rows: [],
    sprintFrom: null,
    sprintTo: null,
    rule: 'r',
    roster: { listed: 0, shown: 0, gaps: 0, suppressed: 0 },
    disclosures: {
      itemsInScope: 0,
      itemsWithoutWorklogSnapshot: 0,
      worklogsUncounted: 0,
    },
    computedAt: '',
    ...overrides,
  };
}

describe('effortsDisclosures', () => {
  it('says nothing when nothing applies', () => {
    expect(effortsDisclosures(view())).toEqual([]);
  });

  it('states each reason a figure could understate', () => {
    const lines = effortsDisclosures(
      view({
        roster: { listed: 78, shown: 77, gaps: 3, suppressed: 1 },
        disclosures: {
          itemsInScope: 40,
          itemsWithoutWorklogSnapshot: 6,
          worklogsUncounted: 3,
        },
      }),
    );
    expect(lines).toEqual([
      '3 of 77 people have no settled Jira account and show no figures — see the People tab.',
      '1 person on the list is not shown (bots, admin exclusions or Watchlist exclusions).',
      'Worklogs not yet collected for 6 of 40 sprint items — hours may be understated until the backfill catches up.',
      '3 worklogs in this range are not counted in any row — by people not on the list, or listed people whose Jira account is not settled.',
    ]);
  });
});

describe('matchLabel', () => {
  it('gives figures only to matched and pinned entries', () => {
    expect(matchLabel('matched').gap).toBeNull();
    expect(matchLabel('pinned').gap).toBeNull();
    for (const status of [
      'unmatched',
      'ambiguous',
      'conflict',
      'pin_missing',
    ] as const) {
      expect(matchLabel(status).gap).toMatch(/People tab/);
    }
  });
});

describe('effortsExportUrl', () => {
  it('asks for the whole sprint — no range — with the sprint encoded', () => {
    expect(effortsExportUrl('42')).toBe(
      '/api/dashboards/sprint-health/efforts/export?sprint=42',
    );
    expect(effortsExportUrl('a&b')).toBe(
      '/api/dashboards/sprint-health/efforts/export?sprint=a%26b',
    );
  });

  it('falls back to a safe filename', () => {
    expect(effortsExportFallbackFilename('42')).toBe('sprint-efforts-42.csv');
    expect(effortsExportFallbackFilename('a"b')).toBe('sprint-efforts-a_b.csv');
  });
});
