import {
  commitBranchKey,
  commitKey,
  commitRef,
  isLegacyRepoId,
  legacyRepoId,
  parsePrRef,
  prIdempotencyKey,
  prRef,
} from './github-repo-ref';

describe('github-repo-ref', () => {
  it('builds refs and keys from the repo id, never the name', () => {
    expect(prRef('1446771523', '1')).toBe('1446771523#1');
    expect(commitRef('1446771523', 'abc')).toBe('1446771523@abc');
    expect(prIdempotencyKey('1446771523', '1', 'code.pr.opened')).toBe(
      'github:1446771523:pr:1:code.pr.opened',
    );
    expect(commitKey('1446771523', 'abc')).toBe('github:1446771523:commit:abc');
    expect(commitBranchKey('1446771523', 'feat/x', 'abc')).toBe(
      'github:1446771523:branch:feat/x:commit:abc',
    );
  });

  it('keeps a deleted repo and its same-name recreation apart', () => {
    expect(prRef('1359746320', '1')).not.toBe(prRef('1446771523', '1'));
  });

  it('parses a PR ref, splitting on the last #', () => {
    expect(parsePrRef('1446771523#12')).toEqual({
      repoId: '1446771523',
      externalNumber: '12',
    });
    expect(parsePrRef('legacy:acme/a#b#7')).toEqual({
      repoId: 'legacy:acme/a#b',
      externalNumber: '7',
    });
    expect(parsePrRef('no-hash')).toBeNull();
    expect(parsePrRef('123#')).toBeNull();
  });

  it('marks unresolvable repos explicitly', () => {
    expect(legacyRepoId('athmahealth/aprm-app')).toBe(
      'legacy:athmahealth/aprm-app',
    );
    expect(isLegacyRepoId('legacy:athmahealth/aprm-app')).toBe(true);
    expect(isLegacyRepoId('1446771523')).toBe(false);
  });
});
