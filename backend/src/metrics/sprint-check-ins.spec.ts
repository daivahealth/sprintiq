import {
  buildCheckInRows,
  checkInWeek,
  involvedEntryIds,
  ListedMove,
  monthWeekPages,
  scopeToPeopleList,
  sprintDateBounds,
} from './sprint-check-ins';
import { ResolvedPerson } from './sprint-health-people';

const TODAY = '2027-01-31';

describe('sprintDateBounds', () => {
  it('reads both ends as IST calendar days', () => {
    expect(
      sprintDateBounds(
        new Date('2026-12-05T19:00:00Z'), // 6 Dec 00:30 IST
        new Date('2026-12-19T12:00:00Z'),
        TODAY,
      ),
    ).toEqual({ from: '2026-12-06', to: '2026-12-19' });
  });

  // Jira sprints here are set by date: Sprint-26-12 ends "31 Dec 00:00" and
  // means the 31st included — the next sprint starts on the 1st.
  it('counts the end date even when the sprint ends at its first instant', () => {
    expect(
      sprintDateBounds(
        new Date('2026-12-01T10:17:00+05:30'),
        new Date('2026-12-31T00:00:00+05:30'),
        TODAY,
      ),
    ).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });

  it('runs to today when the sprint has no end date', () => {
    expect(
      sprintDateBounds(new Date('2026-12-06T04:00:00Z'), null, '2026-12-09'),
    ).toEqual({ from: '2026-12-06', to: '2026-12-09' });
  });

  it('never ends before it starts', () => {
    expect(
      sprintDateBounds(
        new Date('2026-12-06T04:00:00Z'),
        new Date('2026-12-01T04:00:00Z'),
        TODAY,
      ),
    ).toEqual({ from: '2026-12-06', to: '2026-12-06' });
  });
});

describe('checkInWeek', () => {
  const dates = (w: { days: { date: string }[] }) => w.days.map((d) => d.date);
  const span = (w: { days: { date: string }[] }) => [
    w.days[0].date,
    w.days[w.days.length - 1].date,
  ];

  // 2026-12-06 is a Sunday.
  const sprint = { from: '2026-12-06', to: '2026-12-19' };

  it('gives a 14-day sprint starting on a Sunday two full Sunday-to-Saturday pages', () => {
    const first = checkInWeek(sprint, {}, 1, TODAY);
    expect(first).toMatchObject({ page: 1, pageCount: 2 });
    expect(dates(first)).toEqual([
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
    ]);
    expect(first.days.every((d) => d.counted)).toBe(true);
    expect(span(checkInWeek(sprint, {}, 2, TODAY))).toEqual([
      '2026-12-13',
      '2026-12-19',
    ]);
  });

  // 2026-12-17: a page holds one calendar month only. Sprint-26-12 runs
  // Tue 1 Dec – Thu 31 Dec, so its first and last weeks are short.
  it('cuts a one-month sprint at its ends — no columns before or after it', () => {
    const month = { from: '2026-12-01', to: '2026-12-31' };
    const pages = [1, 2, 3, 4, 5].map((n) =>
      span(checkInWeek(month, {}, n, TODAY)),
    );
    expect(pages).toEqual([
      ['2026-12-01', '2026-12-05'],
      ['2026-12-06', '2026-12-12'],
      ['2026-12-13', '2026-12-19'],
      ['2026-12-20', '2026-12-26'],
      ['2026-12-27', '2026-12-31'],
    ]);
    expect(checkInWeek(month, {}, 1, TODAY).pageCount).toBe(5);
  });

  it('splits a week that crosses into another month into two pages, losing no day', () => {
    // Mon 16 Nov – Tue 15 Dec. The week of Sun 29 Nov holds Nov 29–30 and
    // Dec 1–5: two pages.
    const crossing = { from: '2026-11-16', to: '2026-12-15' };
    const all = monthWeekPages(crossing.from, crossing.to);
    expect(all).toEqual([
      ['2026-11-16', '2026-11-21'],
      ['2026-11-22', '2026-11-28'],
      ['2026-11-29', '2026-11-30'],
      ['2026-12-01', '2026-12-05'],
      ['2026-12-06', '2026-12-12'],
      ['2026-12-13', '2026-12-15'],
    ]);
    expect(checkInWeek(crossing, {}, 3, TODAY)).toMatchObject({
      page: 3,
      pageCount: 6,
    });
    expect(dates(checkInWeek(crossing, {}, 3, TODAY))).toEqual([
      '2026-11-29',
      '2026-11-30',
    ]);
    // Every sprint day is on exactly one page.
    const covered = all.flatMap(([f, t]) => {
      const out: string[] = [];
      for (let d = Date.parse(f); d <= Date.parse(t); d += 86_400_000) {
        out.push(new Date(d).toISOString().slice(0, 10));
      }
      return out;
    });
    expect(covered).toHaveLength(30);
    expect(new Set(covered).size).toBe(30);
  });

  it('splits at a year end too', () => {
    expect(monthWeekPages('2026-12-27', '2027-01-09')).toEqual([
      ['2026-12-27', '2026-12-31'],
      ['2027-01-01', '2027-01-02'],
      ['2027-01-03', '2027-01-09'],
    ]);
  });

  // The page count must not depend on how far into the sprint today is.
  it('still gives two pages on the sprint’s third day, leaving later days uncounted', () => {
    const week = checkInWeek(sprint, {}, 1, '2026-12-08');
    expect(week.pageCount).toBe(2);
    expect(week.days.map((d) => d.counted)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it('starts a midweek sprint on its first day, not the Sunday before', () => {
    // Wed 9 Dec – Tue 22 Dec: 14 days touching three calendar weeks.
    const midweek = { from: '2026-12-09', to: '2026-12-22' };
    const first = checkInWeek(midweek, {}, 1, TODAY);
    expect(first.pageCount).toBe(3);
    expect(span(first)).toEqual(['2026-12-09', '2026-12-12']);
    expect(span(checkInWeek(midweek, {}, 3, TODAY))).toEqual([
      '2026-12-20',
      '2026-12-22',
    ]);
  });

  it('clamps a requested range into the sprint', () => {
    const week = checkInWeek(
      sprint,
      { from: '2026-11-01', to: '2027-01-30' },
      1,
      TODAY,
    );
    expect(week).toMatchObject({
      from: '2026-12-06',
      to: '2026-12-19',
      pageCount: 2,
    });
  });

  it.each([
    ['before', '2026-11-01', '2026-11-05', '2026-12-06'],
    ['after', '2027-01-02', '2027-01-05', '2026-12-19'],
  ])(
    'degrades a range wholly %s the sprint to its nearest day',
    (_, from, to, day) => {
      const week = checkInWeek(sprint, { from, to }, 1, TODAY);
      expect(week).toMatchObject({ from: day, to: day, pageCount: 1 });
      expect(week.days).toEqual([{ date: day, counted: true }]);
    },
  );

  it('pages over the chosen range, not the whole sprint', () => {
    const week = checkInWeek(
      sprint,
      { from: '2026-12-15', to: '2026-12-16' },
      1,
      TODAY,
    );
    expect(week.pageCount).toBe(1);
    expect(dates(week)).toEqual(['2026-12-15', '2026-12-16']);
  });

  it('clamps a page past the end to the last one', () => {
    expect(checkInWeek(sprint, {}, 9, TODAY).page).toBe(2);
    expect(checkInWeek(sprint, {}, 0, TODAY).page).toBe(1);
  });
});

describe('buildCheckInRows', () => {
  const days = checkInWeek(
    { from: '2026-12-07', to: '2026-12-12' },
    {},
    1,
    TODAY,
  ).days;
  const move = (
    person: string,
    ticket: string,
    at: string,
    from: string | null = 'To Do',
    to = 'Done',
  ) => ({
    person,
    displayName: person.toUpperCase(),
    externalKey: ticket,
    title: `Title ${ticket}`,
    fromStatus: from,
    toStatus: to,
    transitionedAt: new Date(at),
  });

  it('counts a ticket once a day however often it moved', () => {
    const rows = buildCheckInRows(days, [
      move('asha', 'ACT-1', '2026-12-07T04:00:00Z'),
      move('asha', 'ACT-1', '2026-12-07T05:00:00Z'),
      move('asha', 'ACT-1', '2026-12-07T06:00:00Z'),
      move('asha', 'ACT-2', '2026-12-07T06:00:00Z'),
    ]);
    expect(rows).toMatchObject([
      {
        developer: 'asha',
        displayName: 'ASHA',
        counts: [2, 0, 0, 0, 0, 0],
        total: 2,
      },
    ]);
  });

  it('counts a ticket again on another day, and for each person who moved it', () => {
    const rows = buildCheckInRows(days, [
      move('asha', 'ACT-1', '2026-12-07T04:00:00Z'),
      move('asha', 'ACT-1', '2026-12-08T04:00:00Z'),
      move('bala', 'ACT-1', '2026-12-08T04:00:00Z'),
    ]);
    expect(rows.map((r) => [r.developer, r.total])).toEqual([
      ['asha', 2],
      ['bala', 1],
    ]);
  });

  it('splits days at IST midnight', () => {
    const rows = buildCheckInRows(days, [
      move('asha', 'ACT-1', '2026-12-07T18:29:59Z'), // 23:59:59 IST, Mon
      move('asha', 'ACT-1', '2026-12-07T18:30:00Z'), // 00:00:00 IST, Tue
    ]);
    expect(rows[0].counts).toEqual([1, 1, 0, 0, 0, 0]);
  });

  it('lists nobody who moved only outside the page', () => {
    expect(
      buildCheckInRows(days, [move('asha', 'ACT-1', '2026-12-06T06:00:00Z')]),
    ).toEqual([]);
  });

  it('leaves days still to come null, never 0', () => {
    const early = checkInWeek(
      { from: '2026-12-07', to: '2026-12-12' },
      {},
      1,
      '2026-12-08',
    ).days;
    const rows = buildCheckInRows(early, [
      move('asha', 'ACT-1', '2026-12-08T04:00:00Z'),
    ]);
    expect(rows[0].counts).toEqual([0, 1, null, null, null, null]);
  });

  // The list behind each number: it has to hold exactly the tickets counted.
  it('lists each counted ticket once with its status changes in time order', () => {
    const [row] = buildCheckInRows(days, [
      move('asha', 'ACT-2', '2026-12-07T09:00:00Z', 'To Do', 'In QA'),
      move('asha', 'ACT-1', '2026-12-07T06:00:00Z', 'In Progress', 'Done'),
      move('asha', 'ACT-1', '2026-12-07T04:00:00Z', 'To Do', 'In Progress'),
      move('bala', 'ACT-1', '2026-12-07T05:00:00Z', 'In Progress', 'Blocked'),
    ]);
    expect(row.tickets[0]).toEqual([
      {
        key: 'ACT-1',
        title: 'Title ACT-1',
        changes: [
          { from: 'To Do', to: 'In Progress' },
          { from: 'In Progress', to: 'Done' },
        ],
      },
      {
        key: 'ACT-2',
        title: 'Title ACT-2',
        changes: [{ from: 'To Do', to: 'In QA' }],
      },
    ]);
    expect(row.tickets[1]).toEqual([]);
    expect(row.counts[0]).toBe(row.tickets[0]!.length);
  });
});

describe('scopeToPeopleList', () => {
  // Mon 7 – Wed 9 Dec, the 9th still to come.
  const days = checkInWeek(
    { from: '2026-12-07', to: '2026-12-09' },
    {},
    1,
    '2026-12-08',
  ).days;
  const person = (over: Partial<ResolvedPerson>): ResolvedPerson => ({
    id: 'p1',
    name: 'Person',
    jiraAccountId: null,
    status: 'matched',
    accountKeys: [],
    jiraNames: [],
    developer: null,
    suppressed: null,
    suggestions: [],
    ...over,
  });
  const move = (
    jiraLogin: string,
    ticket: string,
    at: string,
    developer?: string,
  ): ListedMove => ({
    person: developer ?? jiraLogin,
    displayName: jiraLogin,
    externalKey: ticket,
    title: `Title ${ticket}`,
    fromStatus: 'To Do',
    toStatus: 'Done',
    transitionedAt: new Date(at),
    jiraLogin,
    developer,
  });

  const all = (...ids: string[]) => new Set(ids);

  it('credits a move to the entry owning its Jira account, under the name on the list', () => {
    const out = scopeToPeopleList({
      days,
      people: [person({ id: 'a', name: 'Asha', accountKeys: ['login:acc-a'] })],
      moves: [
        move('acc-a', 'ACT-1', '2026-12-07T04:00:00Z'),
        move('acc-a', 'ACT-2', '2026-12-07T05:00:00Z'),
      ],
      involved: all('a'),
    });
    expect(out.rows).toMatchObject([
      {
        developer: 'person:a',
        displayName: 'Asha',
        status: 'matched',
        counts: [2, 0, null],
        total: 2,
      },
    ]);
    expect(out.rows[0].tickets[0]!.map((t) => t.key)).toEqual([
      'ACT-1',
      'ACT-2',
    ]);
    expect(out.transitionsUncounted).toBe(0);
  });

  it('falls back to the developer bridge for an account never seen as assignee or worklog author', () => {
    const out = scopeToPeopleList({
      days,
      people: [
        person({
          id: 'a',
          name: 'Asha',
          accountKeys: ['login:acc-a'],
          developer: 'dev-asha',
        }),
      ],
      moves: [move('acc-other', 'ACT-1', '2026-12-07T04:00:00Z', 'dev-asha')],
      involved: all('a'),
    });
    expect(out.rows[0]).toMatchObject({ developer: 'dev-asha', total: 1 });
  });

  // 2026-12-21: rows are only the listed people involved in the selected
  // projects' sprint tickets; a quiet but involved person still reads 0.
  it('shows involved entries only — an involved one with no moves reads 0 — and counts the rest', () => {
    const out = scopeToPeopleList({
      days,
      people: [
        person({ id: 'z', name: 'Aaron', status: 'ambiguous' }),
        person({ id: 'q', name: 'Quiet', accountKeys: ['login:q'] }),
        person({ id: 'b', name: 'Busy', accountKeys: ['login:b'] }),
        person({ id: 'o', name: 'Other Project', accountKeys: ['login:o'] }),
      ],
      moves: [move('b', 'ACT-1', '2026-12-08T04:00:00Z')],
      involved: all('q', 'b'),
    });
    expect(out.rows.map((r) => [r.displayName, r.counts, r.total])).toEqual([
      ['Busy', [0, 1, null], 1],
      ['Quiet', [0, 0, null], 0],
    ]);
    expect(out.roster).toEqual({
      listed: 4,
      shown: 2,
      gaps: 1,
      notInvolved: 1,
      suppressed: 0,
    });
  });

  it('counts a suppressed entry and never names it; its moves are uncounted', () => {
    const out = scopeToPeopleList({
      days,
      people: [
        person({
          id: 'w',
          name: 'Withheld',
          accountKeys: ['login:w'],
          suppressed: 'watchlist',
        }),
      ],
      moves: [move('w', 'ACT-1', '2026-12-07T04:00:00Z')],
      involved: all('w'),
    });
    expect(out.rows).toEqual([]);
    expect(out.roster).toEqual({
      listed: 1,
      shown: 0,
      gaps: 0,
      notInvolved: 0,
      suppressed: 1,
    });
    expect(out.transitionsUncounted).toBe(1);
  });

  it('never shows or credits a conflicting entry, even through the developer bridge', () => {
    const out = scopeToPeopleList({
      days,
      people: [
        person({
          id: 'c1',
          name: 'One',
          status: 'conflict',
          developer: 'dev-x',
        }),
        person({
          id: 'c2',
          name: 'Two',
          status: 'conflict',
          developer: 'dev-x',
        }),
      ],
      moves: [move('x', 'ACT-1', '2026-12-07T04:00:00Z', 'dev-x')],
      involved: all('c1', 'c2'),
    });
    expect(out.rows).toEqual([]);
    expect(out.roster.gaps).toBe(2);
    expect(out.transitionsUncounted).toBe(1);
  });
});

describe('involvedEntryIds', () => {
  const person = (over: Partial<ResolvedPerson>): ResolvedPerson => ({
    id: 'p1',
    name: 'Person',
    jiraAccountId: null,
    status: 'matched',
    accountKeys: [],
    jiraNames: [],
    developer: null,
    suppressed: null,
    suggestions: [],
    ...over,
  });
  const people = [
    person({ id: 'a', accountKeys: ['login:acc-a'] }),
    person({ id: 'b', accountKeys: ['login:acc-b'], developer: 'dev-b' }),
    person({ id: 'n', accountKeys: ['name:quietone'] }),
    person({ id: 'g', status: 'unmatched', developer: 'dev-g' }),
    person({
      id: 's',
      accountKeys: ['login:acc-s'],
      suppressed: 'excluded',
    }),
    person({ id: 'u', accountKeys: ['login:acc-u'] }),
  ];

  it('matches by Jira account, then by the developer it bridges to', () => {
    expect(
      involvedEntryIds(people, [
        { login: 'acc-a', name: 'Asha' },
        { login: 'acc-other', name: null, developer: 'dev-b' },
        { login: null, name: 'Quiet One' },
      ]),
    ).toEqual(new Set(['a', 'b', 'n']));
  });

  it('never involves a gap or a suppressed entry, nor anyone not on the list', () => {
    expect(
      involvedEntryIds(people, [
        { login: 'acc-g', name: null, developer: 'dev-g' },
        { login: 'acc-s', name: null },
        { login: 'acc-stranger', name: 'Stranger' },
      ]),
    ).toEqual(new Set());
  });
});
