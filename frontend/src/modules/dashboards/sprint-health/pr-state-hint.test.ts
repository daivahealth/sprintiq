import { expect, it } from 'vitest';
import { prStateHint } from './pr-state-hint';

it('splits raised PRs by state, naming closed ones only when there are any', () => {
  expect(prStateHint({ prsRaised: 3, prsOpen: 2, prsMerged: 1 })).toBe('2 open, 1 merged');
  expect(prStateHint({ prsRaised: 4, prsOpen: 2, prsMerged: 1 })).toBe(
    '2 open, 1 merged, 1 closed',
  );
});
