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
  roster: { listed: 3, shown: 3, gaps: 0, notInvolved: 0, suppressed: 0 },
  transitionsUncounted: 0,
  ...over,
});

const POPULATION =
  'Showing the people on the Sprint Health people list who were assigned to, or changed the status of, at least one ticket in the selected projects this sprint.';

describe('checkInNotes', () => {
  it('says nothing for the everyone-who-moved fallback', () => {
    expect(checkInNotes(view({ population: 'everyone', roster: null }))).toEqual([]);
  });

  it('names the population, and only the disclosures that apply', () => {
    expect(checkInNotes(view({}))).toEqual([POPULATION]);
  });

  it('discloses people not involved, gaps, suppressed people and changes by people not shown', () => {
    expect(
      checkInNotes(
        view({
          roster: { listed: 6, shown: 3, gaps: 1, notInvolved: 1, suppressed: 1 },
          transitionsUncounted: 2,
        }),
      ),
    ).toEqual([
      POPULATION,
      '1 person on the list had no ticket in the selected projects this sprint, so is not shown.',
      '1 person on the list has no settled Jira account, so can’t be matched to a ticket and is not shown.',
      '1 person on the list is not shown (bots, admin exclusions or Watchlist exclusions).',
      '2 sub-task status changes on these days were made by people not shown.',
    ]);
  });

  it('agrees in number for several of each', () => {
    const notes = checkInNotes(
      view({
        roster: { listed: 13, shown: 5, gaps: 2, notInvolved: 4, suppressed: 2 },
        transitionsUncounted: 1,
      }),
    );
    expect(notes.slice(1)).toEqual([
      '4 people on the list had no ticket in the selected projects this sprint, so are not shown.',
      '2 people on the list have no settled Jira account, so can’t be matched to a ticket and are not shown.',
      '2 people on the list are not shown (bots, admin exclusions or Watchlist exclusions).',
      '1 sub-task status change on these days was made by people not shown.',
    ]);
  });
});
