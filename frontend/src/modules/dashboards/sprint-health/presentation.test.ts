import { describe, expect, it } from 'vitest';
import {
  checkInBucket,
  formatDateRange,
  initials,
  messageSegments,
  priorityBand,
} from './presentation';

describe('initials', () => {
  it('takes the first and last word', () => {
    expect(initials('Rahul Kumar Sharma')).toBe('RS');
  });
  it('handles a single name and blank input', () => {
    expect(initials('rahul')).toBe('R');
    expect(initials('   ')).toBe('?');
  });
});

describe('checkInBucket', () => {
  it('never weights a zero', () => {
    expect(checkInBucket(0, 5)).toBe('zero');
    expect(checkInBucket(0, 0)).toBe('zero');
  });
  it('weights relative to the page maximum', () => {
    expect(checkInBucket(5, 5)).toBe('high');
    expect(checkInBucket(3, 5)).toBe('mid');
    expect(checkInBucket(1, 5)).toBe('low');
  });
});

describe('priorityBand', () => {
  it('maps the common Jira schemes', () => {
    expect(priorityBand('Highest')).toBe('p1');
    expect(priorityBand('Blocker')).toBe('p1');
    expect(priorityBand('High')).toBe('p2');
    expect(priorityBand('Medium')).toBe('p3');
    expect(priorityBand('Low')).toBe('p4');
  });
  it('drops an unknown name to the quietest band', () => {
    expect(priorityBand('Whenever')).toBe('p4');
  });
});

describe('formatDateRange', () => {
  it('formats a same-year range once with the year', () => {
    expect(formatDateRange('2026-08-24', '2026-08-30')).toBe('Aug 24 – Aug 30, 2026');
  });
  it('keeps both years across a year boundary', () => {
    expect(formatDateRange('2026-12-29', '2027-01-04')).toBe(
      'Dec 29, 2026 – Jan 4, 2027',
    );
  });
  it('renders a single day once', () => {
    expect(formatDateRange('2026-08-24', '2026-08-24')).toBe('Aug 24, 2026');
  });
});

describe('messageSegments', () => {
  it('marks each linked key in the first line only', () => {
    expect(messageSegments('[ACT-1] fix ACT-2 paging\n\nACT-1 body', ['ACT-1', 'ACT-2'])).toEqual([
      { text: '[', ticket: false },
      { text: 'ACT-1', ticket: true },
      { text: '] fix ', ticket: false },
      { text: 'ACT-2', ticket: true },
      { text: ' paging', ticket: false },
    ]);
  });
  it('matches whole keys, ignoring case', () => {
    expect(messageSegments('act-1 and ACT-12', ['ACT-1'])).toEqual([
      { text: 'act-1', ticket: true },
      { text: ' and ACT-12', ticket: false },
    ]);
  });
  it('returns the line unmarked when the key was found only on the branch', () => {
    expect(messageSegments('tidy imports', ['ACT-1'])).toEqual([
      { text: 'tidy imports', ticket: false },
    ]);
    expect(messageSegments('', ['ACT-1'])).toEqual([]);
  });
});
