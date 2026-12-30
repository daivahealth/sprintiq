import { describe, expect, it } from 'vitest';
import {
  CATEGORY_LABEL,
  CATEGORY_ORDER,
  codeLabel,
  formatDelta,
  formatDiffs,
  shortRef,
  sourceLink,
  verifyControl,
} from './verification-format';
import type { RunStatus } from './verification-api';

const SHA = 'abcdef1234567890abcdef1234567890abcdef12';

describe('verification-format', () => {
  it('formats a delta, and a dash when it is not judged', () => {
    expect(formatDelta({ delta: 3 })).toBe('+3');
    expect(formatDelta({ delta: -2 })).toBe('−2');
    expect(formatDelta({ delta: 0 })).toBe('0');
    expect(formatDelta({ delta: null })).toBe('—');
  });

  it('links every record kind to its source', () => {
    expect(sourceLink({ kind: 'commit', ref: `acme/api@${SHA}` })).toBe(
      `https://github.com/acme/api/commit/${SHA}`,
    );
    expect(sourceLink({ kind: 'pull_request', ref: 'acme/api#12' })).toBe(
      'https://github.com/acme/api/pull/12',
    );
    expect(sourceLink({ kind: 'issue', ref: 'ACT-1' }, 'https://x.atlassian.net/')).toBe(
      'https://x.atlassian.net/browse/ACT-1',
    );
    expect(sourceLink({ kind: 'jira_account', ref: 'jira:abc' })).toBeNull();
  });

  it('shortens refs and never shows a Jira account id', () => {
    expect(shortRef({ kind: 'commit', ref: `acme/api@${SHA}` })).toBe('acme/api@abcdef1');
    expect(shortRef({ kind: 'jira_account', ref: 'jira:5f1a' })).toBe('Jira account');
  });

  it('labels every category and falls back to the code', () => {
    for (const c of CATEGORY_ORDER) expect(CATEGORY_LABEL[c]).toBeTruthy();
    expect(codeLabel('not_collected')).toMatch(/never collected/);
    expect(codeLabel('brand_new_code')).toBe('brand_new_code');
  });

  it('spells out the values that differ', () => {
    expect(formatDiffs({ parentCount: [1, 2] })).toEqual([
      'parentCount: SprintIQ 1 · source 2',
    ]);
    expect(formatDiffs(undefined)).toEqual([]);
  });
});

describe('verifyControl', () => {
  const run = (status: RunStatus) => ({
    status,
    requestedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    startedAt: status === 'queued' ? null : new Date(Date.now() - 5 * 60_000).toISOString(),
    finishedAt: null as string | null,
  });
  const finished = (status: RunStatus) => ({ ...run(status), finishedAt: new Date().toISOString() });

  it('offers a run when there has been none', () => {
    expect(verifyControl([])).toEqual({ label: 'Verify', running: false, note: null });
  });

  it('shows a run in progress from the stored row alone, so a page change cannot reset it', () => {
    const queued = verifyControl([run('queued'), finished('match')]);
    expect(queued).toMatchObject({ label: 'Verifying…', running: true });
    expect(queued.note).toContain('Waiting to start');
    const running = verifyControl([run('running')]);
    expect(running.running).toBe(true);
    expect(running.note).toContain('You can leave this page');
  });

  it('says when the last run was, never how it went', () => {
    const notes = (['match', 'discrepancies', 'incomplete', 'failed'] as RunStatus[]).map(
      (s) => verifyControl([finished(s)]).note,
    );
    expect(new Set(notes).size).toBe(1);
    expect(notes[0]).toMatch(/^Last run /);
  });
});
