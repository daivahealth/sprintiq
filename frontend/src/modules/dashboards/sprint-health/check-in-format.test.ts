import { describe, expect, it } from 'vitest';
import type { CheckInsView } from '../useInsights';
import { checkInNotes } from './check-in-format';

const view = (over: Partial<CheckInsView>): CheckInsView => ({
  days: [{ date: '2026-12-01', counted: true }],
  rows: [],
  from: '2026-12-01',
  to: '2026-12-31',
  page: 1,
  pageCount: 5,
  sprintFrom: '2026-12-01',
  sprintTo: '2026-12-31',
  population: 'people_list',
  roster: { listed: 3, shown: 3, gaps: 0, suppressed: 0 },
  transitionsUncounted: 0,
  ...over,
});

describe('checkInNotes', () => {
  it('says nothing for the everyone-who-moved fallback', () => {
    expect(checkInNotes(view({ population: 'everyone', roster: null }))).toEqual([]);
  });

  it('names the population, and only the disclosures that apply', () => {
    expect(checkInNotes(view({}))).toEqual([
      'Showing the people on the Sprint Health people list.',
    ]);
  });

  it('discloses gaps, suppressed people and changes by people not shown', () => {
    expect(
      checkInNotes(
        view({
          roster: { listed: 4, shown: 3, gaps: 1, suppressed: 1 },
          transitionsUncounted: 2,
        }),
      ),
    ).toEqual([
      'Showing the people on the Sprint Health people list.',
      '1 of 3 listed people has no settled Jira account, so that row shows no counts.',
      '1 person on the list is not shown (bots, admin exclusions or Watchlist exclusions).',
      '2 sub-task status changes on these days were made by people not shown.',
    ]);
  });

  it('agrees in number for several of each', () => {
    const notes = checkInNotes(
      view({ roster: { listed: 9, shown: 7, gaps: 2, suppressed: 2 }, transitionsUncounted: 1 }),
    );
    expect(notes.slice(1)).toEqual([
      '2 of 7 listed people have no settled Jira account, so those rows show no counts.',
      '2 people on the list are not shown (bots, admin exclusions or Watchlist exclusions).',
      '1 sub-task status change on these days was made by people not shown.',
    ]);
  });
});
