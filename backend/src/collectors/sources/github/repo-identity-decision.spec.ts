import { buildTimeline } from './repo-timeline';
import { decideRepoPath, isGithubRateLimited } from './repo-identity-decision';

const one = buildTimeline('o/r', '7', []);
const none = buildTimeline('o/gone', null, []);
const two = buildTimeline('o/r', '9', [
  { action: 'repo.destroy', repoId: '8', at: new Date('2026-06-25T00:00:00Z') },
]);
const destroyedOnly = buildTimeline('o/aprm-app', null, [
  { action: 'repo.destroy', repoId: '5', at: new Date('2026-11-26T00:00:00Z') },
]);

describe('decideRepoPath', () => {
  it('one generation with a clean lookup and a read audit log is single', () => {
    expect(
      decideRepoPath({ timeline: one, lookup: 'ok', auditRead: true }),
    ).toEqual({ path: 'single' });
  });

  it('several generations are multi', () => {
    expect(
      decideRepoPath({ timeline: two, lookup: 'ok', auditRead: true }),
    ).toEqual({ path: 'multi' });
  });

  it('a 404 resolved by a destroy entry is single (the destroyed id)', () => {
    expect(
      decideRepoPath({
        timeline: destroyedOnly,
        lookup: 'not_found',
        auditRead: true,
      }),
    ).toEqual({ path: 'single' });
  });

  it('legacy only when a clean 404 meets a read audit log with no entries', () => {
    expect(
      decideRepoPath({ timeline: none, lookup: 'not_found', auditRead: true }),
    ).toEqual({ path: 'legacy' });
  });

  it('an unread audit log blocks even a live single-generation repo — the old generation would be missed', () => {
    const d = decideRepoPath({ timeline: one, lookup: 'ok', auditRead: false });
    expect(d.path).toBe('blocked');
  });

  it('an unread audit log never yields legacy', () => {
    expect(
      decideRepoPath({ timeline: none, lookup: 'not_found', auditRead: false })
        .path,
    ).toBe('blocked');
  });

  it.each(['no_token', 'error:403', 'error:500', 'error:rate_limited'])(
    'a failed lookup (%s) blocks, whatever the audit log says',
    (lookup) => {
      expect(
        decideRepoPath({ timeline: none, lookup, auditRead: true }).path,
      ).toBe('blocked');
      expect(
        decideRepoPath({ timeline: destroyedOnly, lookup, auditRead: true })
          .path,
      ).toBe('blocked');
    },
  );

  it('a blocked decision carries the reason', () => {
    const d = decideRepoPath({
      timeline: one,
      lookup: 'error:502',
      auditRead: true,
    });
    expect(d).toEqual({ path: 'blocked', reason: 'GET /repos error:502' });
  });
});

describe('isGithubRateLimited', () => {
  const h = (o: Record<string, string>) => new Headers(o);

  it('429 is always a rate limit', () => {
    expect(isGithubRateLimited(429, h({}), null)).toBe(true);
  });

  it('403 with retry-after is a secondary rate limit', () => {
    expect(isGithubRateLimited(403, h({ 'retry-after': '60' }), null)).toBe(
      true,
    );
  });

  it('403 with x-ratelimit-remaining 0 is a primary rate limit', () => {
    expect(
      isGithubRateLimited(403, h({ 'x-ratelimit-remaining': '0' }), null),
    ).toBe(true);
  });

  it('403 whose message mentions a secondary rate limit', () => {
    expect(
      isGithubRateLimited(403, h({}), {
        message: 'You have exceeded a secondary rate limit.',
      }),
    ).toBe(true);
  });

  it('a plain 403 (SSO, permissions) is not a rate limit', () => {
    expect(
      isGithubRateLimited(403, h({ 'x-ratelimit-remaining': '4000' }), {
        message: 'Resource protected by organization SAML enforcement.',
      }),
    ).toBe(false);
  });

  it('a 200 is never a rate limit', () => {
    expect(
      isGithubRateLimited(200, h({ 'x-ratelimit-remaining': '0' }), null),
    ).toBe(false);
  });
});
