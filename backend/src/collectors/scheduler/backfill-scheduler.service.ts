import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../database/prisma.service';
import { IngestionService } from '../ingestion/ingestion.service';
import { GithubCommitMessageReconcilerService } from '../sources/github/github-commit-message-reconciler.service';
import { GithubPrCommitBackfillService } from '../sources/github/github-pr-commit-backfill.service';
import { GithubPrReconcilerService } from '../sources/github/github-pr-reconciler.service';
import { GithubReviewReconcilerService } from '../sources/github/github-review-reconciler.service';
import { JiraSprintReconcilerService } from '../sources/jira/jira-sprint-reconciler.service';
import { JiraStoryDateReconcilerService } from '../sources/jira/jira-story-date-reconciler.service';
import { JiraWorklogReconcilerService } from '../sources/jira/jira-worklog-reconciler.service';

/**
 * Drives the one-off data reconcilers to completion on their own (BC-1).
 *
 * Before this, each reconciler was a manual endpoint that did one bounded
 * batch: filling ~2,500 PRs meant calling it by hand a dozen times, and the
 * runs that hit GitHub's hourly limit simply reported `rateLimited` and stopped
 * until somebody noticed. Backfill is exactly the kind of work that should
 * grind away unattended, so this ticks it forward instead.
 *
 * Two properties make an unattended loop safe here, and neither is optional:
 *
 *  1. **Every reconciler terminates.** A row stops being a candidate once it
 *     has been *asked about* — `reviewsFetchedAt`, `detailFetchedAt`,
 *     `sourceCreatedAt` — not once it has been successfully filled. Rows the
 *     source can never satisfy (an empty diff, a merger whose account is gone)
 *     would otherwise be re-fetched every tick forever.
 *  2. **It stops while quota remains.** The reconcilers halt at a reserve
 *     (`GITHUB_BACKFILL_RATE_RESERVE`, default 1000) rather than draining the
 *     token, so the scheduled sync — the thing users are actually waiting on —
 *     keeps working while backfill catches up over hours.
 *
 * Idle cost is one COUNT per tenant per source once everything is filled.
 */
@Injectable()
export class BackfillSchedulerService {
  private readonly logger = new Logger(BackfillSchedulerService.name);

  /**
   * Cooldowns keyed on tenant **and source**: when a reconciler reported it had
   * run out of quota, there is nothing to gain by asking again before the
   * reset. Held in memory rather than persisted because losing it on restart
   * only costs one wasted probe, and the reconciler stops immediately anyway.
   *
   * Keyed per source because the quota is per source. Keyed per tenant because
   * each tenant holds its own credential. Only GitHub can populate this — Jira
   * has no `resumeAt` to report — and under the old tenant-only key that meant
   * GitHub exhausting its limit skipped the whole tenant, stalling Jira's
   * gap-filling for a limit Jira can never hit. During a 195-repo backfill
   * GitHub is in cooldown most of the time, so that was days of Jira standing
   * still for no reason.
   */
  private readonly cooldowns = new Map<string, Date>();

  private cooling(tenantId: string, source: 'github' | 'jira'): boolean {
    const until = this.cooldowns.get(`${tenantId}:${source}`);
    return Boolean(until && until.getTime() > Date.now());
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly reviews: GithubReviewReconcilerService,
    private readonly prStats: GithubPrReconcilerService,
    private readonly commitMessages: GithubCommitMessageReconcilerService,
    private readonly prCommits: GithubPrCommitBackfillService,
    private readonly storyDates: JiraStoryDateReconcilerService,
    private readonly sprints: JiraSprintReconcilerService,
    private readonly worklogs: JiraWorklogReconcilerService,
    private readonly ingestion: IngestionService,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async tick(): Promise<void> {
    const tenants = await this.prisma.tenant.findMany({ select: { id: true } });

    for (const tenant of tenants) {
      // No tenant-wide skip: the cooldown belongs to one source, so it is
      // checked per source inside `runTenant`. Skipping here is what let
      // GitHub's exhausted quota silence Jira as well.
      try {
        await this.runTenant(tenant.id);
      } catch (error) {
        // One tenant's failure must not stop the sweep for the rest.
        this.logger.error(
          `Backfill sweep failed for tenant ${tenant.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  /**
   * One batch per source per tick. Deliberately not a loop-until-done: a tick
   * that ran to completion would hold the quota for as long as it took and
   * make the reserve pointless. Progress is measured in ticks, not in one
   * heroic pass.
   */
  private async runTenant(tenantId: string): Promise<void> {
    // Before any source: raw events stored but never processed (a process
    // that died mid-ingestion, a projector that threw). It calls no source, so
    // no cooldown can starve it — and these are events no source will send
    // again (api/README.md §12 #76).
    // Guarded: a failure here must not skip every reconciler below.
    try {
      await this.ingestion.recoverStuck(tenantId);
    } catch (error) {
      this.logger.error(
        `Stuck raw-event recovery failed for tenant ${tenantId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    // Jira first, and independent of GitHub's quota entirely — different
    // credential, different limit, and no way for this reconciler to report a
    // cooldown of its own.
    if (!this.cooling(tenantId, 'jira')) {
      const jira = await this.storyDates.reconcile(tenantId);
      if (jira.updated > 0) {
        this.logger.log(
          `Backfill (tenant ${tenantId}): ${jira.updated} Jira story dates filled.`,
        );
      }

      // Sprints the scope log references but that never became rows: a sprint
      // whose work all carried forward leaves no current membership behind,
      // and was therefore missing from every picker and board.
      const recovered = await this.sprints.reconcile(tenantId);
      if (recovered.created > 0 || recovered.skipped > 0) {
        this.logger.log(
          `Backfill (tenant ${tenantId}): ${recovered.created} sprint(s) recovered, ${recovered.skipped} unavailable.`,
        );
      }

      // Worklogs and creators for items collected before either was requested
      // (ADR-0014). Last of the Jira three: it is the largest backlog and the
      // only one that can cost more than one request per batch.
      const worklogs = await this.worklogs.reconcile(tenantId);
      if (worklogs.collected > 0 || worklogs.creatorsFilled > 0) {
        this.logger.log(
          `Backfill (tenant ${tenantId}): Jira worklogs — ${worklogs.collected} issues (${worklogs.partial} partial), ${worklogs.creatorsFilled} creators filled.`,
        );
      }
    }

    // The three GitHub reconcilers share one token and therefore one quota, so
    // they share one cooldown and short-circuit in sequence.
    if (this.cooling(tenantId, 'github')) {
      return;
    }

    const reviews = await this.reviews.reconcile(tenantId);
    if (reviews.updated > 0 || reviews.remaining > 0) {
      this.logger.log(
        `Backfill (tenant ${tenantId}): reviews — ${reviews.updated} PRs, ${reviews.remaining} remaining.`,
      );
    }
    if (reviews.resumeAt) {
      this.cooldowns.set(`${tenantId}:github`, reviews.resumeAt);
      return; // no quota left for the next reconciler either
    }

    const stats = await this.prStats.reconcile(tenantId);
    if (stats.updated > 0 || stats.remaining > 0) {
      this.logger.log(
        `Backfill (tenant ${tenantId}): PR detail — ${stats.updated} PRs, ${stats.remaining} remaining.`,
      );
    }
    if (stats.resumeAt) {
      this.cooldowns.set(`${tenantId}:github`, stats.resumeAt);
      return;
    }

    const messages = await this.commitMessages.reconcile(tenantId);
    if (messages.updated > 0 || messages.remaining > 0) {
      this.logger.log(
        `Backfill (tenant ${tenantId}): commit messages — ${messages.updated} PRs, ${messages.remaining} remaining.`,
      );
    }
    if (messages.resumeAt) {
      this.cooldowns.set(`${tenantId}:github`, messages.resumeAt);
      return;
    }

    // Last of the GitHub reconcilers, deliberately. It is the largest backlog
    // by far — every PR ever collected, not just those missing a field — so
    // running it ahead of the others would starve them for days. It is also
    // the only one that recovers data rather than completing it, and a
    // half-filled review timeline distorts a metric that is already on screen
    // where a missing commit simply is not there yet.
    const prCommits = await this.prCommits.reconcile(tenantId);
    if (prCommits.processed > 0 || prCommits.remaining > 0) {
      this.logger.log(
        `Backfill (tenant ${tenantId}): PR commits — ${prCommits.processed} PRs, ` +
          `${prCommits.commitsIngested} commits recovered, ${prCommits.remaining} remaining.`,
      );
    }
    if (prCommits.resumeAt) {
      this.cooldowns.set(`${tenantId}:github`, prCommits.resumeAt);
    }
  }
}
