import { buildTimeline, generationAt } from './repo-timeline';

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
