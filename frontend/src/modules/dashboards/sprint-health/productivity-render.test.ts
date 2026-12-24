import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ProductivityView } from '../useInsights';
import { ProductivityPanel } from './ProductivityPanel';

const VIEW: ProductivityView = {
  rows: null,
  highest: { additions: 2450 },
  lowest: { additions: 90 },
  medianAdditions: 1205,
  gradeRule: 'The displayed rule.',
  commitsWithUnknownMergeStatus: 0,
  commitsWithoutLineChanges: 0,
};

function render(view: ProductivityView): string {
  const client = new QueryClient();
  // Signed out in this test, so the hook's admin flag is false; what is drawn
  // depends only on the rows the server sent.
  client.setQueryData(['sprint-productivity', '42', 'ACT', false], view);
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ProductivityPanel, { sprint: '42', projects: ['ACT'] }),
    ),
  );
}

describe('ProductivityPanel', () => {
  it('shows the cards and the rule, but no table, when the rows are withheld', () => {
    const html = render(VIEW);
    expect(html).toContain('2,450 LOC added');
    expect(html).toContain('90 LOC added');
    expect(html).toContain('The displayed rule.');
    expect(html).toContain('visible to admins only');
    expect(html).not.toContain('<table');
  });

  it('shows the rated table, with a dash for a developer who is not rated', () => {
    const base = {
      deletions: 0,
      ticketsWorked: 1,
      prsRaised: 0,
      prsReviewed: 4,
    };
    const html = render({
      ...VIEW,
      rows: [
        { ...base, developer: 'a', displayName: 'Asha Rao', additions: 2450, commits: 3, grade: 'high' },
        { ...base, developer: 'b', displayName: 'Bala Iyer', additions: 0, commits: 0, grade: null },
      ],
    });
    expect(html).toContain('<table');
    expect(html).toContain('Asha Rao');
    expect(html).toContain('title="Not rated"');
    expect(html).toContain('The displayed rule.');
  });
});
