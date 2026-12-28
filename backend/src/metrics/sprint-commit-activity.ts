import { isLegacyRepoId } from '../common/github-repo-ref';
import { jiraSourceKeyOf } from '../correlation/developer-identity.util';
import {
  extractJiraKeyCandidates,
  extractJiraKeys,
} from '../correlation/jira-key.util';
import { isJiraDone } from '../modules/planning/planning.service';
import { TicketLinkSource } from './developer-tickets';
import { ResolvedPerson, listMembership } from './sprint-health-people';

/**
 * The rules behind Sprint Health's five Code Commit Activity tiles, as signed
 * off on 2026-12-21 (METRICS.md `sprint_commit_activity`). Pure, so the board
 * and the sprint verification run (ADR-0017) count with the same code.
 *
 *  1. "of N assigned": assignees of the sprint's Sub-tasks and Bugs, plus
 *     issues carried over from an earlier sprint that were open during the
 *     sprint window and belong to a project in scope.
 *  2. People: when Sprint Health's People list has entries, only listed
 *     people count, on both sides (ADR-0014 amendment 2026-12-21).
 *  3. Commits: the key in the branch the commit was first seen on decides;
 *     only when that branch names no ticket does the commit message.
 *  4. PRs: every PR opened in the window whose title or branch names a sprint
 *     ticket — open, merged and closed alike.
 *  5/6. Reviews: any review counts; first review = the earliest review.
 *  7. Window: the sprint's current dates as SprintIQ stores them.
 */

/** Issue types whose assignees make up "of N assigned" (collector `TYPE_MAP`). */
export const ASSIGNED_ISSUE_TYPES: ReadonlySet<string> = new Set([
  'subtask',
  'bug',
]);

/** How one commit links to the sprint under rule 3. */
export interface TileCommitLink {
  /** Sprint ticket keys the commit is credited to; empty = not linked. */
  hits: string[];
  /** Which evidence decided: the first-seen branch, or the message. */
  via: TicketLinkSource | null;
  /**
   * The message names a sprint ticket, but the branch names another ticket,
   * so the branch wins and the commit is not linked. Disclosed, not hidden.
   */
  setAsideByBranch: boolean;
}

/**
 * Rule 3 over the keys `ticketKeysByCommit` credited to one commit (merged
 * across its copies): branch keys first; message keys only when the branch
 * named no ticket at all.
 */
export function tileCommitLink(
  keys: ReadonlyMap<string, ReadonlySet<TicketLinkSource>>,
  sprintKeys: ReadonlySet<string>,
): TileCommitLink {
  const branchKeys: string[] = [];
  const messageKeys: string[] = [];
  for (const [key, sources] of keys) {
    if (sources.has('branch')) branchKeys.push(key);
    if (sources.has('message')) messageKeys.push(key);
  }
  if (branchKeys.length > 0) {
    const hits = branchKeys.filter((key) => sprintKeys.has(key));
    return {
      hits,
      via: hits.length > 0 ? 'branch' : null,
      setAsideByBranch:
        hits.length === 0 && messageKeys.some((key) => sprintKeys.has(key)),
    };
  }
  const hits = messageKeys.filter((key) => sprintKeys.has(key));
  return {
    hits,
    via: hits.length > 0 ? 'message' : null,
    setAsideByBranch: false,
  };
}

/**
 * The ticket keys a branch, title or message names, for the tiles and the
 * verifier alike. Besides the strict form, a loosely written key (`act-123`,
 * `ACT-123_fix`) counts when its prefix is a project of the sprint's own
 * tickets — so `release-1` or `utf-8` never reads as "names another ticket".
 */
export function tileKeyReader(
  sprintKeys: Iterable<string>,
): (text: string) => string[] {
  const projects = new Set([...sprintKeys].map((k) => k.split('-')[0]));
  return (text) => [
    ...new Set([
      ...extractJiraKeys({ text }).map((m) => m.key),
      ...extractJiraKeyCandidates(text).filter((k) =>
        projects.has(k.split('-')[0]),
      ),
    ]),
  ];
}

/** Sprint ticket keys a PR's title or branch names (rule 4). */
export function prSprintKeys(
  pr: { title: string; branch: string },
  sprintKeys: ReadonlySet<string>,
  keysOf: (text: string) => string[] = tileKeyReader(sprintKeys),
): string[] {
  return [...new Set([...keysOf(pr.title), ...keysOf(pr.branch)])].filter(
    (key) => sprintKeys.has(key),
  );
}

/** The PR fields the tiles read. */
export interface TilePullRequest {
  repoId: string;
  repoFullName: string;
  externalNumber: string;
  title: string;
  branch: string;
  state: string;
  openedAt: Date | null;
  firstReviewAt: Date | null;
}

/**
 * One row per GitHub PR. A PR collected before and after the repo-identity
 * migration (ADR-0015) can be stored twice — under `legacy:owner/repo` and
 * under the numeric id — and its reviews sit under only one copy. Copies are
 * the same name, number and creation instant; the non-legacy row wins, and
 * the first review is the earliest across copies. A repo recreated under the
 * same name has PRs with the same numbers but other creation times, so those
 * stay apart.
 */
export function distinctPullRequests<T extends TilePullRequest>(
  prs: T[],
): { prs: T[]; collapsed: number } {
  const byKey = new Map<string, T>();
  for (const pr of prs) {
    const key = `${pr.repoFullName.toLowerCase()}#${pr.externalNumber}@${
      pr.openedAt?.getTime() ?? 'none'
    }`;
    const seen = byKey.get(key);
    if (!seen) {
      byKey.set(key, pr);
      continue;
    }
    const keep =
      isLegacyRepoId(seen.repoId) && !isLegacyRepoId(pr.repoId) ? pr : seen;
    const reviews = [seen.firstReviewAt, pr.firstReviewAt].filter(
      (d): d is Date => d !== null,
    );
    const firstReviewAt =
      reviews.length > 0
        ? new Date(Math.min(...reviews.map((d) => d.getTime())))
        : null;
    byKey.set(key, { ...keep, firstReviewAt });
  }
  const out = [...byKey.values()].sort(
    (a, b) =>
      a.repoFullName.localeCompare(b.repoFullName) ||
      Number(a.externalNumber) - Number(b.externalNumber),
  );
  return { prs: out, collapsed: prs.length - out.length };
}

/** A recorded status change, as `planning_issue_status_history` holds it. */
export interface StatusTransition {
  fromCategory: string | null;
  toCategory: string | null;
  transitionedAt: Date;
}

/**
 * Whether an issue was open (not in Jira's done category) at any moment of
 * [from, to] — rule 1's test for a carried-over issue.
 *
 * With recorded transitions: its category at `from` (the last change before
 * it, else the first change's starting category), and every category it
 * entered inside the window. Without them: open unless it is done now and was
 * resolved before the window (or carries no resolution date to say when).
 */
export function wasOpenDuring(
  item: {
    status: string;
    statusCategory: string | null;
    resolvedAt: Date | null;
  },
  transitions: StatusTransition[],
  from: Date,
  to: Date,
): boolean {
  const sorted = [...transitions]
    .filter((t) => t.transitionedAt <= to)
    .sort((a, b) => a.transitionedAt.getTime() - b.transitionedAt.getTime());
  const before = sorted.filter((t) => t.transitionedAt < from);
  const inside = sorted.filter((t) => t.transitionedAt >= from);
  if (sorted.length === 0) {
    if (!isJiraDone(item)) return true;
    return item.resolvedAt !== null && item.resolvedAt >= from;
  }
  const atStart =
    before.length > 0
      ? before[before.length - 1].toCategory
      : (inside[0]?.fromCategory ?? null);
  // A category the catalog no longer knows reads as open: never drop an
  // issue on missing evidence.
  if (atStart !== 'done') return true;
  return inside.some((t) => t.toCategory !== 'done');
}

/** An assignee as the tiles see one: the Jira account, and its bridge. */
export interface TileAssignee {
  /** Jira login (Cloud: accountId) or, failing that, the display name. */
  login: string | null;
  name: string | null;
  /** The canonical developer this account bridges to, if any. */
  developer?: string;
}

/** How the People list shaped "who committed of N assigned". */
export interface CommitActivityRoster {
  /** Active entries on the list. */
  listed: number;
  /** Entries that could be counted: settled and not suppressed. */
  counted: number;
  /** Entries with no settled Jira account — never counted, never zeros. */
  gaps: number;
  /** Bots, admin exclusions, live Watchlist exclusions. Counted, never named. */
  suppressed: number;
  /** Counted entries with no GitHub identity, so no commit can be theirs. */
  withoutGithub: number;
  /** Human committers who are not on the list. */
  committersOffList: number;
  /** Assignees who are not on the list. */
  assigneesOffList: number;
}

/**
 * Rule 2: who committed, and who is assigned, among the people on Sprint
 * Health's People list. A committer is matched by canonical developer; an
 * assignee by Jira account, then by the developer it bridges to — the same
 * order the Daily check-ins grid uses (`scopeToPeopleList`). Returns entry
 * ids, so nothing here names anyone.
 */
export function scopeActivityToPeople(input: {
  committers: ReadonlySet<string>;
  assignees: TileAssignee[];
  people: ResolvedPerson[];
}): {
  committers: Set<string>;
  assignees: Set<string>;
  roster: CommitActivityRoster;
} {
  const membership = listMembership(input.people);
  const committers = new Set<string>();
  let committersOffList = 0;
  for (const developer of input.committers) {
    const owner = membership.byDeveloper.get(developer);
    if (owner) committers.add(owner.id);
    else committersOffList++;
  }
  const assignees = new Set<string>();
  const offList = new Set<string>();
  for (const a of input.assignees) {
    const key = jiraSourceKeyOf({
      login: a.login ?? undefined,
      name: a.name ?? undefined,
    });
    const owner =
      (key ? membership.byAccount.get(key) : undefined) ??
      (a.developer ? membership.byDeveloper.get(a.developer) : undefined);
    if (owner) assignees.add(owner.id);
    else offList.add(a.login ?? a.name ?? '');
  }
  return {
    committers,
    assignees,
    roster: {
      listed: input.people.length,
      counted: membership.settled.length,
      gaps: membership.gaps.length,
      suppressed: membership.suppressed,
      withoutGithub: membership.settled.filter((p) => !p.developer).length,
      committersOffList,
      assigneesOffList: offList.size,
    },
  };
}

/** A PR waiting this long with no first review is flagged as waiting. */
export const REVIEW_WAIT_THRESHOLD_HOURS = 24;

/** The PR-side tiles (rules 4-6) over the linked, de-duplicated PRs. */
export function prTiles(
  prs: TilePullRequest[],
  asOf: Date,
): {
  prsRaised: number;
  prsOpen: number;
  prsMerged: number;
  prsClosed: number;
  prsReviewed: number;
  avgHoursToFirstReview: number | null;
  prsWaitingOver24h: number;
} {
  const reviewed = prs.filter((pr) => pr.firstReviewAt !== null);
  const hours = reviewed
    .filter((pr) => pr.openedAt)
    .map(
      (pr) =>
        (pr.firstReviewAt!.getTime() - pr.openedAt!.getTime()) / 3_600_000,
    );
  const waitMs = REVIEW_WAIT_THRESHOLD_HOURS * 3_600_000;
  return {
    prsRaised: prs.length,
    prsOpen: prs.filter((pr) => pr.state === 'open').length,
    prsMerged: prs.filter((pr) => pr.state === 'merged').length,
    prsClosed: prs.filter((pr) => pr.state === 'closed').length,
    prsReviewed: reviewed.length,
    avgHoursToFirstReview:
      hours.length > 0
        ? Math.round((hours.reduce((s, h) => s + h, 0) / hours.length) * 10) /
          10
        : null,
    // Waiting = still open, never reviewed, opened over 24 hours before asOf.
    // A merged or closed PR is no longer waiting for anyone.
    prsWaitingOver24h: prs.filter(
      (pr) =>
        pr.state === 'open' &&
        pr.firstReviewAt === null &&
        pr.openedAt !== null &&
        asOf.getTime() - pr.openedAt.getTime() > waitMs,
    ).length,
  };
}

/** How one commit's author counts in the committer head-count. */
export interface CommitAttribution {
  /** Canonical developer, else the raw login (`attributeCommit`). */
  developer?: string;
  /** The author resolves through a recorded identity (login or email). */
  mapped: boolean;
  /** Joins the head-count: attributed, and not a bot, deprovisioned or excluded. */
  counted: boolean;
}

/**
 * Who a counted committer or assignee is, as the people counts key them —
 * the same rule for the board and for both sides of a verification run. With
 * entries on the People list: the entry id, or null for someone not on it.
 * With an empty list: the developer (committers) or the Jira account
 * (assignees). Keys never leave the process: runs store evidence refs.
 */
export interface ActivityPeople {
  population: 'people_list' | 'everyone';
  committerKey(developer: string): string | null;
  assigneeKey(assignee: TileAssignee): string | null;
}

export function activityPeople(people: ResolvedPerson[]): ActivityPeople {
  if (people.length === 0) {
    return {
      population: 'everyone',
      committerKey: (developer) => developer,
      assigneeKey: (a) => a.login ?? a.name ?? null,
    };
  }
  const membership = listMembership(people);
  return {
    population: 'people_list',
    committerKey: (developer) =>
      membership.byDeveloper.get(developer)?.id ?? null,
    assigneeKey: (a) => {
      const key = jiraSourceKeyOf({
        login: a.login ?? undefined,
        name: a.name ?? undefined,
      });
      return (
        (key ? membership.byAccount.get(key)?.id : undefined) ??
        (a.developer
          ? membership.byDeveloper.get(a.developer)?.id
          : undefined) ??
        null
      );
    },
  };
}
