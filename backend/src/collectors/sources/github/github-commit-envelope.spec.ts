import { EventTypes } from '../../../common/events/event-types';
import {
  buildCommitBranchEnvelope,
  buildCommitEnvelope,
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
      repoId: '9',
      payload,
    });
    expect(e.idempotencyKey).toBe('github:9:commit:0defa5a6e4');
    expect(e).toMatchObject({
      sourceSystem: 'github',
      connectionId: 'c1',
      collectionMode: 'poll',
      eventType: EventTypes.CODE_COMMIT_PUSHED,
      occurredAt: '2026-09-25T10:00:00Z',
      externalRefs: { repo: 'acme/ehr', sha: '0defa5a6e4' },
    });
  });

  it('adds lineage refs and keys on the id', () => {
    const e = buildCommitEnvelope({
      connectionId: 'c1',
      mode: 'poll',
      repoFullName: 'acme/ehr',
      repoId: '9',
      payload,
      extraRefs: {
        ref: 'ACT-92441-aot-induction',
        discoveredBy: 'github-audit-compare',
      },
    });
    expect(e.externalRefs).toEqual({
      repo: 'acme/ehr',
      sha: '0defa5a6e4',
      repo_id: '9',
      ref: 'ACT-92441-aot-induction',
      discoveredBy: 'github-audit-compare',
    });
    expect(e.idempotencyKey).toBe('github:9:commit:0defa5a6e4');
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
    expect(e.idempotencyKey).toBe('github:9:commit:s');
  });

  it('puts repo_id on the branch envelope and keys it on the id', () => {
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
    expect(withId.idempotencyKey).toBe('github:9:branch:b:commit:s');
  });
});
