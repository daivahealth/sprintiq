import {
  buildCheckInRows,
  checkInWeek,
  sprintDateBounds,
} from './sprint-check-ins';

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
  // 2026-12-06 is a Sunday.
  const sprint = { from: '2026-12-06', to: '2026-12-19' };

  it('gives a 14-day sprint starting on a Sunday two Sunday-to-Saturday pages', () => {
    const first = checkInWeek(sprint, {}, 1, TODAY);
    expect(first).toMatchObject({ page: 1, pageCount: 2 });
    expect(first.days.map((d) => d.date)).toEqual([
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
    ]);
    expect(first.days.every((d) => d.counted)).toBe(true);

    const second = checkInWeek(sprint, {}, 2, TODAY);
    expect(second).toMatchObject({ page: 2, pageCount: 2 });
    expect(second.days[0].date).toBe('2026-12-13');
    expect(second.days[6].date).toBe('2026-12-19');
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

  it('keeps Sunday-to-Saturday columns for a midweek start, marking days outside the sprint', () => {
    // Wed 9 Dec – Tue 22 Dec: 14 days touching three calendar weeks.
    const midweek = { from: '2026-12-09', to: '2026-12-22' };
    const first = checkInWeek(midweek, {}, 1, TODAY);
    expect(first.pageCount).toBe(3);
    expect(first.days[0]).toEqual({ date: '2026-12-06', counted: false });
    expect(first.days[3]).toEqual({ date: '2026-12-09', counted: true });
    const last = checkInWeek(midweek, {}, 3, TODAY);
    expect(last.days.map((d) => d.counted)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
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
      expect(week.days.filter((d) => d.counted)).toEqual([
        { date: day, counted: true },
      ]);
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
    expect(week.days.map((d) => d.counted)).toEqual([
      false,
      false,
      true,
      true,
      false,
      false,
      false,
    ]);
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
        counts: [null, 2, 0, 0, 0, 0, 0],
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
    expect(rows[0].counts).toEqual([null, 1, 1, 0, 0, 0, 0]);
  });

  it('leaves days outside the range null and lists nobody who moved only then', () => {
    expect(
      buildCheckInRows(days, [move('asha', 'ACT-1', '2026-12-06T06:00:00Z')]),
    ).toEqual([]);
  });

  // The list behind each number: it has to hold exactly the tickets counted.
  it('lists each counted ticket once with its status changes in time order', () => {
    const [row] = buildCheckInRows(days, [
      move('asha', 'ACT-2', '2026-12-07T09:00:00Z', 'To Do', 'In QA'),
      move('asha', 'ACT-1', '2026-12-07T06:00:00Z', 'In Progress', 'Done'),
      move('asha', 'ACT-1', '2026-12-07T04:00:00Z', 'To Do', 'In Progress'),
      move('bala', 'ACT-1', '2026-12-07T05:00:00Z', 'In Progress', 'Blocked'),
    ]);
    expect(row.tickets[0]).toBeNull();
    expect(row.tickets[1]).toEqual([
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
    expect(row.tickets[2]).toEqual([]);
    expect(row.counts[1]).toBe(row.tickets[1]!.length);
  });
});
