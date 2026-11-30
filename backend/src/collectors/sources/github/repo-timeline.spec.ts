import {
  KeyHolder,
  aliasKey,
  buildTimeline,
  generationAt,
  planRekey,
  rekeyFor,
  rerefFor,
  planRepair,
  RepairRawEvent,
} from './repo-timeline';

// The real athmahealth/cssd history: destroyed and recreated 19 s later.
const cssd = buildTimeline('athmahealth/cssd', '1446771523', [
  {
    action: 'repo.create',
    repoId: '1359746320',
    at: new Date('2026-09-07T04:26:05Z'),
  },
  {
    action: 'repo.destroy',
    repoId: '1359746320',
    at: new Date('2026-11-05T09:05:20Z'),
  },
  {
    action: 'repo.create',
    repoId: '1446771523',
    at: new Date('2026-11-05T09:05:39Z'),
  },
]);

describe('repo generation timeline', () => {
  it('assigns collection times to the generation that existed then', () => {
    expect(generationAt(cssd, new Date('2026-10-01T00:00:00Z'))).toBe(
      '1359746320',
    );
    expect(generationAt(cssd, new Date('2026-11-06T00:00:00Z'))).toBe(
      '1446771523',
    );
  });

  it('a repo with no lifecycle events is one generation: its current id', () => {
    const t = buildTimeline('o/r', '7', []);
    expect(t.generations).toHaveLength(1);
    expect(generationAt(t, new Date('2020-01-01T00:00:00Z'))).toBe('7');
  });

  it('a deleted repo with a known destroy keeps the destroyed id', () => {
    const t = buildTimeline('athmahealth/aprm-app', null, [
      {
        action: 'repo.destroy',
        repoId: '555',
        at: new Date('2026-11-26T06:40:12Z'),
      },
    ]);
    expect(generationAt(t, new Date('2026-10-28T00:00:00Z'))).toBe('555');
    // After the destroy nothing newer exists: still the destroyed id, never legacy.
    expect(generationAt(t, new Date('2026-11-27T00:00:00Z'))).toBe('555');
  });

  it('an unresolvable repo is legacy, never a guess', () => {
    const t = buildTimeline('athmahealth/gone', null, []);
    expect(generationAt(t, new Date())).toBe('legacy:athmahealth/gone');
  });

  it('before the earliest known create, the earliest generation applies', () => {
    expect(generationAt(cssd, new Date('2026-01-01T00:00:00Z'))).toBe(
      '1359746320',
    );
  });

  it('a current id with no create in the log starts where the last destroyed generation ended', () => {
    // prr-app shape when the old create has aged out of audit-log retention
    // and the new create is missing too: only the destroy is known.
    const t = buildTimeline('athmahealth/prr-app', '1280047187', [
      {
        action: 'repo.destroy',
        repoId: '1274056659',
        at: new Date('2026-06-25T10:00:00Z'),
      },
    ]);
    expect(t.generations.map((g) => g.repoId)).toEqual([
      '1274056659',
      '1280047187',
    ]);
    expect(generationAt(t, new Date('2026-06-01T00:00:00Z'))).toBe(
      '1274056659',
    );
    expect(generationAt(t, new Date('2026-07-01T00:00:00Z'))).toBe(
      '1280047187',
    );
  });

  it('orders lifecycle events by time whatever order they arrive in', () => {
    const t = buildTimeline('athmahealth/cssd', '1446771523', [
      {
        action: 'repo.create',
        repoId: '1446771523',
        at: new Date('2026-11-05T09:05:39Z'),
      },
      {
        action: 'repo.destroy',
        repoId: '1359746320',
        at: new Date('2026-11-05T09:05:20Z'),
      },
    ]);
    expect(t.generations.map((g) => g.repoId)).toEqual([
      '1359746320',
      '1446771523',
    ]);
    expect(generationAt(t, new Date('2026-11-05T09:05:30Z'))).toBe(
      '1446771523',
    );
  });
});

describe('rekeyFor', () => {
  const tl = new Map([['athmahealth/cssd', cssd]]);

  it('re-keys a name-based key to the generation that was live at collection', () => {
    expect(
      rekeyFor(
        'github:athmahealth/cssd:pr:1:code.pr.opened',
        new Date('2026-09-20T00:00:00Z'),
        tl,
      ),
    ).toBe('github:1359746320:pr:1:code.pr.opened');
    expect(
      rekeyFor(
        'github:athmahealth/cssd:commit:abc',
        new Date('2026-11-06T00:00:00Z'),
        tl,
      ),
    ).toBe('github:1446771523:commit:abc');
    expect(
      rekeyFor(
        'github:athmahealth/cssd:branch:feat/a:b:commit:abc',
        new Date('2026-11-06T00:00:00Z'),
        tl,
      ),
    ).toBe('github:1446771523:branch:feat/a:b:commit:abc');
  });

  it('a name with no timeline becomes legacy, never a guess', () => {
    expect(rekeyFor('github:o/unknown:commit:abc', new Date(), new Map())).toBe(
      'github:legacy:o/unknown:commit:abc',
    );
  });

  it('leaves audit, copilot and already re-keyed keys alone', () => {
    expect(rekeyFor('github:audit:doc1', new Date(), tl)).toBeNull();
    expect(
      rekeyFor(
        'github:copilot:athmahealth:2026-11-01:report:h',
        new Date(),
        tl,
      ),
    ).toBeNull();
    expect(rekeyFor('github:1446771523:commit:abc', new Date(), tl)).toBeNull();
    expect(
      rekeyFor('github:1446771523:commit:abc#alias:o/r', new Date(), tl),
    ).toBeNull();
  });
});

describe('rerefFor', () => {
  // A renamed repo: GitHub resolves the old name to the same id, so both
  // names' timelines carry 1271020243 and their refs collapse onto one.
  const tl = new Map([
    ['athmahealth/cssd', cssd],
    ['athmahealth/prr', buildTimeline('athmahealth/prr', '1271020243', [])],
    ['athmahealth/pas', buildTimeline('athmahealth/pas', '1271020243', [])],
  ]);

  it('re-keys a name PR ref to an id PR ref', () => {
    expect(
      rerefFor('athmahealth/cssd#3', new Date('2026-11-04T00:00:00Z'), tl),
    ).toBe('1359746320#3');
    expect(
      rerefFor('athmahealth/cssd#3', new Date('2026-11-06T00:00:00Z'), tl),
    ).toBe('1446771523#3');
    expect(rerefFor('1446771523#1', new Date(), tl)).toBeNull();
  });

  it('maps both names of a renamed repo onto its one id', () => {
    expect(rerefFor('athmahealth/prr#5', new Date(), tl)).toBe('1271020243#5');
    expect(rerefFor('athmahealth/pas#5', new Date(), tl)).toBe('1271020243#5');
  });

  it('a name with no timeline becomes legacy; legacy and malformed refs are left alone', () => {
    expect(rerefFor('o/unknown#2', new Date(), new Map())).toBe(
      'legacy:o/unknown#2',
    );
    expect(rerefFor('legacy:o/unknown#2', new Date(), tl)).toBeNull();
    expect(rerefFor('athmahealth/cssd', new Date(), tl)).toBeNull();
    expect(rerefFor('athmahealth/cssd#', new Date(), tl)).toBeNull();
  });
});

describe('aliasKey', () => {
  it('keeps lineage under the old name when the canonical key is taken', () => {
    expect(aliasKey('github:1271020243:commit:abc', 'athmahealth/prr')).toBe(
      'github:1271020243:commit:abc#alias:athmahealth/prr',
    );
  });
});

describe('planRekey', () => {
  const T = 'github:1271020243:commit:abc';
  const old = new Date('2026-10-01T00:00:00Z');
  const newer = new Date('2026-12-01T00:00:00Z');
  const holder = (over: Partial<KeyHolder> = {}): KeyHolder => ({
    id: 'h',
    name: 'athmahealth/pas',
    collectedAt: newer,
    claimedThisRun: false,
    ...over,
  });
  const plan = (
    name: string,
    holders: [string, KeyHolder][],
    collectedAt = old,
  ) =>
    planRekey({
      target: T,
      row: { name, collectedAt },
      holders: new Map(holders),
    });

  it('no collision gives the plain id key', () => {
    expect(plan('athmahealth/pas', [])).toEqual({ kind: 'plain', key: T });
  });

  it('another name of the same repo id gets an alias key', () => {
    expect(plan('athmahealth/prr', [[T, holder()]])).toEqual({
      kind: 'alias',
      key: `${T}#alias:athmahealth/prr`,
    });
  });

  it('a newer id-keyed holder of the same name pushes the older row to #pre-a2', () => {
    expect(plan('athmahealth/pas', [[T, holder()]])).toEqual({
      kind: 'pre-a2',
      key: `${T}#pre-a2`,
    });
  });

  it('same name with an older holder is unresolved', () => {
    const d = plan(
      'athmahealth/pas',
      [[T, holder({ collectedAt: old })]],
      newer,
    );
    expect(d.kind).toBe('unresolved');
  });

  it('same name held by a row claimed in this run is unresolved', () => {
    const d = plan('athmahealth/pas', [[T, holder({ claimedThisRun: true })]]);
    expect(d.kind).toBe('unresolved');
  });

  it('a legacy-id holder is classified like any other holder', () => {
    const legacy = 'github:legacy:o/r:commit:x';
    const holders = new Map([
      [legacy, holder({ id: 'L', name: 'o/r', collectedAt: newer })],
    ]);
    const args = (name: string) => ({
      target: legacy,
      row: { name, collectedAt: old },
      holders,
    });
    expect(planRekey(args('o/other'))).toEqual({
      kind: 'alias',
      key: `${legacy}#alias:o/other`,
    });
    expect(planRekey(args('o/r'))).toEqual({
      kind: 'pre-a2',
      key: `${legacy}#pre-a2`,
    });
  });

  it('a holder with no name is unresolved', () => {
    const d = plan('athmahealth/pas', [[T, holder({ name: null })]]);
    expect(d).toMatchObject({
      kind: 'unresolved',
      reason: 'holder has no repo name',
    });
  });

  it('a taken #pre-a2 or alias key falls back to unresolved', () => {
    expect(
      plan('athmahealth/pas', [
        [T, holder()],
        [`${T}#pre-a2`, holder({ id: 'x' })],
      ]).kind,
    ).toBe('unresolved');
    expect(
      plan('athmahealth/prr', [
        [T, holder()],
        [`${T}#alias:athmahealth/prr`, holder({ id: 'x' })],
      ]).kind,
    ).toBe('unresolved');
  });
});

describe('planRepair (ADR-0015 repair of overwritten rows)', () => {
  const timelines = new Map([['athmahealth/cssd', cssd]]);
  const OLD = new Date('2026-10-01T00:00:00Z');
  const NEW = new Date('2026-11-06T00:00:00Z');
  const raw = (id: string, over: Partial<RepairRawEvent>): RepairRawEvent => ({
    id,
    repo: 'athmahealth/cssd',
    pr: null,
    sha: null,
    ref: null,
    eventType: 'code.pull_request.opened',
    collectedAt: OLD,
    occurredAt: OLD,
    reviewIds: [],
    ...over,
  });

  it('replays only the older generation of a collided PR, oldest first, and moves its reviews', () => {
    const plan = planRepair(
      [
        {
          table: 'code_pull_request',
          repoFullName: 'athmahealth/cssd',
          key: '#1',
          assigned: '1446771523',
        },
      ],
      timelines,
      [
        raw('r-merged', {
          pr: '1',
          eventType: 'code.pull_request.merged',
          occurredAt: new Date('2026-10-02T00:00:00Z'),
          collectedAt: new Date('2026-10-02T00:00:00Z'),
          reviewIds: ['rv1'],
        }),
        raw('r-opened', { pr: '1', reviewIds: ['rv1', 'rv2'] }),
        raw('r-new', {
          pr: '1',
          collectedAt: NEW,
          occurredAt: NEW,
          reviewIds: ['rv9'],
        }),
        raw('r-other-pr', { pr: '2' }),
        // A PR-harvested commit carries pr_number too; it is not a PR event.
        raw('r-commit', {
          pr: '1',
          sha: 'abc',
          eventType: 'code.commit.pushed',
        }),
      ],
    );
    expect(plan.replays.map((r) => [r.rawEventId, r.repoId])).toEqual([
      ['r-opened', '1359746320'],
      ['r-merged', '1359746320'],
    ]);
    expect(plan.reviewMoves).toEqual([
      {
        repoFullName: 'athmahealth/cssd',
        repoId: '1359746320',
        externalIds: ['rv1', 'rv2'],
      },
    ]);
    expect(plan.unmatched).toEqual([]);
  });

  it('matches commit and branch collisions by sha and branch@sha', () => {
    const plan = planRepair(
      [
        {
          table: 'code_commit',
          repoFullName: 'athmahealth/cssd',
          key: 'abc',
          assigned: '1446771523',
        },
        {
          table: 'code_commit_branch',
          repoFullName: 'athmahealth/cssd',
          key: 'main@abc',
          assigned: '1446771523',
        },
      ],
      timelines,
      [
        raw('c-old', { sha: 'abc', eventType: 'code.commit.pushed' }),
        raw('c-new', {
          sha: 'abc',
          eventType: 'code.commit.pushed',
          collectedAt: NEW,
        }),
        raw('b-old', {
          sha: 'abc',
          ref: 'main',
          eventType: 'code.commit.branch_observed',
        }),
        raw('b-dev', {
          sha: 'abc',
          ref: 'dev',
          eventType: 'code.commit.branch_observed',
        }),
      ],
    );
    expect(plan.replays.map((r) => r.rawEventId).sort()).toEqual([
      'b-old',
      'c-old',
    ]);
    expect(plan.reviewMoves).toEqual([]);
  });

  it('reports a collision with no older-generation raw event as unmatched, never guessed', () => {
    const c = {
      table: 'code_pull_request',
      repoFullName: 'athmahealth/cssd',
      key: '#7',
      assigned: '1446771523',
    };
    const plan = planRepair([c], timelines, [
      raw('r-new', { pr: '7', collectedAt: NEW }),
    ]);
    expect(plan.replays).toEqual([]);
    expect(plan.unmatched).toEqual([c]);
  });
});
