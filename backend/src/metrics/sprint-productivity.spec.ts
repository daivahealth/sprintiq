import { median, rateAgainstMedian } from './sprint-productivity';

describe('rateAgainstMedian', () => {
  // The product spec's own acceptance check.
  it.each([
    [2450, 'high'],
    [640, 'medium'],
    [90, 'low'],
  ])('rates %i lines %s against a median of 1,205', (additions, expected) => {
    expect(rateAgainstMedian(additions, 1205)).toBe(expected);
  });

  it.each([
    [125, 'high'],
    [124, 'medium'],
    [40, 'medium'],
    [39, 'low'],
  ])('puts %i lines in %s at the edges of the bands', (additions, expected) => {
    expect(rateAgainstMedian(additions, 100)).toBe(expected);
  });

  it('gives no rating without a usable median', () => {
    expect(rateAgainstMedian(500, 0)).toBeNull();
    expect(rateAgainstMedian(500, null)).toBeNull();
  });
});

describe('median', () => {
  it('takes the middle value, or the mean of the middle two', () => {
    expect(median([2450, 90, 1205])).toBe(1205);
    expect(median([100, 400, 200, 300])).toBe(250);
    expect(median([])).toBeNull();
  });
});
