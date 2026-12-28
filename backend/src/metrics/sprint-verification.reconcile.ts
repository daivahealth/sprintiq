import { TicketLinkSource } from './developer-tickets';
import {
  prSprintKeys,
  tileCommitLink,
  tileKeyReader,
} from './sprint-commit-activity';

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
  pr_repo_not_collected: 'unverifiable',
  pr_change_pending: 'pending_sync',
  state_differs: 'mismatched',
  opened_at_differs: 'mismatched',
  review_not_collected: 'missing_in_db',
  review_not_on_github: 'only_in_db',
  first_review_differs: 'mismatched',
  // people and issues
  committer_missing: 'missing_in_db',
  committer_extra: 'only_in_db',
  committer_pending_sync: 'pending_sync',
  committer_unverifiable: 'unverifiable',
  assignee_missing: 'missing_in_db',
  assignee_extra: 'only_in_db',
  assignee_pending_sync: 'pending_sync',
  assignee_unverifiable: 'unverifiable',
  issue_pending_sync: 'pending_sync',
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
  /** source − sprintiq; null when either side is unknown or only partly read, or the basis is current_only. */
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
    /** False when the stored commits hit the read limit, so some were not counted. */
    commitsComplete: boolean;
    /** person key → the refs of every commit that counts them. */
    committers: Map<string, string[]>;
    /** person key → the keys of every issue that counts them. */
    assignees: Map<string, string[]>;
    /** SHA → the branch SprintIQ first saw it on (several when tied or copied). */
    firstSeenBranches: ReadonlyMap<string, string[]>;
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
      endedAt?: string;
      updatedAt?: string;
      firstReviewAt?: string;
    }[];
    commitsComplete: boolean;
    /** Repositories whose commits were only partly read; `all` when unknown. */
    partlyRead: ReadonlySet<string> | 'all';
    prsComplete: boolean;
    /**
     * Repo → the instant SprintIQ has read it up to (null = still
     * backfilling). A repository absent here is no longer collected.
     */
    syncedThrough: Record<string, string | null>;
  };
  jira: {
    issues: {
      key: string;
      type: string;
      statusCategory: string | null;
      resolvedAt?: string;
      categoryChangedAt?: string;
      assigneeAccountId?: string;
      updatedAt?: string;
    }[];
    complete: boolean;
    /** SprintIQ's last successful Jira sync. */
    syncedThrough: string | null;
  };
  /** Source-side people, keyed exactly as the board keys them. */
  people: {
    committers: Map<string, string[]>;
    assignees: Map<string, string[]>;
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
/** A change this close before a sync finished may have missed it: a sync takes minutes. */
const SYNC_GRACE_MS = 10 * 60_000;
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
  const after = (at: string | Date | undefined, through: string | null) =>
    at !== undefined &&
    new Date(at).getTime() > new Date(through ?? 0).getTime() - SYNC_GRACE_MS;
  const pendingSync = (repo: string, at: string | Date | undefined) => {
    const through = input.github.syncedThrough[repo];
    return through !== undefined && after(at, through);
  };
  const partlyRead = (repo: string) =>
    input.github.partlyRead === 'all' || input.github.partlyRead.has(repo);
  /** Records found pending or uncheckable: a person resting only on these is too. */
  const unsettled = new Map<string, 'pending_sync' | 'unverifiable'>();
  const addRecord = (
    metrics: SprintMetric[],
    code: SprintCode,
    ref: string,
  ) => {
    const category = CODE_CATEGORY[code];
    if (category === 'pending_sync' || category === 'unverifiable') {
      unsettled.set(ref, category);
    }
    add(metrics, code, ref);
  };

  // ---- Commits ------------------------------------------------------------
  const {
    linked: ghLinked,
    all: ghAll,
    unclear: ghUnclear,
  } = linkGithubCommits(
    input.github,
    sprintKeys,
    input.sprintiq.firstSeenBranches,
  );
  const ref = (c: { repoFullName: string; sha: string }) =>
    commitEvidence(c.repoFullName, c.sha);
  const sqCommits = new Map(input.sprintiq.commits.map((c) => [c.sha, c]));
  for (const c of input.sprintiq.commits) {
    const gh = ghAll.get(c.sha);
    if (!gh) {
      if (partlyRead(c.repoFullName)) {
        addRecord(['commits'], 'commit_unverifiable', ref(c));
        continue;
      }
      const lookup = input.stored.commitLookups.get(c.sha);
      addRecord(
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
      // SprintIQ recorded no branch and went by the message; the branches
      // GitHub lists name other tickets, and it cannot say which came first.
      addRecord(['commits'], 'link_differs', ref(c));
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
      addRecord(
        ['commits'],
        !input.sprintiq.commitsComplete
          ? 'commit_unverifiable'
          : 'held_not_linked',
        ref(gh),
      );
    } else if (pendingSync(gh.repoFullName, gh.committedAt)) {
      addRecord(['commits'], 'commit_pending_sync', ref(gh));
    } else {
      // A merge is never a counted commit; it only marks who committed.
      add(
        gh.parentCount > 1 ? ['committers'] : ['commits', 'committers'],
        'not_collected',
        ref(gh),
      );
    }
  }
  for (const [sha, gh] of ghUnclear) {
    if (sqCommits.has(sha)) continue;
    if (input.stored.commitShas.has(sha)) note('commits_with_unclear_ticket');
    else if (!pendingSync(gh.repoFullName, gh.committedAt)) {
      addRecord(['commits'], 'link_differs', ref(gh));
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
      const seen = ghPrs.get(ref);
      if (seen) {
        add(
          ['prsRaised'],
          pendingSync(pr.repoFullName, seen.updatedAt)
            ? 'pr_change_pending'
            : 'pr_title_or_branch_differs',
          ref,
        );
      } else if (!(pr.repoFullName in input.github.syncedThrough)) {
        add(['prsRaised'], 'pr_repo_not_collected', ref);
      } else if (!input.github.prsComplete) {
        add(['prsRaised'], 'pr_unverifiable', ref);
      } else {
        add(['prsRaised'], 'pr_not_on_github', ref);
      }
      continue;
    }
    if (pr.state !== gh.state) {
      add(
        ['prsRaised'],
        pendingSync(pr.repoFullName, gh.endedAt ?? gh.updatedAt)
          ? 'pr_change_pending'
          : 'state_differs',
        ref,
        { state: [pr.state, gh.state] },
      );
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
      add(
        ['prsReviewed', 'firstReview'],
        pendingSync(pr.repoFullName, gh.firstReviewAt)
          ? 'pr_change_pending'
          : 'review_not_collected',
        ref,
      );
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
    } else if (pendingSync(gh.repoFullName, gh.openedAt)) {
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
        addRecord(
          ['assignees'],
          after(jira.updatedAt, input.jira.syncedThrough)
            ? 'issue_pending_sync'
            : 'assignee_differs',
          key,
        );
      }
      continue;
    }
    // Jira's `sprint = X` keeps issues finished before the sprint began:
    // rule 1 does not count a carried-over one, by definition.
    if (doneBeforeWindow(jira, win.from)) {
      note('done_before_window');
      continue;
    }
    const stored = input.stored.issues.get(key);
    if (after(jira.updatedAt, input.jira.syncedThrough)) {
      addRecord(['assignees'], 'issue_pending_sync', key);
    } else if (!stored) add(['assignees'], 'issue_not_collected', key);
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
      if (!jiraIssues.has(key))
        addRecord(['assignees'], 'issue_unverifiable', key);
    }
  }

  // ---- People ---------------------------------------------------------------
  // A person is only as certain as the records that count them: someone whose
  // every commit is waiting for a sync, or could not be checked, is that too.
  const diffPeople = (
    sq: Map<string, string[]>,
    source: Map<string, string[]>,
    metric: SprintMetric,
    codes: Record<'missing' | 'extra' | 'pending' | 'unverifiable', SprintCode>,
  ) => {
    const judge = (evidence: string[], settled: SprintCode) => {
      const certain = evidence.find((r) => !unsettled.has(r));
      if (certain) return add([metric], settled, certain);
      const pending = evidence.find((r) => unsettled.get(r) === 'pending_sync');
      if (pending) return add([metric], codes.pending, pending);
      add([metric], codes.unverifiable, evidence[0]);
    };
    for (const [person, evidence] of source) {
      if (!sq.has(person)) judge(evidence, codes.missing);
    }
    for (const [person, evidence] of sq) {
      if (!source.has(person)) judge(evidence, codes.extra);
    }
  };
  diffPeople(input.sprintiq.committers, input.people.committers, 'committers', {
    missing: 'committer_missing',
    extra: 'committer_extra',
    pending: 'committer_pending_sync',
    unverifiable: 'committer_unverifiable',
  });
  diffPeople(input.sprintiq.assignees, input.people.assignees, 'assignees', {
    missing: 'assignee_missing',
    extra: 'assignee_extra',
    pending: 'assignee_pending_sync',
    unverifiable: 'assignee_unverifiable',
  });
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
      sprintiq === null ||
      source === null ||
      !complete ||
      basis === 'current_only'
        ? null
        : Math.round((source - sprintiq) * 10) / 10,
    complete,
    basis,
  });
  const v = input.sprintiq.view;
  const commitsComplete =
    input.github.commitsComplete && input.sprintiq.commitsComplete;
  const metrics: SprintSummaryRow[] = [
    row(
      'committers',
      v.committers,
      input.people.committers.size,
      commitsComplete,
      closedBasis,
    ),
    row(
      'assignees',
      v.assignees,
      input.people.assignees.size,
      input.jira.complete,
      input.sprintOpen ? 'live' : 'current_only',
    ),
    row('commits', v.commits, ghAuthored.length, commitsComplete, closedBasis),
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

/**
 * Whether Jira says an issue was finished before the sprint began. Read from
 * the moment its status category last changed: sub-tasks are often finished
 * with no resolution, so a missing resolution date proves nothing.
 */
export function doneBeforeWindow(
  issue: {
    statusCategory: string | null;
    categoryChangedAt?: string;
    resolvedAt?: string;
  },
  from: Date,
): boolean {
  const at = issue.categoryChangedAt ?? issue.resolvedAt;
  return (
    issue.statusCategory === 'done' && at !== undefined && new Date(at) < from
  );
}

/** A commit's evidence ref: `owner/repo@sha` — the repository says where to read it. */
export const commitEvidence = (repoFullName: string, sha: string) =>
  `${repoFullName}@${sha}`;

/**
 * GitHub's side of rule 3. GitHub lists the branches a commit is on now, not
 * the one it was pushed to first, and a ticket branch cut from a release
 * branch holds every commit on it — so "any branch that holds it" would link
 * other tickets' work. The first-seen branch therefore comes from SprintIQ's
 * own record whenever it has one. Without one, GitHub's branches (and the
 * heads of the PRs that carry the commit) decide only when they agree:
 *  - none names a ticket, or the commit is a merge whose message names one
 *    (the branch it merged, usually deleted since) → the message decides;
 *  - the message names one of the tickets they name → that ticket;
 *  - every one of them names the same ticket → that ticket;
 *  - otherwise `unclear`: not counted, and not called an error.
 */
export function linkGithubCommits<
  C extends {
    sha: string;
    message: string;
    branches: string[];
    pullRequests: string[];
    parentCount: number;
  },
>(
  github: {
    commits: C[];
    prs: { repoFullName: string; number: string; branch: string }[];
  },
  sprintKeys: ReadonlySet<string>,
  firstSeenBranches: ReadonlyMap<string, string[]>,
): {
  linked: Map<string, C>;
  all: Map<string, C>;
  /** Commits that may be the sprint's, but whose ticket GitHub cannot settle. */
  unclear: Map<string, C>;
} {
  const prBranch = new Map(
    github.prs.map((p) => [`${p.repoFullName}#${p.number}`, p.branch]),
  );
  const linked = new Map<string, C>();
  const all = new Map<string, C>();
  const unclear = new Map<string, C>();
  const keysOf = tileKeyReader(sprintKeys);
  for (const c of github.commits) {
    all.set(c.sha, c);
    const message = keysOf(c.message);
    const recorded = firstSeenBranches.get(c.sha) ?? [];
    let branch: string[] | undefined;
    if (recorded.length > 0) {
      branch = recorded.flatMap(keysOf);
    } else if (c.parentCount > 1 && message.length > 0) {
      branch = [];
    } else {
      const now = new Set([
        ...c.branches,
        ...c.pullRequests
          .map((ref) => prBranch.get(ref))
          .filter((b): b is string => Boolean(b)),
      ]);
      branch = agreedKeys([...now].map(keysOf), message);
    }
    if (!branch) {
      const named = [
        ...message,
        ...c.branches.flatMap(keysOf),
        ...c.pullRequests.flatMap((ref) => keysOf(prBranch.get(ref) ?? '')),
      ];
      if (named.some((key) => sprintKeys.has(key))) unclear.set(c.sha, c);
      continue;
    }
    const keys = new Map<string, Set<TicketLinkSource>>();
    for (const key of message) keys.set(key, new Set(['message']));
    for (const key of branch) {
      keys.set(key, (keys.get(key) ?? new Set()).add('branch'));
    }
    if (tileCommitLink(keys, sprintKeys).hits.length > 0) linked.set(c.sha, c);
  }
  return { linked, all, unclear };
}

/** The ticket keys a commit's current branches settle on; undefined = they do not. */
function agreedKeys(
  perBranch: string[][],
  message: string[],
): string[] | undefined {
  const named = perBranch.filter((keys) => keys.length > 0);
  if (named.length === 0) return [];
  const own = message.filter((key) => named.some((keys) => keys.includes(key)));
  if (own.length > 0) return own;
  if (named.length < perBranch.length) return undefined;
  const common = named[0].filter((key) =>
    named.every((keys) => keys.includes(key)),
  );
  return common.length > 0 ? common : undefined;
}

/** The rules a run states beside its result — what "match" means. */
export const SPRINT_VERIFICATION_RULES: string[] = [
  'Every tile is checked record by record under the rules signed off on 2026-12-21 (METRICS.md sprint_commit_activity): commits by SHA, PRs by repository and number, issues by key, people by the same People-list keying the board uses.',
  'A record is called missing or extra only when the part of GitHub or Jira that would hold it was fully read; otherwise it is unverifiable.',
  'A change made on GitHub or Jira since SprintIQ last read that repository or Jira is "newer than the last sync", not an error; so is a person counted only through such records.',
  'GitHub lists the branches a commit is on now, not the one it was pushed to first. The check uses the first branch SprintIQ recorded; for a commit with none recorded, GitHub’s branches count only when they agree, and otherwise the commit is listed as unclear, not as an error.',
  'For a closed sprint, assignees and sprint membership are Jira’s current state: they are shown, but not judged.',
  'Jira issues finished before the sprint began are counted as a note, not a discrepancy: the tile does not count them by definition.',
  'Runs store identifiers and cause codes only; Jira and GitHub records are read live when you open one, and never stored.',
];
