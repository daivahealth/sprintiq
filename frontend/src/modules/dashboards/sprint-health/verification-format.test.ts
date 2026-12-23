import { describe, expect, it } from 'vitest';
import {
  CATEGORY_LABEL,
  CATEGORY_ORDER,
  codeLabel,
  formatDelta,
  formatDiffs,
  shortRef,
  sourceLink,
} from './verification-format';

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
