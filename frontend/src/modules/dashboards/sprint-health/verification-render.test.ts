import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SprintVerification, SprintVerificationControls } from './SprintVerification';
import type { RunStatus, VerificationRun } from './verification-api';

const run = (status: RunStatus): VerificationRun => ({
  id: '01JTEST',
  sprintExternalId: '42',
  projects: ['ACT'],
  status,
  requestedAt: new Date().toISOString(),
  startedAt: new Date().toISOString(),
  finishedAt: null,
  asOf: null,
  definitionVersion: 'v',
  window: null,
  summary: null,
  unverified: null,
  coverage: null,
  error: null,
  itemCounts: {},
  rules: [],
});

function render(component: typeof SprintVerification, runs: VerificationRun[]): string {
  const client = new QueryClient();
  client.setQueryData(['sprint-verification-runs', '42', 'ACT'], { runs });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(component, { sprint: '42', projects: ['ACT'] }),
    ),
  );
}

describe('sprint verification on the board', () => {
  it('draws nothing for a reader who is not an admin', () => {
    // Signed out in this test, so the admin flag is false.
    expect(render(SprintVerification, [run('match')])).toBe('');
  });

  it('offers Verify, and no results, before the first run', () => {
    const html = render(SprintVerificationControls, []);
    expect(html).toContain('Verify');
    expect(html).not.toContain('View results');
  });

  it('shows a run started earlier as in progress and blocks a second one', () => {
    const html = render(SprintVerificationControls, [run('running')]);
    expect(html).toContain('Verifying…');
    expect(html).toContain('disabled=""');
  });

  it('keeps the outcome off the board until results are opened', () => {
    const html = render(SprintVerificationControls, [run('discrepancies')]);
    expect(html).toContain('View results');
    expect(html).not.toContain('Discrepancies');
  });
});
