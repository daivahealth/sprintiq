import { extractJiraKeys } from '../correlation/jira-key.util';
import { TicketLinkSource } from './developer-tickets';
import { prSprintKeys, tileCommitLink } from './sprint-commit-activity';

/**
 * The comparison behind a sprint verification run (ADR-0017): SprintIQ's
 * records for the five Code Commit Activity tiles against what GitHub and
 * Jira return for the same sprint. Pure — every read happens before, so it is
 * tested record by record.
 *
 * Matching is by identity (SHA, PR ref, issue key, person key), never by
 * totals. A record is called missing or extra only when the part of the source
 * that would hold it was fully read; otherwise it is unverifiable. What is
 * stored per discrepancy is an evidence ref and a cause code — never a name.
 */

export type SprintMetric =
  | 'committers'
  | 'assignees'
  | 'commits'
  | 'prsRaised'
  | 'prsReviewed'
  | 'firstReview';

export const METRIC_BIT: Record<SprintMetric, number> = {
  committers: 1,
  assignees: 2,
  commits: 4,
  prsRaised: 8,
  prsReviewed: 16,
  firstReview: 32,
};

export type ItemCategory =
  | 'missing_in_db'
  | 'only_in_db'
  | 'mismatched'
  | 'pending_sync'
  | 'unverifiable'
  | 'unmapped';

/** Every cause code a run can store, and the category it belongs to. */
export const CODE_CATEGORY = {
  // commits
  not_collected: 'missing_in_db',
  held_not_linked: 'mismatched',
  not_on_github: 'only_in_db',
  not_on_live_branch: 'unverifiable',
  link_differs: 'unverifiable',
  merge_status_differs: 'mismatched',
  committed_at_differs: 'mismatched',
  commit_pending_sync: 'pending_sync',
  commit_unverifiable: 'unverifiable',
  // PRs and reviews
  pr_not_collected: 'missing_in_db',
  pr_stored_not_linked: 'mismatched',
  pr_not_on_github: 'only_in_db',
  pr_title_or_branch_differs: 'mismatched',
  pr_pending_sync: 'pending_sync',
  pr_unverifiable: 'unverifiable',
  state_differs: 'mismatched',
  opened_at_differs: 'mismatched',
  review_not_collected: 'missing_in_db',
  review_not_on_github: 'only_in_db',
  first_review_differs: 'mismatched',
  // people and issues
  committer_missing: 'missing_in_db',
  committer_extra: 'only_in_db',
  assignee_missing: 'missing_in_db',
  assignee_extra: 'only_in_db',
  issue_not_collected: 'missing_in_db',
  carried_over_unlinked: 'missing_in_db',
  issue_not_in_jira_sprint: 'only_in_db',
  assignee_differs: 'mismatched',
  type_differs: 'mismatched',
  issue_unverifiable: 'unverifiable',
  github_unmapped: 'unmapped',
  jira_unmapped: 'unmapped',
} as const satisfies Record<string, ItemCategory>;

export type SprintCode = keyof typeof CODE_CATEGORY;

/** Codes about current-state Jira fields: judged only while the sprint is open. */
const CURRENT_ONLY: ReadonlySet<SprintCode> = new Set<SprintCode>([
  'assignee_missing',
  'assignee_extra',
  'assignee_differs',
  'issue_not_in_jira_sprint',
]);

/** A stored discrepancy: which metrics it touches, why, and the evidence ref. */
export type SprintItem =
  | [number, SprintCode, string]
  | [number, SprintCode, string, Record<string, [unknown, unknown]>];

export type MetricBasis = 'live' | 'reconstructed' | 'current_only';

export interface SprintSummaryRow {
  metric: SprintMetric;
  sprintiq: number | null;
  source: number | null;
  /** source − sprintiq; null when either side is unknown or the basis is current_only. */
  delta: number | null;
  complete: boolean;
  basis: MetricBasis;
}

export interface SprintReconciliation {
  status: 'match' | 'discrepancies' | 'incomplete';
  summary: {
    metrics: SprintSummaryRow[];
    /** Items per code, before the cap. */
    codes: Partial<Record<SprintCode, number>>;
    /** Definition notes: counted, never listed, never in the status. */
    notes: Record<string, number>;
    unmapped: { github: number; jira: number };
  };
  items: SprintItem[];
  itemsTruncated: number;
}

export interface ReconcileSprintInput {
  asOf: Date;
  window: { from: Date; to: Date };
  sprintOpen: boolean;
  sprintKeys: ReadonlySet<string>;
  sprintiq: {
    view: {
      committers: number;
      assignees: number;
      commits: number;
      prsRaised: number;
      prsReviewed: number;
      avgHoursToFirstReview: number | null;
    };
    commits: {
      sha: string;
      repoFullName: string;
      parentCount: number | null;
      committedAt: Date | null;
    }[];
    prs: {
      repoFullName: string;
      externalNumber: string;
      state: string;
      openedAt: Date | null;
      firstReviewAt: Date | null;
    }[];
    /** person key → one commit SHA as evidence. */
    committers: Map<string, string>;
    /** person key → one issue key as evidence. */
    assignees: Map<string, string>;
    issues: {
      key: string;
      type: string;
      assigneeLogin: string | null;
    }[];
  };
  github: {
    commits: {
      sha: string;
      repoFullName: string;
      message: string;
      parentCount: number;
      committedAt: string;
      branches: string[];
      pullRequests: string[];
      authorLogin?: string;
      authorEmail?: string;
    }[];
    prs: {
      repoFullName: string;
      number: string;
      title: string;
      branch: string;
      state: string;
      openedAt: string;
      firstReviewAt?: string;
    }[];
    commitsComplete: boolean;
    prsComplete: boolean;
    /** Repo → the instant SprintIQ has collected through (null = still backfilling). */
    collectedThrough: Record<string, string | null>;
  };
  jira: {
    issues: {
      key: string;
      type: string;
      statusCategory: string | null;
      resolvedAt?: string;
      assigneeAccountId?: string;
    }[];
    complete: boolean;
  };
  /** Source-side people, keyed exactly as the board keys them. */
  people: {
    committers: Map<string, string>;
    assignees: Map<string, string>;
    /** Evidence refs of authors no identity maps (a commit SHA each). */
    unmappedCommitters: string[];
    /** `jira:<accountId>` of assignees no developer bridges to. */
    unmappedAssignees: string[];
  };
  /** Key-only DB reads that separate "stored but not counted" from "never collected". */
  stored: {
    commitShas: ReadonlySet<string>;
    prs: ReadonlyMap<string, { openedAt: Date | null }>;
    issues: ReadonlyMap<string, { sprintExternalId: string | null }>;
    commitLookups: ReadonlyMap<string, 'found' | 'not_found' | 'unverified'>;
  };
  /** Scope-level gaps the reads reported. */
  unverifiedCount: number;
  itemCap?: number;
}

export const DEFAULT_ITEM_CAP = 5000;
/** Instants within a second are the same instant (API rounding). */
const SAME_INSTANT_MS = 1000;
const PRIORITY: ItemCategory[] = [
  'missing_in_db',
  'only_in_db',
  'mismatched',
  'pending_sync',
  'unverifiable',
  'unmapped',
];

export function reconcileSprint(
  input: ReconcileSprintInput,
): SprintReconciliation {
  const items: SprintItem[] = [];
  const notes: Record<string, number> = {};
  const add = (
    metrics: SprintMetric[],
    code: SprintCode,
    ref: string,
    diffs?: Record<string, [unknown, unknown]>,
  ) => {
    const mask = metrics.reduce((m, k) => m | METRIC_BIT[k], 0);
    items.push(diffs ? [mask, code, ref, diffs] : [mask, code, ref]);
  };
  const note = (code: string) => (notes[code] = (notes[code] ?? 0) + 1);
  const { window: win, sprintKeys } = input;
  const inWindow = (at: Date) => at >= win.from && at <= win.to;
  const pendingSync = (repo: string, at: Date) => {
    const through = input.github.collectedThrough[repo];
    return (
      through === null || (through !== undefined && at > new Date(through))
    );
  };

  // ---- Commits ------------------------------------------------------------
  const {
    linked: ghLinked,
    all: ghAll,
    viaMessageOnly: ghViaMessageOnly,
  } = linkGithubCommits(input.github, sprintKeys);
  const ref = (c: { repoFullName: string; sha: string }) =>
    commitEvidence(c.repoFullName, c.sha);
  const sqCommits = new Map(input.sprintiq.commits.map((c) => [c.sha, c]));
  for (const c of input.sprintiq.commits) {
    const gh = ghAll.get(c.sha);
    if (!gh) {
      if (!input.github.commitsComplete) {
        add(['commits'], 'commit_unverifiable', ref(c));
        continue;
      }
      const lookup = input.stored.commitLookups.get(c.sha);
      add(
        ['commits'],
        lookup === 'not_found'
          ? 'not_on_github'
          : lookup === 'found'
            ? 'not_on_live_branch'
            : 'commit_unverifiable',
        ref(c),
      );
      continue;
    }
    if (!ghLinked.has(c.sha)) {
      // First-seen branch is SprintIQ's own observation; GitHub only lists
      // the branches a commit is on now.
      add(['commits'], 'link_differs', ref(c));
      continue;
    }
    const dbMerge = (c.parentCount ?? 0) > 1;
    const ghMerge = gh.parentCount > 1;
    if (dbMerge !== ghMerge) {
      add(['commits', 'committers'], 'merge_status_differs', ref(c), {
        parentCount: [c.parentCount, gh.parentCount],
      });
    }
    const ghAt = new Date(gh.committedAt);
    if (
      c.committedAt &&
      Math.abs(ghAt.getTime() - c.committedAt.getTime()) > SAME_INSTANT_MS
    ) {
      add(['commits'], 'committed_at_differs', ref(c), {
        committedAt: [c.committedAt.toISOString(), gh.committedAt],
      });
    }
  }
  for (const [sha, gh] of ghLinked) {
    if (sqCommits.has(sha)) continue;
    if (input.stored.commitShas.has(sha)) {
      add(
        ['commits'],
        ghViaMessageOnly.has(sha) ? 'held_not_linked' : 'link_differs',
        ref(gh),
      );
    } else if (pendingSync(gh.repoFullName, new Date(gh.committedAt))) {
      add(['commits'], 'commit_pending_sync', ref(gh));
    } else {
      add(['commits', 'committers'], 'not_collected', ref(gh));
    }
  }
  const ghAuthored = [...ghLinked.values()].filter((c) => c.parentCount <= 1);

  // ---- PRs and reviews ---------------------------------------------------
  const ghPrs = new Map(
    input.github.prs.map((p) => [`${p.repoFullName}#${p.number}`, p]),
  );
  const ghLinkedPrs = new Map(
    [...ghPrs].filter(
      ([, p]) =>
        inWindow(new Date(p.openedAt)) &&
        prSprintKeys({ title: p.title, branch: p.branch }, sprintKeys).length >
          0,
    ),
  );
  const sqPrs = new Map(
    input.sprintiq.prs.map((p) => [`${p.repoFullName}#${p.externalNumber}`, p]),
  );
  for (const [ref, pr] of sqPrs) {
    const gh = ghLinkedPrs.get(ref);
    if (!gh) {
      if (!input.github.prsComplete) {
        add(['prsRaised'], 'pr_unverifiable', ref);
      } else if (ghPrs.has(ref)) {
        add(['prsRaised'], 'pr_title_or_branch_differs', ref);
      } else {
        add(['prsRaised'], 'pr_not_on_github', ref);
      }
      continue;
    }
    if (pr.state !== gh.state) {
      add(['prsRaised'], 'state_differs', ref, { state: [pr.state, gh.state] });
    }
    const ghOpened = new Date(gh.openedAt);
    if (
      pr.openedAt &&
      Math.abs(pr.openedAt.getTime() - ghOpened.getTime()) > SAME_INSTANT_MS
    ) {
      add(['prsRaised', 'firstReview'], 'opened_at_differs', ref, {
        openedAt: [pr.openedAt.toISOString(), gh.openedAt],
      });
    }
    const ghReview = gh.firstReviewAt ? new Date(gh.firstReviewAt) : null;
    if (!pr.firstReviewAt && ghReview) {
      add(['prsReviewed', 'firstReview'], 'review_not_collected', ref);
    } else if (pr.firstReviewAt && !ghReview) {
      add(['prsReviewed', 'firstReview'], 'review_not_on_github', ref);
    } else if (
      pr.firstReviewAt &&
      ghReview &&
      Math.abs(pr.firstReviewAt.getTime() - ghReview.getTime()) >
        SAME_INSTANT_MS
    ) {
      add(['firstReview'], 'first_review_differs', ref, {
        firstReviewAt: [pr.firstReviewAt.toISOString(), gh.firstReviewAt],
      });
    }
  }
  for (const [ref, gh] of ghLinkedPrs) {
    if (sqPrs.has(ref)) continue;
    if (input.stored.prs.has(ref)) {
      add(['prsRaised'], 'pr_stored_not_linked', ref);
    } else if (pendingSync(gh.repoFullName, new Date(gh.openedAt))) {
      add(['prsRaised'], 'pr_pending_sync', ref);
    } else {
      add(['prsRaised'], 'pr_not_collected', ref);
    }
  }
  const ghReviewed = [...ghLinkedPrs.values()].filter((p) => p.firstReviewAt);
  const ghHours = ghReviewed.map(
    (p) =>
      (new Date(p.firstReviewAt!).getTime() - new Date(p.openedAt).getTime()) /
      3_600_000,
  );

  // ---- Issues behind "assigned" -------------------------------------------
  const jiraIssues = new Map(
    input.jira.issues
      .filter((i) => i.type === 'subtask' || i.type === 'bug')
      .map((i) => [i.key, i]),
  );
  const sqIssues = new Map(input.sprintiq.issues.map((i) => [i.key, i]));
  for (const [key, jira] of jiraIssues) {
    const sq = sqIssues.get(key);
    if (sq) {
      if (
        (sq.assigneeLogin ?? undefined) !==
        (jira.assigneeAccountId ?? undefined)
      ) {
        add(['assignees'], 'assignee_differs', key);
      }
      continue;
    }
    // Jira's `sprint = X` keeps issues finished before the sprint began, and
    // issues later carried away: rule 1 counts neither, by definition.
    const doneBefore =
      jira.statusCategory === 'done' &&
      (!jira.resolvedAt || new Date(jira.resolvedAt) < win.from);
    if (doneBefore) {
      note('done_before_window');
      continue;
    }
    const stored = input.stored.issues.get(key);
    if (!stored) add(['assignees'], 'issue_not_collected', key);
    else add(['assignees'], 'carried_over_unlinked', key);
  }
  if (input.jira.complete) {
    for (const [key, sq] of sqIssues) {
      if (jiraIssues.has(key)) continue;
      const jiraType = input.jira.issues.find((i) => i.key === key)?.type;
      if (jiraType && jiraType !== sq.type) {
        add(['assignees'], 'type_differs', key, { type: [sq.type, jiraType] });
      } else {
        add(['assignees'], 'issue_not_in_jira_sprint', key);
      }
    }
  } else {
    for (const key of sqIssues.keys()) {
      if (!jiraIssues.has(key)) add(['assignees'], 'issue_unverifiable', key);
    }
  }

  // ---- People ---------------------------------------------------------------
  const diffPeople = (
    sq: Map<string, string>,
    source: Map<string, string>,
    complete: boolean,
    metric: SprintMetric,
    missing: SprintCode,
    extra: SprintCode,
  ) => {
    for (const [person, evidence] of source) {
      if (!sq.has(person)) add([metric], missing, evidence);
    }
    if (!complete) return;
    for (const [person, evidence] of sq) {
      if (!source.has(person)) add([metric], extra, evidence);
    }
  };
  diffPeople(
    input.sprintiq.committers,
    input.people.committers,
    input.github.commitsComplete,
    'committers',
    'committer_missing',
    'committer_extra',
  );
  diffPeople(
    input.sprintiq.assignees,
    input.people.assignees,
    input.jira.complete,
    'assignees',
    'assignee_missing',
    'assignee_extra',
  );
  for (const ref of input.people.unmappedCommitters) {
    add(['committers'], 'github_unmapped', ref);
  }
  for (const ref of input.people.unmappedAssignees) {
    add(['assignees'], 'jira_unmapped', ref);
  }

  // ---- Summary and status -------------------------------------------------
  const closedBasis: MetricBasis = input.sprintOpen ? 'live' : 'reconstructed';
  const row = (
    metric: SprintMetric,
    sprintiq: number | null,
    source: number | null,
    complete: boolean,
    basis: MetricBasis,
  ): SprintSummaryRow => ({
    metric,
    sprintiq,
    source,
    delta:
      sprintiq === null || source === null || basis === 'current_only'
        ? null
        : Math.round((source - sprintiq) * 10) / 10,
    complete,
    basis,
  });
  const v = input.sprintiq.view;
  const metrics: SprintSummaryRow[] = [
    row(
      'committers',
      v.committers,
      input.people.committers.size,
      input.github.commitsComplete,
      closedBasis,
    ),
    row(
      'assignees',
      v.assignees,
      input.people.assignees.size,
      input.jira.complete,
      input.sprintOpen ? 'live' : 'current_only',
    ),
    row(
      'commits',
      v.commits,
      ghAuthored.length,
      input.github.commitsComplete,
      closedBasis,
    ),
    row(
      'prsRaised',
      v.prsRaised,
      ghLinkedPrs.size,
      input.github.prsComplete,
      closedBasis,
    ),
    row(
      'prsReviewed',
      v.prsReviewed,
      ghReviewed.length,
      input.github.prsComplete,
      closedBasis,
    ),
    row(
      'firstReview',
      v.avgHoursToFirstReview,
      ghHours.length > 0
        ? Math.round(
            (ghHours.reduce((s, h) => s + h, 0) / ghHours.length) * 10,
          ) / 10
        : null,
      input.github.prsComplete,
      closedBasis,
    ),
  ];

  const codes: Partial<Record<SprintCode, number>> = {};
  for (const [, code] of items) codes[code] = (codes[code] ?? 0) + 1;
  const actionable = items.some(([, code]) => {
    const category = CODE_CATEGORY[code];
    if (
      category !== 'missing_in_db' &&
      category !== 'only_in_db' &&
      category !== 'mismatched'
    ) {
      return false;
    }
    return input.sprintOpen || !CURRENT_ONLY.has(code);
  });
  const status: SprintReconciliation['status'] = actionable
    ? 'discrepancies'
    : input.unverifiedCount > 0 ||
        metrics.some((m) => !m.complete) ||
        items.some(([, code]) => CODE_CATEGORY[code] === 'unverifiable')
      ? 'incomplete'
      : 'match';

  const cap = input.itemCap ?? DEFAULT_ITEM_CAP;
  const ranked = [...items].sort(
    (a, b) =>
      PRIORITY.indexOf(CODE_CATEGORY[a[1]]) -
      PRIORITY.indexOf(CODE_CATEGORY[b[1]]),
  );
  return {
    status,
    summary: {
      metrics,
      codes,
      notes,
      unmapped: {
        github: input.people.unmappedCommitters.length,
        jira: input.people.unmappedAssignees.length,
      },
    },
    items: ranked.slice(0, cap),
    itemsTruncated: Math.max(0, ranked.length - cap),
  };
}

/** A commit's evidence ref: `owner/repo@sha` — the repository says where to read it. */
export const commitEvidence = (repoFullName: string, sha: string) =>
  `${repoFullName}@${sha}`;

/**
 * GitHub's side of rule 3. GitHub cannot say which branch a commit was first
 * seen on, so every branch that holds it now — and the head branch of every
 * PR that carries it — stands in for that one branch.
 */
export function linkGithubCommits<
  C extends {
    sha: string;
    message: string;
    branches: string[];
    pullRequests: string[];
  },
>(
  github: {
    commits: C[];
    prs: { repoFullName: string; number: string; branch: string }[];
  },
  sprintKeys: ReadonlySet<string>,
): {
  linked: Map<string, C>;
  all: Map<string, C>;
  viaMessageOnly: Set<string>;
} {
  const prBranch = new Map(
    github.prs.map((p) => [`${p.repoFullName}#${p.number}`, p.branch]),
  );
  const linked = new Map<string, C>();
  const all = new Map<string, C>();
  const viaMessageOnly = new Set<string>();
  for (const c of github.commits) {
    all.set(c.sha, c);
    const keys = new Map<string, Set<TicketLinkSource>>();
    const addKey = (key: string, source: TicketLinkSource) =>
      keys.set(key, new Set([...(keys.get(key) ?? []), source]));
    for (const m of extractJiraKeys({ text: c.message })) {
      addKey(m.key, 'message');
    }
    const branches = [
      ...c.branches,
      ...c.pullRequests
        .map((ref) => prBranch.get(ref))
        .filter((b): b is string => Boolean(b)),
    ];
    for (const b of branches) {
      for (const m of extractJiraKeys({ text: b })) addKey(m.key, 'branch');
    }
    const link = tileCommitLink(keys, sprintKeys);
    if (link.hits.length > 0) {
      linked.set(c.sha, c);
      if (link.via === 'message') viaMessageOnly.add(c.sha);
    }
  }
  return { linked, all, viaMessageOnly };
}

/** The rules a run states beside its result — what "match" means. */
export const SPRINT_VERIFICATION_RULES: string[] = [
  'Every tile is checked record by record under the rules signed off on 2026-12-21 (METRICS.md sprint_commit_activity): commits by SHA, PRs by repository and number, issues by key, people by the same People-list keying the board uses.',
  'A record is called missing or extra only when the part of GitHub or Jira that would hold it was fully read; otherwise it is unverifiable.',
  'GitHub cannot say which branch a commit was first seen on, only which branches hold it now, so a commit linked differently by branch is "link differs", not an error.',
  'For a closed sprint, assignees and sprint membership are Jira’s current state: they are shown, but not judged.',
  'Jira issues finished before the sprint began are counted as a note, not a discrepancy: the tile does not count them by definition.',
  'Runs store identifiers and cause codes only; Jira and GitHub records are read live when you open one, and never stored.',
];
