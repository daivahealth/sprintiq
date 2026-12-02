import { Injectable } from '@nestjs/common';
import { DIGEST_RULE_TEXT } from '../common/digest-rule';
import { GithubAuditSyncService } from '../collectors/sources/github/github-audit-sync.service';
import {
  isAnonymizedAccount,
  isBotDeveloper,
} from '../correlation/developer-identity.util';
import { DeveloperIdentityService } from '../correlation/developer-identity.service';
import { istDayEnd, istDayStart } from '../common/time';
import { CodeService } from '../modules/code/code.service';
import { ConnectionsService } from '../modules/connections/connections.service';
import { PrismaService } from '../database/prisma.service';
import {
  activeDeveloperSet,
  attributeCommit,
} from './developer-activity.service';

/**
 * The share of the roster above which a named list is withheld.
 *
 * SprintIQ models no holiday calendar — `workingDaysAgo` records that
 * inventing one per tenant "would be a guess dressed as a fact" — so a public
 * holiday arrives here as the whole roster reading idle. Naming 60 people at
 * once is never a finding about 60 people; it is a finding about the day or
 * about the pipeline.
 *
 * A constant rather than tenant configuration until some tenant needs a
 * different value.
 */
export const IMPLAUSIBLE_FLAGGED_SHARE = 0.8;

/**
 * How long a tenant's collectors may go without reaching a source before
 * gate 1 treats the pipeline as stalled rather than merely lagging.
 *
 * The digest's schedule — not a completeness watermark — is what guarantees
 * the reported day's commits are in: the cron runs at 09:30 IST, ~9.5 hours
 * after the previous day closed, ample time for an overnight poll to have
 * collected it. Measured on the hosted tenant via `GET
 * /api/dashboards/freshness`, the oldest sync on a healthy deployment sits a
 * few hours back (~3.9h at the time this was measured); a full 24 hours of
 * silence is unambiguously a stalled collector, not normal lag. Revisit this
 * value only with fresh evidence of what "healthy" looks like, not by
 * feel — and see the docblock on gate 1 below for why `collectedThroughAt`
 * and `incomplete` must never be reintroduced as inputs here.
 */
export const MAX_COLLECTOR_SILENCE_SECONDS = 24 * 60 * 60;

/**
 * `skipped_no_roster` vs `withheld_unevaluable` — both mean "no names went
 * out", but for opposite reasons and with opposite posting behavior:
 *
 * - `withheld_unevaluable` (gate 3): the roster is NON-empty — entries
 *   exist — but every one of them is unresolved or suppressed, so nothing
 *   about them can be said. A card IS posted, explaining that the roster
 *   likely needs re-seeding or identity resolution to catch up. There is a
 *   roster; it just can't be evaluated yet.
 * - `skipped_no_roster` (gate 0): there is no roster at all —
 *   `roster.length === 0`. Nothing is posted, because there is nobody to
 *   report on and an all-clear about zero people is not an honest finding.
 *   The run row is still written (`deliveredAt: null`, same treatment as
 *   `failed`) so an operator can see the job ran and why it stayed quiet.
 *
 * Do not collapse these into one outcome: a fresh deployment with an
 * unseeded roster and a tenant whose roster identity resolution has fallen
 * behind need different operator responses (seed the roster vs. re-run
 * identity resolution), and only one of them should ever post a card.
 */
export type DigestOutcome =
  | 'sent'
  | 'sent_all_clear'
  | 'withheld_stale_data'
  | 'withheld_truncated_read'
  | 'withheld_unevaluable'
  | 'withheld_implausible'
  | 'skipped_no_roster'
  | 'failed';

export interface NamedDeveloper {
  developer: string;
  displayName: string;
}

/**
 * The previous-working-day list as the admin-only Watchlist view shows it
 * (ADR-0009, 2026-10-19 amendment). Computed by the same `detect` the Teams
 * digest uses, so the two can never disagree about a day.
 */
export interface PreviousDayView {
  day: string;
  /** `named` (people listed), `all_clear`, or `withheld` (see `withheld`). */
  outcome: 'named' | 'all_clear' | 'withheld';
  /** Why names are withheld, as the digest would record it. Null otherwise. */
  withheld: { outcome: DigestOutcome; detail: string } | null;
  ruleText: string;
  /** Organisations the list covers; a scope line is shown when more than one. */
  githubOrganizations: string[];
  rosterCount: number;
  /** Empty whenever `withheld` is set — the same invariant as the digest. */
  flagged: NamedDeveloper[];
  unresolved: { developer: string; addedAs: string }[];
  incomplete: NamedDeveloper[];
  unattributedCommits: number;
  /** The Teams run for this day, if one happened. */
  lastDigestRun: {
    outcome: string;
    deliveredAt: Date | null;
    flaggedCount: number;
  } | null;
  /**
   * Named on that day's Teams card but no longer on the list now — usually
   * because they pushed that day's work after the digest ran (it reads at
   * 09:30 IST). Shown so the card's mistake is visible where admins look,
   * without posting a second message to the channel.
   */
  namedThenNowActive: NamedDeveloper[];
}

export interface RosterEvaluation {
  /** The list that goes out. Alphabetical by display name. */
  flagged: NamedDeveloper[];
  /** Roster entries identity resolution does not know. Reported, never named. */
  unresolved: { developer: string; addedAs: string }[];
  /** Withheld because their commit data for the day is incomplete. */
  incomplete: NamedDeveloper[];
  /** Bots, anonymized accounts, and people an admin has excluded. */
  suppressed: NamedDeveloper[];
  /**
   * Evaluated and active on the day. Alphabetical. The digest never sends
   * this; the admin-only weekly report reads it so a green cell can carry a
   * name (ADR-0009, 2026-12-02 amendment).
   */
  active: NamedDeveloper[];
}

export interface EvaluateRosterInput {
  roster: readonly { canonicalDeveloperId: string; addedAs: string }[];
  /** Who had a signal on the day — from `activeDeveloperSet`. */
  activeSet: ReadonlySet<string>;
  /** Who has a commit dated in the window that the day's read cannot see. */
  incompleteSet: ReadonlySet<string>;
  /** Live Watchlist exclusions plus identity-override exclusions, unioned. */
  excludedByAdmin: ReadonlySet<string>;
  displayNames: ReadonlyMap<string, string>;
  /** Every developer identity resolution knows about. */
  known: ReadonlySet<string>;
}

/**
 * Roster minus active set, with the four reasons a name is withheld.
 *
 * Pure, and ordered deliberately. Resolution is checked before anything else
 * because an entry nobody can resolve is a data problem, not a person, and
 * must never fall through to the flagged list. Suppression comes next, then
 * activity, then incompleteness — so the most specific reason a person is
 * absent from the list is the one recorded against them.
 */
export function evaluateRoster(input: EvaluateRosterInput): RosterEvaluation {
  const flagged: NamedDeveloper[] = [];
  const unresolved: { developer: string; addedAs: string }[] = [];
  const incomplete: NamedDeveloper[] = [];
  const suppressed: NamedDeveloper[] = [];
  const active: NamedDeveloper[] = [];

  for (const entry of input.roster) {
    const developer = entry.canonicalDeveloperId;
    const named = {
      developer,
      displayName: input.displayNames.get(developer) ?? developer,
    };

    if (!input.known.has(developer)) {
      unresolved.push({ developer, addedAs: entry.addedAs });
      continue;
    }
    if (
      input.excludedByAdmin.has(developer) ||
      isBotDeveloper(developer) ||
      isAnonymizedAccount(developer)
    ) {
      suppressed.push(named);
      continue;
    }
    if (input.activeSet.has(developer)) {
      active.push(named);
      continue;
    }
    if (input.incompleteSet.has(developer)) {
      incomplete.push(named);
      continue;
    }
    flagged.push(named);
  }

  // Alphabetical, always. These are people, and any volume ordering would
  // turn a prompt-to-check-in into the leaderboard CLAUDE.md forbids.
  flagged.sort((a, b) => a.displayName.localeCompare(b.displayName));
  incomplete.sort((a, b) => a.displayName.localeCompare(b.displayName));
  unresolved.sort((a, b) => a.developer.localeCompare(b.developer));
  suppressed.sort((a, b) => a.displayName.localeCompare(b.displayName));
  active.sort((a, b) => a.displayName.localeCompare(b.displayName));

  return { flagged, unresolved, incomplete, suppressed, active };
}

/** Whether the flagged share is too high to be a finding about people. */
export function implausible(flaggedCount: number, evaluated: number): boolean {
  if (evaluated === 0) {
    return false;
  }
  return flaggedCount / evaluated > IMPLAUSIBLE_FLAGGED_SHARE;
}

export interface DigestDetection {
  reportedDay: string;
  rosterCount: number;
  /** Organisations the day was checked across (ADR-0013); absent when the audit route was not consulted. */
  githubOrganizations?: string[];
  /**
   * Invariant: `evaluation.flagged` is populated only when `withhold` is
   * null — at every gate, not just the ones that had nothing to compute yet.
   * Gates 1 and 2 return an empty evaluation because nothing has been
   * computed at that point; gate 3 has computed a real evaluation but
   * `flagged` is already empty by construction (nothing evaluable means
   * nothing flagged); gate 4 has already computed a real, non-empty
   * evaluation by the time it decides to withhold, and empties `flagged`
   * before returning it rather than relying on every caller to remember to
   * check `withhold` first. `unresolved`, `incomplete` and `suppressed` are
   * left intact at every gate — they are lineage the spec requires be
   * reported even when names are withheld, and none of them can name someone
   * in a channel.
   */
  evaluation: RosterEvaluation;
  /**
   * Tracked developers WITH a signal on the day — the same "active N of M
   * tracked" figure the Activity Overview leads with (2026-10-27), M being
   * `rosterCount`. Set whenever the roster was actually evaluated (gates 3
   * and 4 included, so a withheld day still says how many were active);
   * absent when a gate returned before evaluating anyone, because an
   * unevaluated roster has no active count, not a zero one.
   */
  activeCount?: number;
  /** Non-null when the names must not be sent, with the reason to record. */
  withhold: { outcome: DigestOutcome; detail: string } | null;
  /**
   * Oldest `lastSyncAt` across the tenant's active connections, carried
   * straight through from `freshness.lastSyncAt` (`ConnectionsService.
   * getDataFreshness`) — liveness, not completeness. NOT
   * `freshness.collectedThroughAt`: that field is null the instant any
   * active connection is mid-backfill and permanently null on this
   * deployment (13 connections mid-PR-backfill), which is exactly why gate 1
   * below does not read it either — see that gate's docblock. Null only when
   * no active connection has ever synced at all.
   *
   * No longer rendered on the card (removed 2026-09-28, footer-length trim —
   * `DigestCardInput` dropped `lastSyncAt` entirely). Kept on
   * `DigestDetection` as run lineage/observability and because
   * `digest-tenant-isolation.spec.ts`'s gate-1 regression test asserts on it
   * directly, independent of the card.
   */
  lastSyncAt: Date | null;
  /**
   * Commits in the reported day's window that `attributeCommit` could not
   * place against anyone — no known login, no known email.
   *
   * This is the counter-evidence to a name on the list. GitHub omits
   * `author.login` unless the commit's email is a verified email on an
   * account, so an unattributed commit is ordinary, not exotic (the split-
   * identity pairs in api/README.md gap #52 are the same underlying gap). A
   * developer can genuinely commit on the reported day and still be named,
   * because their commit was invisible to the active set that decided who to
   * name. Disclosing this count — not gating or withholding on it, a decision
   * already taken — lets a person named on the list, and whoever reads the
   * card, see that there is unattributed activity the list did not account
   * for. Zero at gates 1 and 2, which return before the commit read runs.
   */
  unattributedCommits: number;
}

/**
 * Computes the daily digest: the tracked roster minus the developers active on
 * the reported day.
 *
 * Tenant-explicit throughout. `TenantContextService.requireTenantId()` is
 * request-scoped and this runs from a cron, which is also why it cannot simply
 * call `DeveloperActivityService.overview()` — it performs the same reads
 * instead, through the shared `activeDeveloperSet`, so the digest and the
 * Overview board cannot disagree about the same person on the same day.
 */
@Injectable()
export class NoCommitDetectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identities: DeveloperIdentityService,
    private readonly code: CodeService,
    private readonly connections: ConnectionsService,
    // Required by Nest (no `@Optional()`): the audit-coverage gate (1b) is an
    // ethics gate, so a module graph missing the provider must fail at boot
    // rather than silently name people off an un-vouched day (final review,
    // I6). The TypeScript `?` remains only so a positional 4-argument
    // construction in unit specs still means "no audit gate", exactly the
    // pre-audit-route behaviour — Nest itself never constructs it that way.
    private readonly auditSync?: GithubAuditSyncService,
  ) {}

  /**
   * The earliest day a multi-day report of this list may start — the audit
   * route's coverage floor across included organisations
   * (`GithubAuditSyncService.coverageFloor`). Null when no floor applies.
   */
  async earliestReportableDay(tenantId: string): Promise<string | null> {
    return this.auditSync ? this.auditSync.coverageFloor(tenantId) : null;
  }

  /**
   * Why gate 1b would withhold any of `days` right now — the audit sync's
   * unfinished work, never a person — deduplicated; empty when it would not.
   * Lets a range report warn before download that days will read "Withheld"
   * because collection is still catching up. Fails closed like gate 1b: a
   * check that cannot run is reported as a gap.
   */
  async auditSyncGaps(tenantId: string, days: string[]): Promise<string[]> {
    if (!this.auditSync) return [];
    const gaps = new Set<string>();
    for (const day of new Set(days)) {
      try {
        const coverage = await this.auditSync.coverageForDay(tenantId, day);
        if (coverage.applies && !coverage.ok) {
          coverage.reasons.forEach((r) => gaps.add(r));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        gaps.add(`coverage could not be checked: ${message}`);
      }
    }
    return [...gaps];
  }

  /**
   * The admin-only Watchlist view of one day's list (ADR-0009, 2026-10-19
   * amendment). Read-only: it runs the digest's own `detect` and reads the
   * day's run row, and writes nothing — not a run row, not a message.
   */
  async previousDayView(
    tenantId: string,
    day: string,
  ): Promise<PreviousDayView> {
    const [detected, run] = await Promise.all([
      this.detect(tenantId, day),
      this.prisma.noCommitDigestRun.findUnique({
        where: { tenantId_reportedDay: { tenantId, reportedDay: day } },
        select: {
          outcome: true,
          deliveredAt: true,
          flaggedCount: true,
          flagged: true,
        },
      }),
    ]);
    const { evaluation, withhold } = detected;
    const flagged = withhold ? [] : evaluation.flagged;
    const nowFlagged = new Set(flagged.map((f) => f.developer));
    const namedThen = Array.isArray(run?.flagged)
      ? (run.flagged as unknown as NamedDeveloper[])
      : [];
    return {
      day,
      outcome: withhold ? 'withheld' : flagged.length ? 'named' : 'all_clear',
      withheld: withhold,
      ruleText: DIGEST_RULE_TEXT,
      githubOrganizations: detected.githubOrganizations ?? [],
      rosterCount: detected.rosterCount,
      flagged,
      unresolved: evaluation.unresolved,
      incomplete: evaluation.incomplete,
      unattributedCommits: detected.unattributedCommits,
      lastDigestRun: run
        ? {
            outcome: run.outcome,
            deliveredAt: run.deliveredAt,
            flaggedCount: run.flaggedCount,
          }
        : null,
      // Only meaningful when today's evaluation itself is not withheld: a
      // withheld recomputation has no list to compare against.
      namedThenNowActive: withhold
        ? []
        : namedThen.filter((n) => !nowFlagged.has(n.developer)),
    };
  }

  async detect(
    tenantId: string,
    reportedDay: string,
  ): Promise<DigestDetection> {
    const from = istDayStart(reportedDay);
    const to = istDayEnd(reportedDay);

    const [roster, freshness, index, exclusionRows] = await Promise.all([
      this.prisma.trackedDeveloper.findMany({
        where: { tenantId, active: true },
        select: { canonicalDeveloperId: true, addedAs: true },
      }),
      this.connections.getDataFreshness(tenantId),
      this.identities.attributionIndex(tenantId),
      this.prisma.watchlistExclusion.findMany({
        // Live exclusions only — a lapsed one is not a statement about today.
        where: { tenantId, expiresAt: { gt: new Date() } },
        select: { canonicalDeveloperId: true },
      }),
    ]);

    const empty: RosterEvaluation = {
      flagged: [],
      unresolved: [],
      incomplete: [],
      suppressed: [],
      active: [],
    };

    // Gate 0: no roster at all. Checked before every other gate, including
    // collector health, because there is nobody to report on either way.
    //
    // This is the hole gates 3 and 4 leave at roster.length === 0, by
    // individually-correct design: gate 3's condition is deliberately
    // guarded with `roster.length > 0` (it exists for "entries exist but
    // none can be evaluated", not "there are no entries"), and
    // `implausible()` returns `false` at `evaluated === 0` to avoid treating
    // a zero-over-zero share as over threshold. Neither gate is wrong on its
    // own, but together they let an empty roster fall through both and reach
    // `sent_all_clear` — "All 0 tracked developers had activity" — posted
    // with the same confidence as a real result. That is exactly the
    // fresh-deployment window: migrations applied, roster not yet seeded,
    // cron armed. Unlike every other withhold below, this one posts no card
    // at all — see the `skipped_no_roster` docblock on `DigestOutcome` for
    // why it must stay distinct from `withheld_unevaluable`.
    if (roster.length === 0) {
      return {
        reportedDay,
        rosterCount: 0,
        evaluation: empty,
        withhold: {
          outcome: 'skipped_no_roster',
          detail: `No tracked developers are configured for this tenant. Nothing to report for ${reportedDay} — seed the roster before the digest can produce a finding.`,
        },
        lastSyncAt: freshness.lastSyncAt,
        unattributedCommits: 0,
      };
    }

    // Gate 1: is the pipeline visibly broken? The digest's SCHEDULE is what
    // guarantees the reported day's commits are in, not a completeness
    // watermark: the cron runs at 09:30 IST, ~9.5 hours after the previous
    // day closed — ample time for an overnight poll to have collected it.
    // This gate therefore does not try to PROVE the day is complete; it only
    // refuses when collection is visibly broken:
    //   - an active connection is erroring right now (`failing`)
    //   - an active connection has never synced at all (`neverSynced`)
    //   - the tenant has gone silent longer than a full day (`staleSeconds`
    //     null, or over `MAX_COLLECTOR_SILENCE_SECONDS`)
    //
    // Deliberately NOT `freshness.collectedThroughAt` or `.incomplete`. Both
    // are null/non-zero on a demonstrably healthy deployment for reasons
    // unrelated to whether yesterday's commits arrived:
    // `collectedThroughAt` is null the moment ANY active connection lacks a
    // watermark — including one that is merely mid-PR-backfill — and
    // `incomplete` counts exactly those backfilling connections, which says
    // nothing about commit collection. The earlier version of this gate used
    // `collectedThroughAt`, which made it unsatisfiable on the real
    // deployment: measured via `GET /api/dashboards/freshness`,
    // `collectedThroughAt: null` with `incomplete: 13` while every
    // connection had synced and nothing was failing — a healthy pipeline
    // withheld on forever. Do not restore either field as a gate input; use
    // `failing`/`neverSynced`/`staleSeconds` instead, which speak to
    // liveness rather than completeness.
    const silenceSeconds = freshness.staleSeconds;
    const silent =
      silenceSeconds === null || silenceSeconds > MAX_COLLECTOR_SILENCE_SECONDS;
    if (freshness.failing.length > 0 || freshness.neverSynced > 0 || silent) {
      const reasons: string[] = [];
      if (freshness.failing.length > 0) {
        const shown = freshness.failing.slice(0, 3);
        const named = shown
          .map(
            (f) => `${f.sourceSystem} "${f.name}" (${f.error.slice(0, 120)})`,
          )
          .join('; ');
        const rest = freshness.failing.length - shown.length;
        reasons.push(
          `${freshness.failing.length} connection(s) failing: ${named}${
            rest > 0 ? ` and ${rest} more` : ''
          }`,
        );
      }
      if (freshness.neverSynced > 0) {
        reasons.push(
          `${freshness.neverSynced} active connection(s) have never synced`,
        );
      }
      if (silent) {
        reasons.push(
          silenceSeconds === null
            ? 'no active connection has ever reached its source'
            : `no active connection has reached its source in over ${Math.floor(
                silenceSeconds / 3600,
              )}h`,
        );
      }
      return {
        reportedDay,
        rosterCount: roster.length,
        evaluation: empty,
        withhold: {
          outcome: 'withheld_stale_data',
          detail: `Collector pipeline looks broken ahead of ${reportedDay}: ${reasons.join(
            '; ',
          )}. Names withheld.`,
        },
        lastSyncAt: freshness.lastSyncAt,
        // No commit read has run yet — nothing to count.
        unattributedCommits: 0,
      };
    }

    // Gate 1b: has the GitHub audit route covered the reported day? Once the
    // tenant runs it in `ingest` mode with an audit-log token ref, the route
    // is part of commit collection, and gate 1's liveness check cannot see
    // it: every connection can be syncing while the audit log is hours
    // behind or its ranges are stuck. Here completeness, not liveness, is
    // what gets proven — checkpoint past day end + overlap, no unfinished
    // range from the day, a full branch sweep since the day ended
    // (`GithubAuditSyncService.coverageForDay`). Withhold, never add, so a
    // check that cannot run withholds too (fail closed). Absent service or
    // `applies: false` leaves the digest exactly as it was.
    let githubOrganizations: string[] | undefined;
    if (this.auditSync) {
      let auditGap: string | null = null;
      try {
        const coverage = await this.auditSync.coverageForDay(
          tenantId,
          reportedDay,
        );
        githubOrganizations = coverage.included;
        if (coverage.applies && !coverage.ok) {
          auditGap = `GitHub audit sync has not covered ${reportedDay}: ${coverage.reasons.join(
            '; ',
          )}. Names withheld.`;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        auditGap = `GitHub audit sync coverage could not be checked for ${reportedDay}: ${message}. Names withheld.`;
      }
      if (auditGap) {
        return {
          reportedDay,
          rosterCount: roster.length,
          evaluation: empty,
          withhold: { outcome: 'withheld_stale_data', detail: auditGap },
          githubOrganizations,
          lastSyncAt: freshness.lastSyncAt,
          // No commit read has run yet — nothing to count.
          unattributedCommits: 0,
        };
      }
    }

    // Commits only: PRs opened or merged are not a signal since 2026-11-04
    // (ADR-0009 amendment) — see `isSignalCommit`.
    const { commits, truncated } = await this.code.listCommitsPage(tenantId, {
      from,
      to,
    });

    // Gate 2: a short commit read makes the active set unreliable, and every
    // developer it omitted would be flagged. The flag exists precisely so
    // that hitting the ceiling is reported rather than quietly changing the
    // answer.
    if (truncated) {
      return {
        reportedDay,
        rosterCount: roster.length,
        evaluation: empty,
        withhold: {
          outcome: 'withheld_truncated_read',
          detail: `The commit read for ${reportedDay} hit its row ceiling, so the active set is incomplete. Names withheld.`,
        },
        githubOrganizations,
        lastSyncAt: freshness.lastSyncAt,
        // The read that would answer this hit its ceiling — a count off a
        // truncated read would itself be an unreliable figure to disclose.
        unattributedCommits: 0,
      };
    }

    const activeSet = activeDeveloperSet(commits, index);
    const incompleteSet = await this.commitsInvisibleToTheDayRead(
      tenantId,
      index,
      from,
      to,
    );

    // Counted from the same commit rows the active set was just built from —
    // no re-query. A commit lands here whenever `attributeCommit` cannot
    // place it against anyone, which is the ordinary GitHub case (no
    // verified-email login) rather than an exotic one. See the docblock on
    // `DigestDetection.unattributedCommits` for why this is disclosed.
    let unattributedCommits = 0;
    for (const commit of commits) {
      if (attributeCommit(commit, index) === undefined) {
        unattributedCommits += 1;
      }
    }

    const excludedByAdmin = new Set<string>([
      ...exclusionRows.map((row) => row.canonicalDeveloperId),
      ...index.excluded,
    ]);

    const evaluation = evaluateRoster({
      roster,
      activeSet,
      incompleteSet,
      excludedByAdmin,
      displayNames: index.displayNames,
      known: new Set(index.displayNames.keys()),
    });

    const evaluated =
      roster.length -
      evaluation.unresolved.length -
      evaluation.suppressed.length;
    // Everyone evaluated who is neither flagged nor incomplete had a signal —
    // `evaluateRoster` only lets an active developer through silently.
    const activeCount =
      evaluated - evaluation.flagged.length - evaluation.incomplete.length;

    // Gate 3: a non-empty roster that resolved and suppressed away to
    // nothing evaluable is not the same claim as "everyone had activity".
    // Canonical ids can shift after a re-collection (api/README.md gap #52,
    // identity resolution re-derives every row from scratch each sweep) or a
    // roster can be seeded before identity resolution has run, and both
    // produce exactly this shape: every entry lands in `unresolved`.
    // Unguarded, `evaluated === 0` makes `evaluation.flagged.length === 0`
    // trivially true — `implausible()` also returns `false` for the same
    // reason, since a share over zero is undefined, not zero — and the card
    // would read "All 0 tracked developers had activity", a confident false
    // all-clear for a roster nothing could actually be said about.
    //
    // `roster.length > 0` here is deliberate, not incidental: this gate is
    // for "entries exist but none can be evaluated", never for "there are no
    // entries" — that case is gate 0's `skipped_no_roster`, above, which
    // returns before this code runs and posts no card at all. Gate 0's own
    // guard means this `roster.length > 0` check can never actually be
    // false by the time control reaches here; it is kept as the gate's own
    // documented precondition rather than relying on gate 0 never changing.
    if (roster.length > 0 && evaluated === 0) {
      return {
        reportedDay,
        rosterCount: roster.length,
        // `flagged` is already empty here — it can only hold evaluated
        // entries, and there are none — so nothing needs stripping, unlike
        // gate 4 below. `unresolved`/`incomplete`/`suppressed` survive, same
        // as every other gate.
        evaluation,
        activeCount,
        withhold: {
          outcome: 'withheld_unevaluable',
          detail: `None of the ${roster.length} tracked developers could be evaluated for ${reportedDay} — every roster entry is unresolved or suppressed. The roster likely needs re-seeding or identity resolution to catch up. Names withheld.`,
        },
        lastSyncAt: freshness.lastSyncAt,
        unattributedCommits,
        githubOrganizations,
      };
    }

    // Gate 4: too many to be a finding about people.
    if (implausible(evaluation.flagged.length, evaluated)) {
      // Built from the REAL flagged count before `flagged` is emptied below
      // — this count is the entire diagnostic value of the message ("N of M
      // evaluated developers..."). Reading it off the emptied evaluation
      // instead would report "0 of M", which hides the exact thing this gate
      // exists to surface.
      const detail = `${evaluation.flagged.length} of ${evaluated} evaluated developers had no signal on ${reportedDay} — more likely a holiday or a collection problem than that many idle developers. Names withheld.`;
      return {
        reportedDay,
        rosterCount: roster.length,
        // Only `flagged` is emptied — see the invariant documented on
        // `DigestDetection.evaluation`. `unresolved`/`incomplete`/`suppressed`
        // survive because they are lineage the spec requires be reported even
        // when names are withheld, and emptying the whole evaluation here
        // (matching gates 1 and 2) would silently discard it.
        evaluation: { ...evaluation, flagged: [] },
        // From the real evaluation, before `flagged` was emptied: "3 of 66
        // tracked developers were active" is the point of this gate.
        activeCount,
        withhold: {
          outcome: 'withheld_implausible',
          detail,
        },
        lastSyncAt: freshness.lastSyncAt,
        unattributedCommits,
        githubOrganizations,
      };
    }

    return {
      reportedDay,
      rosterCount: roster.length,
      evaluation,
      activeCount,
      withhold: null,
      lastSyncAt: freshness.lastSyncAt,
      unattributedCommits,
      githubOrganizations,
    };
  }

  /**
   * Developers with a commit dated inside the window that the day's read
   * cannot see, because its `committedAt` is null.
   *
   * `CodeService.listCommitsPage` windows on `committedAt`, which is nullable.
   * The only thing that backfills it — `GithubCommitReconcilerService` — is
   * one-off maintenance behind an admin endpoint, not a scheduled job, and one
   * of its stated causes is ongoing: commits "that outran the enrichment's
   * bounded per-tick budget". So a commit can land today with a null
   * `committedAt` and stay invisible indefinitely.
   *
   * Everyone found here is withheld from the list rather than named. It is the
   * one place the digest departs from the Overview board, and it departs only
   * where the board is provably missing a commit. (The board's own day
   * bucketing already falls back to `committedAt ?? authoredAt`, so the
   * fallback is this codebase's established idiom for the column.)
   */
  private async commitsInvisibleToTheDayRead(
    tenantId: string,
    index: { byLogin: Map<string, string>; byEmail: Map<string, string> },
    from: Date,
    to: Date,
  ): Promise<Set<string>> {
    const rows = await this.prisma.commit.findMany({
      where: {
        tenantId,
        committedAt: null,
        authoredAt: { gte: from, lte: to },
      },
      select: {
        authorLogin: true,
        authorEmail: true,
        parentCount: true,
        additions: true,
        deletions: true,
        filesChanged: true,
      },
    });
    // Same rule and attribution as the active set — so a developer identified
    // here is identified by exactly the rules that would have counted them had
    // the column been populated, and an invisible merge withholds nobody.
    return activeDeveloperSet(rows, index);
  }
}
