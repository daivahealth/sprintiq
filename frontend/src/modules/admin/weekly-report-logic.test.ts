import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { attachmentFilename } from '../../lib/api/client';
import { WeeklyCommitReportPanelView } from './WeeklyCommitReportPanel';
import { defaultWeek, fallbackFilename, mondayOf, weekOptions } from './weekly-report-logic';

describe('weekOptions', () => {
  it('on a Wednesday lists this week as in progress and defaults to last week', () => {
    const options = weekOptions('2026-12-02', 3);
    expect(options).toEqual([
      { weekStart: '2026-11-30', label: '30 Nov – 4 Dec (in progress)', inProgress: true },
      { weekStart: '2026-11-23', label: '23 Nov – 27 Nov', inProgress: false },
      { weekStart: '2026-11-16', label: '16 Nov – 20 Nov', inProgress: false },
    ]);
    expect(defaultWeek(options)).toBe('2026-11-23');
  });

  it('on a Saturday the week just ended is finished and the default', () => {
    const options = weekOptions('2026-11-28', 2);
    expect(options[0]).toMatchObject({ weekStart: '2026-11-23', inProgress: false });
    expect(defaultWeek(options)).toBe('2026-11-23');
  });

  it('finds the Monday of a Sunday', () => {
    expect(mondayOf('2026-11-29')).toBe('2026-11-23');
  });
});

describe('filenames', () => {
  it('reads the server filename and falls back when it cannot', () => {
    expect(
      attachmentFilename('attachment; filename="weekly-commit-report-2026-11-23.xlsx"'),
    ).toBe('weekly-commit-report-2026-11-23.xlsx');
    expect(attachmentFilename(null)).toBeNull();
    expect(fallbackFilename('2026-11-23')).toBe('weekly-commit-report-2026-11-23.xlsx');
  });
});

describe('WeeklyCommitReportPanelView', () => {
  const base = {
    options: weekOptions('2026-12-02', 2),
    selected: '2026-11-23',
    pending: false,
    errorMessage: null,
    onSelect: () => {},
    onDownload: () => {},
  };

  it('offers the download and says how the grid is computed', () => {
    const html = renderToStaticMarkup(createElement(WeeklyCommitReportPanelView, base));
    expect(html).toContain('Weekly insights');
    expect(html).toContain('Download weekly report (.xlsx)');
    expect(html).toContain('not a ranking');
    expect(html).toContain('audit-logged');
  });

  it('shows progress and errors', () => {
    const html = renderToStaticMarkup(
      createElement(WeeklyCommitReportPanelView, {
        ...base,
        pending: true,
        errorMessage: 'weekStart must be a Monday',
      }),
    );
    expect(html).toContain('Building report…');
    expect(html).toContain('weekStart must be a Monday');
  });
});
