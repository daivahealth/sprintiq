import {
  RepoLifecycleRecord,
  classifyMissingRepo,
  toLifecycleRecord,
} from './repo-lifecycle';

const ev = (
  documentId: string,
  action: RepoLifecycleRecord['action'],
  repoFullName: string,
  repoId: string | null,
  at: string,
  previousFullName: string | null = null,
): RepoLifecycleRecord => ({
  documentId,
  organization: repoFullName.split('/')[0],
  action,
  repoId,
  repoFullName,
  previousFullName,
  actor: 'someone',
  occurredAt: new Date(at),
});

describe('classifyMissingRepo (ADR-0016)', () => {
  it('confirms a deletion from the destroy of the same repo id', () => {
    // The real aprm-app case: destroyed 2026-11-26.
    const destroy = ev(
      'd1',
      'repo.destroy',
      'athmahealth/aprm-app',
      '1399417367',
      '2026-11-26T06:40:12Z',
    );
    expect(
      classifyMissingRepo(
        { repoId: '1399417367', repoFullName: 'athmahealth/aprm-app' },
        [
          ev(
            'c1',
            'repo.create',
            'athmahealth/aprm-app',
            '1399417367',
            '2026-09-01T00:00:00Z',
          ),
          destroy,
        ],
      ),
    ).toEqual({ kind: 'deleted', event: destroy });
  });

  it('a destroy of a DIFFERENT repo id under the same name is not our deletion', () => {
    const verdict = classifyMissingRepo(
      { repoId: '1446771523', repoFullName: 'athmahealth/cssd' },
      [
        ev(
          'd1',
          'repo.destroy',
          'athmahealth/cssd',
          '1359746320',
          '2026-11-05T09:05:20Z',
        ),
      ],
    );
    expect(verdict.kind).toBe('unexplained');
  });

  it('a later recreation under the name keeps the 404 unexplained (new repo not visible to the token)', () => {
    const verdict = classifyMissingRepo(
      { repoId: '1359746320', repoFullName: 'athmahealth/cssd' },
      [
        ev(
          'd1',
          'repo.destroy',
          'athmahealth/cssd',
          '1359746320',
          '2026-11-05T09:05:20Z',
        ),
        ev(
          'c2',
          'repo.create',
          'athmahealth/cssd',
          '1446771523',
          '2026-11-05T09:05:39Z',
        ),
      ],
    );
    expect(verdict).toEqual(expect.objectContaining({ kind: 'unexplained' }));
    expect((verdict as { reason: string }).reason).toMatch(/recreated/);
  });

  it('follows a rename of the same repo id to its new name', () => {
    // Real shape: repo.rename carries the NEW full name and the old bare name.
    const rename = ev(
      'r1',
      'repo.rename',
      'athmahealth/pas',
      '1271020243',
      '2026-07-01T00:00:00Z',
      'athmahealth/prr',
    );
    expect(
      classifyMissingRepo(
        { repoId: '1271020243', repoFullName: 'athmahealth/prr' },
        [rename],
      ),
    ).toEqual({ kind: 'moved', newFullName: 'athmahealth/pas', event: rename });
  });

  it('follows a transfer of the same repo id', () => {
    const transfer = ev(
      't1',
      'repo.transfer',
      'other-org/tool',
      '42',
      '2026-07-01T00:00:00Z',
    );
    expect(
      classifyMissingRepo({ repoId: '42', repoFullName: 'athmahealth/tool' }, [
        transfer,
      ]),
    ).toEqual({
      kind: 'moved',
      newFullName: 'other-org/tool',
      event: transfer,
    });
  });

  it('a connection whose id was never resolved is decided by the name', () => {
    const destroy = ev(
      'd1',
      'repo.destroy',
      'athmahealth/old',
      '7',
      '2026-11-01T00:00:00Z',
    );
    expect(
      classifyMissingRepo({ repoId: null, repoFullName: 'Athmahealth/Old' }, [
        destroy,
      ]),
    ).toEqual({ kind: 'deleted', event: destroy });
    const rename = ev(
      'r1',
      'repo.rename',
      'athmahealth/new',
      '7',
      '2026-11-02T00:00:00Z',
      'athmahealth/old',
    );
    expect(
      classifyMissingRepo({ repoId: null, repoFullName: 'athmahealth/old' }, [
        destroy,
        rename,
      ]),
    ).toEqual({ kind: 'moved', newFullName: 'athmahealth/new', event: rename });
  });

  it('the latest event decides: an archive after a create is not a deletion', () => {
    expect(
      classifyMissingRepo({ repoId: '9', repoFullName: 'athmahealth/x' }, [
        ev('c', 'repo.create', 'athmahealth/x', '9', '2026-01-01T00:00:00Z'),
        ev('a', 'repo.archived', 'athmahealth/x', '9', '2026-02-01T00:00:00Z'),
      ]).kind,
    ).toBe('unexplained');
  });

  it('no lifecycle event at all keeps the existing failure handling', () => {
    expect(
      classifyMissingRepo({ repoId: '9', repoFullName: 'athmahealth/x' }, []),
    ).toEqual({
      kind: 'unexplained',
      reason: 'no repository lifecycle event in the audit log',
    });
  });
});

describe('toLifecycleRecord', () => {
  it('reads the audit-log fields seen live and qualifies a rename old_name with the org', () => {
    expect(
      toLifecycleRecord({
        _document_id: 'doc-1',
        '@timestamp': 1751328000000,
        action: 'repo.rename',
        repo: 'athmahealth/pas',
        repo_id: 1271020243,
        old_name: 'prr',
        org: 'athmahealth',
        actor: 'admin-user',
        hashed_token: 'never-kept',
      }),
    ).toEqual({
      documentId: 'doc-1',
      organization: 'athmahealth',
      action: 'repo.rename',
      repoId: '1271020243',
      repoFullName: 'athmahealth/pas',
      previousFullName: 'athmahealth/prr',
      actor: 'admin-user',
      occurredAt: new Date(1751328000000),
    });
  });

  it('drops entries without a stable key, a repo, a timestamp or a known action', () => {
    const base = {
      _document_id: 'd',
      '@timestamp': 1,
      action: 'repo.destroy',
      repo: 'o/r',
    };
    expect(toLifecycleRecord({ ...base, _document_id: undefined })).toBeNull();
    expect(toLifecycleRecord({ ...base, repo: undefined })).toBeNull();
    expect(toLifecycleRecord({ ...base, '@timestamp': 'x' })).toBeNull();
    expect(toLifecycleRecord({ ...base, action: 'repo.access' })).toBeNull();
    expect(toLifecycleRecord(base)?.repoId).toBeNull();
  });
});
