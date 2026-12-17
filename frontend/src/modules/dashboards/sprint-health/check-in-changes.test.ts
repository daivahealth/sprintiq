import { describe, expect, it } from 'vitest';
import { statusPaths } from './check-in-changes';

describe('statusPaths', () => {
  it('joins consecutive changes into one path', () => {
    expect(
      statusPaths([
        { from: 'To Do', to: 'In Progress' },
        { from: 'In Progress', to: 'Done' },
      ]),
    ).toEqual([['To Do', 'In Progress', 'Done']]);
  });

  // Someone else moved it in between: joining would claim a change this
  // person never made.
  it('starts a new path where the statuses do not meet', () => {
    expect(
      statusPaths([
        { from: 'To Do', to: 'In Progress' },
        { from: 'Blocked', to: 'Done' },
      ]),
    ).toEqual([
      ['To Do', 'In Progress'],
      ['Blocked', 'Done'],
    ]);
  });

  it('says so when Jira recorded no earlier status', () => {
    expect(statusPaths([{ from: null, to: 'To Do' }])).toEqual([['No status', 'To Do']]);
  });
});
