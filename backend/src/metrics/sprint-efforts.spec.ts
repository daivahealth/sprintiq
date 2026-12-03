import { BuildEffortsInput, buildEfforts } from './sprint-efforts';
import { ResolvedPerson } from './sprint-health-people';

const DAYS = ['2026-11-17', '2026-11-18', '2026-11-19'];

function person(
  id: string,
  name: string,
  overrides: Partial<ResolvedPerson> = {},
): ResolvedPerson {
  return {
    id,
    name,
    jiraAccountId: null,
    status: 'matched',
    accountKeys: [`login:acc-${id}`],
    jiraNames: [name],
    developer: id,
    suppressed: null,
    suggestions: [],
    ...overrides,
  };
}

function input(overrides: Partial<BuildEffortsInput> = {}): BuildEffortsInput {
  return {
    days: DAYS,
    sprintFrom: '2026-11-17',
    sprintTo: '2026-11-19',
    rule: 'RULE',
    people: [person('asha', 'Asha Rao'), person('bala', 'Bala Iyer')],
    worklogs: [],
    itemsInScope: 4,
    itemsWithoutWorklogSnapshot: 1,
    ...overrides,
  };
}

const log = (
  login: string | null,
  startedAt: string,
  seconds: number,
  name: string | null = null,
) => ({
  authorLogin: login,
  authorName: name,
  authorEmail: null,
  startedAt: new Date(startedAt),
  timeSpentSeconds: seconds,
});

describe('buildEfforts', () => {
  it('shows everyone on the list, A–Z by the name on the list — never by any figure, and no cap', () => {
    const ids = Array.from(
      { length: 77 },
      (_, i) => `p${String(i).padStart(2, '0')}`,
    );
    const view = buildEfforts(
      input({
        // List order deliberately reversed: the order must follow the names.
        people: [...ids].reverse().map((id) => person(id, id.toUpperCase())),
        // The busiest person sorts last and must still not jump the queue.
        worklogs: [log('acc-p76', '2026-11-18T10:00:00+05:30', 36_000)],
      }),
    );
    expect(view.rows).toHaveLength(77);
    expect(view.rows.map((r) => r.id)).toEqual(ids);
    expect(view.rows[76].effortSeconds).toEqual([0, 36_000, 0]);
    expect(view.roster).toEqual({
      listed: 77,
      shown: 77,
      gaps: 0,
      suppressed: 0,
    });
  });

  it('counts but never names suppressed people', () => {
    const view = buildEfforts(
      input({
        people: [
          person('asha', 'Asha Rao'),
          person('bala', 'Bala Iyer', { suppressed: 'watchlist' }),
          person('bot', 'Build Bot', { suppressed: 'bot' }),
        ],
        worklogs: [log('acc-bala', '2026-11-17T10:00:00+05:30', 600)],
      }),
    );
    expect(view.rows.map((r) => r.id)).toEqual(['asha']);
    expect(view.roster).toMatchObject({ listed: 3, shown: 1, suppressed: 2 });
    // A suppressed person's hours are not shown anywhere — and their worklog
    // is disclosed only as one by someone not on the page.
    expect(view.disclosures.worklogsUncounted).toBe(1);
  });

  it('shows an entry with no settled Jira account as a gap — a null series, never a row of zeros', () => {
    const view = buildEfforts(
      input({
        people: [
          person('asha', 'Asha Rao'),
          person('cyra', 'Cyra', {
            status: 'unmatched',
            accountKeys: [],
            developer: null,
          }),
          person('dev', 'Dev', {
            status: 'ambiguous',
            accountKeys: [],
            developer: null,
          }),
        ],
      }),
    );
    expect(view.rows.find((r) => r.id === 'cyra')).toMatchObject({
      status: 'unmatched',
      effortSeconds: null,
    });
    expect(view.rows.find((r) => r.id === 'dev')?.effortSeconds).toBeNull();
    expect(view.rows.find((r) => r.id === 'asha')?.effortSeconds).toEqual([
      0, 0, 0,
    ]);
    expect(view.roster).toMatchObject({ shown: 3, gaps: 2 });
  });

  it('buckets hours by the IST day the work was started', () => {
    const view = buildEfforts(
      input({
        worklogs: [
          // 23:30 IST on the 17th is 18:00 UTC — still the 17th's column.
          log('acc-asha', '2026-11-17T18:00:00.000Z', 1800),
          // 00:30 IST on the 18th is 19:00 UTC on the 17th — the 18th's column.
          log('acc-asha', '2026-11-17T19:00:00.000Z', 3600),
          log('acc-asha', '2026-11-19T10:00:00+05:30', 600),
        ],
      }),
    );
    expect(view.rows[0].effortSeconds).toEqual([1800, 3600, 600]);
  });

  it('sums every account the entry matched — one person, two Jira accounts', () => {
    const view = buildEfforts(
      input({
        people: [
          person('asha', 'Asha Rao', {
            accountKeys: ['login:acc-asha', 'login:acc-asha-2'],
          }),
        ],
        worklogs: [
          log('acc-asha', '2026-11-17T10:00:00+05:30', 600),
          log('acc-asha-2', '2026-11-17T11:00:00+05:30', 1200),
        ],
      }),
    );
    expect(view.rows[0].effortSeconds).toEqual([1800, 0, 0]);
  });

  it('matches a worklog with no account id by its author name key', () => {
    const view = buildEfforts(
      input({
        people: [person('asha', 'Asha Rao', { accountKeys: ['name:asharao'] })],
        worklogs: [log(null, '2026-11-17T10:00:00+05:30', 60, 'ASHA RAO')],
      }),
    );
    expect(view.rows[0].effortSeconds).toEqual([60, 0, 0]);
  });

  it('ignores worklogs outside the shown days — a carried-over item’s earlier time is not this sprint’s', () => {
    const view = buildEfforts(
      input({ worklogs: [log('acc-asha', '2026-11-10T10:00:00+05:30', 7200)] }),
    );
    expect(view.rows[0].effortSeconds).toEqual([0, 0, 0]);
    expect(view.disclosures.worklogsUncounted).toBe(0);
  });

  it('discloses worklogs counted in no row', () => {
    const view = buildEfforts(
      input({
        worklogs: [
          log('acc-stranger', '2026-11-17T10:00:00+05:30', 60),
          log('acc-asha', '2026-11-17T10:00:00+05:30', 60),
        ],
      }),
    );
    expect(view.disclosures.worklogsUncounted).toBe(1);
  });

  it('reports effort logged only — no per-person figure beyond hours', () => {
    const view = buildEfforts(
      input({ worklogs: [log('acc-bala', '2026-11-18T11:00:00+05:30', 900)] }),
    );
    expect(Object.keys(view.rows[0]).sort()).toEqual([
      'displayName',
      'effortSeconds',
      'id',
      'status',
    ]);
    expect(view.rows.find((r) => r.id === 'bala')?.effortSeconds).toEqual([
      0, 900, 0,
    ]);
  });

  it('carries the rule and the collection disclosures through', () => {
    const view = buildEfforts(input());
    expect(view.rule).toBe('RULE');
    expect(view.disclosures).toMatchObject({
      itemsInScope: 4,
      itemsWithoutWorklogSnapshot: 1,
    });
  });
});
