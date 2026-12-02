import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { attachmentFilename } from '../../lib/api/client';
import { CommitReportPanelView } from './CommitReportPanel';
import {
  commitReportUrl,
  defaultWindow,
  fallbackFilename,
  syncNotice,
  weekdayCount,
  windowLength,
  windowProblem,
  type CommitReportBounds,
} from './commit-report-logic';

// As of Wed 2 Dec 2026: the floor is 17 Nov, the last finished day is Tue 1 Dec.
const BOUNDS: CommitReportBounds = { earliestDay: '2026-11-17', latestDay: '2026-12-01', maxDays: 31, syncGaps: [] };

describe('window helpers', () => {
  it('counts weekdays and leaves weekends out', () => {
    expect(weekdayCount('2026-11-20', '2026-11-24')).toBe(3);
    expect(weekdayCount('2026-11-28', '2026-11-29')).toBe(0);
  });

  it('counts window length with both ends', () => {
    expect(windowLength('2026-11-17', '2026-12-17')).toBe(31);
  });
});

describe('defaultWindow', () => {
  it('opens on the last finished Mon–Fri week', () => {
    expect(defaultWindow(BOUNDS)).toEqual({ from: '2026-11-23', to: '2026-11-27' });
  });

  it('clips to the floor', () => {
    expect(defaultWindow({ ...BOUNDS, earliestDay: '2026-11-25' })).toEqual({
      from: '2026-11-25',
      to: '2026-11-27',
    });
  });

  it('falls back to the last finished day when the floor is after the last full week', () => {
    expect(defaultWindow({ ...BOUNDS, earliestDay: '2026-11-30' })).toEqual({
      from: '2026-11-30',
      to: '2026-12-01',
    });
  });

  it('on a Saturday opens on the week just ended', () => {
    expect(defaultWindow({ earliestDay: null, latestDay: '2026-11-27', maxDays: 31, syncGaps: [] })).toEqual({
      from: '2026-11-23',
      to: '2026-11-27',
    });
  });
});

describe('windowProblem', () => {
  it('accepts a window inside the bounds', () => {
    expect(windowProblem({ from: '2026-11-17', to: '2026-12-01' }, BOUNDS)).toBeNull();
  });

  it.each([
    [{ from: '', to: '2026-11-27' }, 'Choose both'],
    [{ from: '2026-11-27', to: '2026-11-23' }, 'on or before To'],
    [{ from: '2026-11-16', to: '2026-11-20' }, "can't be before 2026-11-17"],
    [{ from: '2026-11-30', to: '2026-12-02' }, "can't be after 2026-12-01"],
    [{ from: '2026-11-28', to: '2026-11-29' }, 'no weekdays'],
  ])('refuses %o', (range, message) => {
    expect(windowProblem(range, BOUNDS)).toContain(message);
  });

  it('refuses a window longer than the cap', () => {
    expect(windowProblem({ from: '2026-10-01', to: '2026-11-01' }, { ...BOUNDS, earliestDay: null })).toContain(
      'at most 31 days',
    );
  });
});

describe('urls and filenames', () => {
  it('builds the request and reads the server filename, with a fallback', () => {
    const range = { from: '2026-11-17', to: '2026-11-27' };
    expect(commitReportUrl(range)).toBe(
      '/api/admin/notifications/no-commit-digest/commit-report?from=2026-11-17&to=2026-11-27',
    );
    expect(attachmentFilename('attachment; filename="commit-report-2026-11-17_to_2026-11-27.xlsx"')).toBe(
      'commit-report-2026-11-17_to_2026-11-27.xlsx',
    );
    expect(attachmentFilename(null)).toBeNull();
    expect(fallbackFilename(range)).toBe('commit-report-2026-11-17_to_2026-11-27.xlsx');
  });
});

describe('CommitReportPanelView', () => {
  const base = {
    bounds: BOUNDS,
    boundsError: null,
    range: { from: '2026-11-23', to: '2026-11-27' },
    pending: false,
    errorMessage: null,
    onChange: () => {},
    onDownload: () => {},
  };
  const render = (props = {}) => renderToStaticMarkup(createElement(CommitReportPanelView, { ...base, ...props }));

  it('offers From and To pickers bounded by the floor and the last finished day', () => {
    const html = render();
    expect(html).toContain('Commit check-in report');
    expect(html).toContain('aria-label="From"');
    expect(html).toContain('min="2026-11-17"');
    expect(html).toContain('max="2026-12-01"');
    expect(html).toContain('5 weekdays in this window.');
    expect(html).toContain('Download report (.xlsx)');
    expect(html).toContain('not a ranking');
    expect(html).toContain('audit-logged');
    expect(html).not.toContain('Week');
  });

  it('says why a window is refused and disables the download', () => {
    const html = render({ range: { from: '2026-11-28', to: '2026-11-29' } });
    expect(html).toContain('no weekdays');
    expect(html).toMatch(/<button[^>]*\sdisabled=""/);
  });

  it('shows progress and server errors', () => {
    const html = render({ pending: true, errorMessage: 'the window can be at most 31 days' });
    expect(html).toContain('Building report…');
    expect(html).toContain('the window can be at most 31 days');
  });

  it('shows no sync warning when nothing would be withheld for it', () => {
    expect(render()).not.toContain('still catching up');
  });

  it('warns before download while the sync is behind, listing the first gaps, and still allows the download', () => {
    const html = render({
      bounds: { ...BOUNDS, syncGaps: ['3 unfinished range(s): acme/ehr@main', 'b', 'c', 'd', 'e'] },
    });
    expect(html).toContain('GitHub sync is still catching up');
    expect(html).toContain('3 unfinished range(s): acme/ehr@main');
    expect(html).toContain('and 2 more');
    expect(html).not.toMatch(/<button[^>]*\sdisabled=""/);
  });
});

describe('syncNotice', () => {
  it('is null with no gaps and caps the list otherwise', () => {
    expect(syncNotice(BOUNDS)).toBeNull();
    expect(syncNotice({ ...BOUNDS, syncGaps: ['a', 'b'] })).toEqual({ gaps: ['a', 'b'], more: 0 });
    expect(syncNotice({ ...BOUNDS, syncGaps: ['a', 'b', 'c', 'd'] })).toEqual({ gaps: ['a', 'b', 'c'], more: 1 });
  });
});
