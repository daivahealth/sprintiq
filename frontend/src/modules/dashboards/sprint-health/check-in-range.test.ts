import { describe, expect, it } from 'vitest';
import { dayHeader, sprintDaySpan } from './check-in-range';

const sprint = { from: '2026-12-06', to: '2026-12-19' };

describe('sprintDaySpan', () => {
  it('numbers the visible days that are inside the range', () => {
    const days = ['2026-12-13', '2026-12-14', '2026-12-19'];
    expect(sprintDaySpan(days, sprint, sprint.from)).toBe('8–14');
  });

  it('leaves out visible days before the sprint and outside the range', () => {
    const days = ['2026-12-06', '2026-12-09', '2026-12-12'];
    expect(sprintDaySpan(days, { from: '2026-12-09', to: '2026-12-22' }, '2026-12-09')).toBe('1–4');
    expect(sprintDaySpan(days, { from: '2026-12-09', to: '2026-12-09' }, '2026-12-06')).toBe('4');
  });
});

describe('dayHeader', () => {
  it('names the weekday and the date with its month', () => {
    expect(dayHeader('2026-11-29')).toEqual({ weekday: 'Sun', date: 'Nov 29' });
    expect(dayHeader('2026-12-05')).toEqual({ weekday: 'Sat', date: 'Dec 5' });
  });
});
