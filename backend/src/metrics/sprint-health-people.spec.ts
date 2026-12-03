import {
  JiraAccount,
  ResolvePeopleOptions,
  SprintHealthListEntry,
  personNameKey,
  resolveSprintHealthPeople,
  suggestFor,
} from './sprint-health-people';

function entry(
  id: string,
  name: string,
  jiraAccountId: string | null = null,
): SprintHealthListEntry {
  return { id, name, nameKey: personNameKey(name), jiraAccountId };
}

function account(
  accountId: string,
  name: string,
  developer: string | null,
  excluded = false,
): JiraAccount {
  return {
    key: `login:${accountId}`,
    accountId,
    names: [name],
    developer,
    excluded,
  };
}

const NONE: ResolvePeopleOptions = {
  excludedDevelopers: new Set(),
  watchlistExcluded: new Set(),
};

const DIRECTORY: JiraAccount[] = [
  account('acc-rohan', 'Rohan R Venugopal', 'Rohan-R-Venugopal_athma'),
  account('acc-manu-1', 'Manu Mohan M', 'Manu-Mohan-M_athma'),
  account('acc-manu-2', 'Manu Mohan M', 'Manu-Mohan-M_athma'),
  account('acc-priya-1', 'Priya S', 'priya-one'),
  account('acc-priya-2', 'Priya S', 'priya-two'),
  account('acc-sakthi', 'Sakthimai A R', 'Sakthimai-A-R_athma'),
  account('acc-jigar', 'Jigar Modi', null),
  account('acc-ravi', 'Ravi Kumar', null),
];

describe('resolveSprintHealthPeople', () => {
  it('matches by normalized name — case, spaces and punctuation ignored', () => {
    const [p] = resolveSprintHealthPeople(
      [entry('e1', 'ROHAN R VENUGOPAL')],
      DIRECTORY,
      NONE,
    );
    expect(p).toMatchObject({
      status: 'matched',
      accountKeys: ['login:acc-rohan'],
      jiraNames: ['Rohan R Venugopal'],
      developer: 'Rohan-R-Venugopal_athma',
      suppressed: null,
    });
  });

  it('matches a Jira-only person — no GitHub developer is needed to show hours', () => {
    const [p] = resolveSprintHealthPeople(
      [entry('e1', 'RAVI KUMAR')],
      DIRECTORY,
      NONE,
    );
    expect(p).toMatchObject({
      status: 'matched',
      accountKeys: ['login:acc-ravi'],
      developer: null,
    });
  });

  it('takes two accounts under one name when identity resolution says they are one person', () => {
    const [p] = resolveSprintHealthPeople(
      [entry('e1', 'MANU MOHAN M')],
      DIRECTORY,
      NONE,
    );
    expect(p.status).toBe('matched');
    expect(p.accountKeys).toEqual(['login:acc-manu-1', 'login:acc-manu-2']);
  });

  it('refuses to guess between two different people sharing a name — a gap, with both offered', () => {
    const [p] = resolveSprintHealthPeople(
      [entry('e1', 'PRIYA S')],
      DIRECTORY,
      NONE,
    );
    expect(p).toMatchObject({ status: 'ambiguous', accountKeys: [] });
    expect(p.suggestions.map((s) => s.accountId)).toEqual([
      'acc-priya-1',
      'acc-priya-2',
    ]);
  });

  it('also treats an unresolved second account under the same name as ambiguous', () => {
    const [p] = resolveSprintHealthPeople(
      [entry('e1', 'Asha')],
      [account('a1', 'Asha', 'asha'), account('a2', 'Asha', null)],
      NONE,
    );
    expect(p.status).toBe('ambiguous');
  });

  it('a pin settles an ambiguous name', () => {
    const [p] = resolveSprintHealthPeople(
      [entry('e1', 'PRIYA S', 'acc-priya-2')],
      DIRECTORY,
      NONE,
    );
    expect(p).toMatchObject({
      status: 'pinned',
      accountKeys: ['login:acc-priya-2'],
      developer: 'priya-two',
    });
  });

  it('a pin to an account SprintIQ has never seen is its own gap', () => {
    const [p] = resolveSprintHealthPeople(
      [entry('e1', 'ROHAN R VENUGOPAL', 'acc-gone')],
      DIRECTORY,
      NONE,
    );
    expect(p).toMatchObject({ status: 'pin_missing', accountKeys: [] });
  });

  it('an unmatched name is a gap with suggestions, never auto-applied', () => {
    const [sakthi, jigar] = resolveSprintHealthPeople(
      [entry('e1', 'SAKTHIMAI'), entry('e2', 'MODI.JIGAR')],
      DIRECTORY,
      NONE,
    );
    expect(sakthi).toMatchObject({ status: 'unmatched', accountKeys: [] });
    expect(sakthi.suggestions).toEqual([
      { accountId: 'acc-sakthi', name: 'Sakthimai A R' },
    ]);
    expect(jigar.suggestions).toEqual([
      { accountId: 'acc-jigar', name: 'Jigar Modi' },
    ]);
  });

  it('rolls up every Jira account identity resolution maps to the matched developer', () => {
    const [p] = resolveSprintHealthPeople(
      [entry('e1', 'Rohan R Venugopal')],
      [
        ...DIRECTORY,
        account('acc-rohan-old', 'rohan.venugopal', 'Rohan-R-Venugopal_athma'),
      ],
      NONE,
    );
    expect(p.accountKeys).toEqual(['login:acc-rohan', 'login:acc-rohan-old']);
  });

  it('never counts one account for two entries — both become a gap', () => {
    const people = resolveSprintHealthPeople(
      [entry('e1', 'ROHAN R VENUGOPAL'), entry('e2', 'Rohan', 'acc-rohan')],
      DIRECTORY,
      NONE,
    );
    expect(people.map((p) => p.status)).toEqual(['conflict', 'conflict']);
    expect(people.every((p) => p.accountKeys.length === 0)).toBe(true);
  });

  it('keeps a suppression through a conflict — a suppressed person is never named', () => {
    const people = resolveSprintHealthPeople(
      [entry('e1', 'MANU MOHAN M'), entry('e2', 'Manu', 'acc-manu-1')],
      DIRECTORY,
      {
        excludedDevelopers: new Set(),
        watchlistExcluded: new Set(['Manu-Mohan-M_athma']),
      },
    );
    expect(people.map((p) => [p.status, p.suppressed])).toEqual([
      ['conflict', 'watchlist'],
      ['conflict', 'watchlist'],
    ]);
  });

  it('does not strip an underscore suffix from a display name — "shivam_k" is not "Shivam"', () => {
    const [p] = resolveSprintHealthPeople(
      [entry('e1', 'SHIVAM .')],
      [account('acc-sk', 'shivam_k', null)],
      NONE,
    );
    expect(p.status).toBe('unmatched');
    expect(personNameKey('Shivam_K')).toBe('shivamk');
  });

  it('suppresses admin exclusions, bots and live Watchlist exclusions', () => {
    const people = resolveSprintHealthPeople(
      [
        entry('e1', 'Rohan R Venugopal'),
        entry('e2', 'Manu Mohan M'),
        entry('e3', 'Build Bot'),
        entry('e4', 'Ravi Kumar'),
      ],
      [
        ...DIRECTORY.filter((a) => a.accountId !== 'acc-ravi'),
        account('acc-bot', 'Build Bot', 'dependabot[bot]'),
        account('acc-ravi', 'Ravi Kumar', null, true),
      ],
      {
        excludedDevelopers: new Set(['Rohan-R-Venugopal_athma']),
        watchlistExcluded: new Set(['Manu-Mohan-M_athma']),
      },
    );
    expect(people.map((p) => p.suppressed)).toEqual([
      'excluded',
      'watchlist',
      'bot',
      'excluded',
    ]);
  });
});

describe('suggestFor', () => {
  it('needs every significant word of the shorter name in the other', () => {
    expect(suggestFor('Ravi', DIRECTORY).map((s) => s.name)).toEqual([
      'Ravi Kumar',
    ]);
    expect(suggestFor('Ravi Shankar', DIRECTORY)).toEqual([]);
    expect(suggestFor('.', DIRECTORY)).toEqual([]);
  });
});
