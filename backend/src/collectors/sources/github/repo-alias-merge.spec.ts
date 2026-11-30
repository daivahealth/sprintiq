import {
  AliasRow,
  findRelabelCollisions,
  planAliasMerge,
} from './repo-alias-merge';

const row = (id: string, repoFullName: string, key: string): AliasRow => ({
  id,
  repoFullName,
  key,
});

describe('findRelabelCollisions', () => {
  it('returns relabel keys already taken under the canonical name by other ids', () => {
    expect(
      findRelabelCollisions(
        ['7', '8', '9', '7'],
        [
          { id: 'o1', key: '9' },
          { id: 'o2', key: '7' },
          { id: 'o3', key: '5' },
        ],
      ),
    ).toEqual(['7', '9']);
  });

  it('returns nothing when there is no overlap or no input', () => {
    expect(findRelabelCollisions(['1'], [{ id: 'o', key: '2' }])).toEqual([]);
    expect(findRelabelCollisions([], [{ id: 'o', key: '2' }])).toEqual([]);
    expect(findRelabelCollisions(['1'], [])).toEqual([]);
  });
});

describe('planAliasMerge', () => {
  it('deletes an alias row whose key exists under the canonical name', () => {
    const plan = planAliasMerge(
      [row('c1', 'a/pas', '7'), row('x1', 'a/prr', '7')],
      'a/pas',
    );
    expect(plan.deleteIds).toEqual(['x1']);
    expect(plan.relabelIds).toEqual([]);
    expect(plan.duplicatePairs).toEqual([{ aliasId: 'x1', canonicalId: 'c1' }]);
  });

  it('relabels an alias-only key', () => {
    const plan = planAliasMerge([row('x1', 'a/prr', '8')], 'a/pas');
    expect(plan).toEqual({
      deleteIds: [],
      relabelIds: ['x1'],
      duplicatePairs: [],
    });
  });

  it('keeps the first alias row by id order when two aliases share a key', () => {
    const plan = planAliasMerge(
      [
        row('x3', 'a/old2', '9'),
        row('x1', 'a/old1', '9'),
        row('x2', 'a/old1', '9'),
      ],
      'a/pas',
    );
    expect(plan.relabelIds).toEqual(['x1']);
    expect(plan.deleteIds).toEqual(['x2', 'x3']);
    expect(plan.duplicatePairs).toEqual([
      { aliasId: 'x2', canonicalId: 'x1' },
      { aliasId: 'x3', canonicalId: 'x1' },
    ]);
  });

  it('matches the canonical name case-insensitively', () => {
    const plan = planAliasMerge(
      [row('c1', 'Athmahealth/PAS', '7'), row('x1', 'a/prr', '7')],
      'athmahealth/pas',
    );
    expect(plan.deleteIds).toEqual(['x1']);
    expect(plan.duplicatePairs).toEqual([{ aliasId: 'x1', canonicalId: 'c1' }]);
  });

  it('never lists rows already canonical', () => {
    const plan = planAliasMerge(
      [row('c1', 'a/pas', '1'), row('c2', 'A/PAS', '2')],
      'a/pas',
    );
    expect(plan).toEqual({ deleteIds: [], relabelIds: [], duplicatePairs: [] });
  });

  it('returns an empty plan for empty input', () => {
    expect(planAliasMerge([], 'a/pas')).toEqual({
      deleteIds: [],
      relabelIds: [],
      duplicatePairs: [],
    });
  });
});
