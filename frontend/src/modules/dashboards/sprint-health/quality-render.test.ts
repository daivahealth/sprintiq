import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { QualitySummaryView } from '../useInsights';
import { QualityCheckPanel } from './QualityCheckPanel';

const VIEW: QualitySummaryView = {
  storiesReleased: 18,
  rolledBack: 6,
  rolledBackPct: 33.3,
  storiesInUndatedReleases: 0,
  bugsByPriority: [
    { priority: 'Highest', count: 4 },
    { priority: 'High', count: 8 },
    { priority: 'Medium', count: 11 },
    { priority: 'Low', count: 6 },
    { priority: 'Lowest', count: 0 },
  ],
  bugsLogged: 29,
  highestOpen: 4,
  bugsPerStoryReleased: 1.6,
  rule: 'The displayed rule.',
};

function render(over: Partial<QualitySummaryView> = {}): string {
  const client = new QueryClient();
  client.setQueryData(['sprint-quality', '42', 'ACT'], { ...VIEW, ...over });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(QualityCheckPanel, { sprint: '42', projects: ['ACT'] }),
    ),
  );
}

describe('QualityCheckPanel', () => {
  it('shows the release split, the ratio, the triage prompt and the rule', () => {
    const html = render();
    expect(html).toContain('12 stable · 6 rolled back / reopened (33.3%)');
    expect(html).toContain('1.6 bugs logged per story released (29 bugs ÷ 18 stories)');
    expect(html).toContain('4 Highest-priority bugs need triage');
    expect(html).toContain('The displayed rule.');
  });

  it('always draws the four priorities, and Lowest only when it has bugs', () => {
    const empty = VIEW.bugsByPriority.map((b) => ({ ...b, count: 0 }));
    const html = render({ bugsByPriority: empty, bugsLogged: 0, highestOpen: 0 });
    for (const name of ['Highest', 'High', 'Medium', 'Low']) {
      expect(html).toContain(`>${name}<`);
    }
    expect(html).not.toContain('>Lowest<');
    expect(html).not.toContain('triage');
    const withLowest = [...empty.slice(0, 4), { priority: 'Lowest', count: 2 }];
    expect(render({ bugsByPriority: withLowest })).toContain('>Lowest<');
  });

  it('says the ratio is not computable when nothing was released', () => {
    const html = render({
      storiesReleased: 0,
      rolledBack: 0,
      rolledBackPct: null,
      bugsPerStoryReleased: null,
      highestOpen: 0,
    });
    expect(html).toContain('No stories released');
    expect(html).not.toContain('0 stable');
  });

  it('discloses stories in released versions with no date', () => {
    expect(render()).not.toContain('no release date');
    expect(render({ storiesInUndatedReleases: 1 })).toContain(
      '1 story is in a released version with no release date',
    );
  });
});
