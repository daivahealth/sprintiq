import { describe, expect, it } from 'vitest';
import type { SprintHealthPerson } from './people-api';
import { needsAttention, parseNames } from './people-logic';

describe('parseNames', () => {
  it('reads one name per line, dropping blanks and a pasted column header', () => {
    expect(
      parseNames(
        'Resource Name\nADARSH NAIK\n\n  AMALJITH   THOMAS \r\nSHIVAM .\n',
      ),
    ).toEqual(['ADARSH NAIK', 'AMALJITH THOMAS', 'SHIVAM .']);
    expect(parseNames('Name\nMpadma')).toEqual(['Mpadma']);
  });

  it('keeps only the first cell of a multi-column paste', () => {
    expect(parseNames('ANBUVEL S\tQA\tBangalore')).toEqual(['ANBUVEL S']);
  });
});

describe('needsAttention', () => {
  const base: SprintHealthPerson = {
    id: 'e1',
    name: 'X',
    jiraAccountId: null,
    status: 'matched',
    accountKeys: ['login:a'],
    jiraNames: ['X'],
    developer: null,
    suppressed: null,
    suggestions: [],
  };

  it('flags gaps and suppressed people, not settled matches', () => {
    expect(needsAttention(base)).toBe(false);
    expect(needsAttention({ ...base, status: 'pinned' })).toBe(false);
    expect(needsAttention({ ...base, status: 'unmatched' })).toBe(true);
    expect(needsAttention({ ...base, suppressed: 'watchlist' })).toBe(true);
  });
});
