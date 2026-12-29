import { describe, expect, it } from 'vitest';
import type { ProductivityView } from '../useInsights';
import { productivityNotes } from './productivity-format';

function view(overrides: Partial<ProductivityView> = {}): ProductivityView {
  return {
    rows: [],
    highest: { additions: 2450 },
    lowest: { additions: 90 },
    medianAdditions: 1205,
    gradeRule: 'r',
    commitsWithUnknownMergeStatus: 0,
    commitsWithoutLineChanges: 0,
    ...overrides,
  };
}

describe('productivityNotes', () => {
  it('states the median and nothing else when the data is complete', () => {
    expect(productivityNotes(view())).toEqual(['Team median: 1,205 lines added.']);
  });

  it('says why nobody is rated', () => {
    expect(productivityNotes(view({ medianAdditions: null }))).toEqual([
      'Nobody is rated: fewer than three developers have commits linked to this sprint.',
    ]);
    expect(productivityNotes(view({ medianAdditions: 0 }))).toEqual([
      'Nobody is rated: the team median is zero lines added.',
    ]);
  });

  it('uses the singular for one unchecked commit', () => {
    expect(productivityNotes(view({ commitsWithUnknownMergeStatus: 1 }))[1]).toBe(
      '1 commit could not be checked for being a merge, so its lines may be counted twice.',
    );
  });

  it('discloses commits whose lines may be wrong', () => {
    expect(
      productivityNotes(
        view({ commitsWithUnknownMergeStatus: 12, commitsWithoutLineChanges: 1 }),
      ).slice(1),
    ).toEqual([
      '12 commits could not be checked for being merges, so their lines may be counted twice.',
      '1 commit has no line changes recorded.',
    ]);
  });
});
