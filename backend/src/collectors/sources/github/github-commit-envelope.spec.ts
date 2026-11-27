import { EventTypes } from '../../../common/events/event-types';
import {
  buildCommitBranchEnvelope,
  buildCommitEnvelope,
  commitIdempotencyKey,
} from './github-commit-envelope';

describe('buildCommitEnvelope', () => {
  const payload = {
    repoFullName: 'acme/ehr',
    sha: '0defa5a6e4',
    message: 'm',
    authorEmail: 'a@x.org',
    authoredAt: '2026-09-25T10:00:00Z',
  };

  it('mints the key every route converges on', () => {
    const e = buildCommitEnvelope({
      connectionId: 'c1',
      mode: 'poll',
      repoFullName: 'acme/ehr',
      payload,
    });
    expect(e.idempotencyKey).toBe('github:acme/ehr:commit:0defa5a6e4');
    expect(commitIdempotencyKey('acme/ehr', '0defa5a6e4')).toBe(
      e.idempotencyKey,
    );
    expect(e).toMatchObject({
      sourceSystem: 'github',
      connectionId: 'c1',
      collectionMode: 'poll',
      eventType: EventTypes.CODE_COMMIT_PUSHED,
      occurredAt: '2026-09-25T10:00:00Z',
      externalRefs: { repo: 'acme/ehr', sha: '0defa5a6e4' },
    });
  });

  it('adds lineage refs without changing the key', () => {
    const e = buildCommitEnvelope({
      connectionId: 'c1',
      mode: 'poll',
      repoFullName: 'acme/ehr',
      payload,
      extraRefs: {
        ref: 'ACT-92441-aot-induction',
        discoveredBy: 'github-audit-compare',
      },
    });
    expect(e.externalRefs).toEqual({
      repo: 'acme/ehr',
      sha: '0defa5a6e4',
      ref: 'ACT-92441-aot-induction',
      discoveredBy: 'github-audit-compare',
    });
    expect(e.idempotencyKey).toBe('github:acme/ehr:commit:0defa5a6e4');
  });
});

describe('repo_id on envelopes (ADR-0015)', () => {
  it('puts repo_id on the commit envelope without changing the key', () => {
    const e = buildCommitEnvelope({
      connectionId: 'c',
      mode: 'poll',
      repoFullName: 'o/r',
      repoId: '9',
      payload: {
        repoFullName: 'o/r',
        sha: 's',
        message: 'm',
        authoredAt: '2026-01-01T00:00:00Z',
      },
    });
    expect(e.externalRefs.repo_id).toBe('9');
    expect((e.data as { repoId?: string }).repoId).toBe('9');
    expect(e.idempotencyKey).toBe('github:o/r:commit:s'); // unchanged until A2
  });

  it('puts repo_id on the branch envelope and omits it when unknown', () => {
    const args = {
      connectionId: 'c',
      repoFullName: 'o/r',
      branch: 'b',
      sha: 's',
      observedAt: '2026-01-01T00:00:00Z',
    };
    const withId = buildCommitBranchEnvelope({ ...args, repoId: '9' });
    expect(withId.externalRefs.repo_id).toBe('9');
    expect((withId.data as { repoId?: string }).repoId).toBe('9');
    const without = buildCommitBranchEnvelope(args);
    expect(without.externalRefs).not.toHaveProperty('repo_id');
    expect(without.data).not.toHaveProperty('repoId');
  });
});
