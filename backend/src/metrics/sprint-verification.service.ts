import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, SprintVerificationRun } from '@prisma/client';
import { AUDIT_SINK, AuditSink } from '../common/audit/audit-sink';
import { legacyRepoId } from '../common/github-repo-ref';
import { newId } from '../common/id';
import { TenantContextService } from '../common/tenancy/tenant-context.service';
import {
  GithubActivityVerifyService,
  PullRequestDetail,
  sprintVerifyTimeBudgetMs,
} from '../collectors/sources/github/github-activity-verify.service';
import {
  JiraIssueDetail,
  JiraSprintVerifyService,
} from '../collectors/sources/jira/jira-sprint-verify.service';
import { AppRole, roleRunsScheduler } from '../config/app-role';
import { PrismaService } from '../database/prisma.service';
import { CodeService } from '../modules/code/code.service';
import { PlanningService } from '../modules/planning/planning.service';
import { SprintHealthDetailService } from './sprint-health-detail.service';
import {
  CODE_CATEGORY,
  ItemCategory,
  METRIC_BIT,
  SPRINT_VERIFICATION_RULES,
  SprintCode,
  SprintItem,
  SprintMetric,
  commitEvidence,
  doneBeforeWindow,
  linkGithubCommits,
  reconcileSprint,
} from './sprint-verification.reconcile';

/** The tile rules a run checks (METRICS.md `sprint_commit_activity`). */
export const DEFINITION_VERSION = 'sprint_commit_activity@2026-12-21';
/** SprintIQ-only commits looked up by SHA, at most, per run. */
const LOOKUP_CAP = 300;
/** Scope-level gaps kept per run; the rest are counted. */
const UNVERIFIED_CAP = 200;
const PAGE_SIZE = 50;
const LIST_LIMIT = 20;
const PURGE_BATCH = 500;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]+$/;

export function sprintVerifyRetentionDays(): number {
  const raw = Number(process.env.SPRINT_VERIFY_RETENTION_DAYS);
  return Number.isInteger(raw) && raw > 0 ? raw : 730;
}

export type RunStatus =
  'queued' | 'running' | 'match' | 'discrepancies' | 'incomplete' | 'failed';

/** A run as the list and the detail return it — never with its items. */
export interface SprintVerificationRunView {
  id: string;
  sprintExternalId: string;
  projects: string[];
  status: RunStatus;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  asOf: string | null;
  definitionVersion: string;
  window: unknown;
  summary: unknown;
  unverified: unknown;
  coverage: unknown;
  error: string | null;
  /** Items per category, from the stored list. */
  itemCounts: Partial<Record<ItemCategory, number>>;
  rules: string[];
}

export interface SprintVerificationItemView {
  ref: string;
  code: SprintCode;
  category: ItemCategory;
  metrics: SprintMetric[];
  diffs?: Record<string, [unknown, unknown]>;
  /** Where to read it on the source, so a link works even with no API budget. */
  kind: 'commit' | 'pull_request' | 'issue' | 'jira_account';
}

export type SprintVerificationSource =
  | { kind: 'commit'; ref: string; commit: unknown | null; status: string }
  | { kind: 'pull_request'; ref: string; pullRequest: PullRequestDetail | null }
  | { kind: 'issue'; ref: string; issue: JiraIssueDetail | null }
  | { kind: 'jira_account'; ref: string; note: string };

/**
 * Sprint verification runs (ADR-0017): admin-started, executed on a worker,
 * stored as identifiers and cause codes, kept for two years.
 *
 * A run is a queued row; a worker-only cron claims one at a time with a
 * compare-and-set, never two for one tenant, and executes it inside that
 * tenant's context. No queue, no heartbeat: runs are time-bounded, so one
 * still "running" well past its budget is marked failed (abandoned).
 */
@Injectable()
export class SprintVerificationService {
  private readonly logger = new Logger(SprintVerificationService.name);
  private busy = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly tenantContext: TenantContextService,
    private readonly planning: PlanningService,
    private readonly code: CodeService,
    private readonly detail: SprintHealthDetailService,
    private readonly github: GithubActivityVerifyService,
    private readonly jira: JiraSprintVerifyService,
    @Optional() @Inject(AUDIT_SINK) private readonly audit?: AuditSink,
  ) {}

  // ------------------------------------------------------------- requests

  /** Queues a run. 404 for an unknown sprint; 409 (with the id) while one is active for the same scope. */
  async start(
    tenantId: string,
    actorUserId: string,
    sprintExternalId: string,
    projects: string[],
  ): Promise<{ id: string }> {
    const scope = normalizeProjects(projects);
    const sprint = await this.planning.findSprintByExternalId(
      tenantId,
      sprintExternalId,
    );
    if (!sprint?.startAt) {
      throw new NotFoundException('No such sprint, or it has not started.');
    }
    const id = newId();
    try {
      await this.prisma.sprintVerificationRun.create({
        data: {
          id,
          tenantId,
          sprintExternalId,
          projects: scope,
          scopeKey: scope.join(','),
          actorUserId,
          status: 'queued',
          activeSlot: 'active',
          definitionVersion: DEFINITION_VERSION,
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const active = await this.prisma.sprintVerificationRun.findFirst({
          where: {
            tenantId,
            sprintExternalId,
            scopeKey: scope.join(','),
            activeSlot: 'active',
          },
          select: { id: true },
        });
        throw new ConflictException({
          message:
            'A verification of this sprint and scope is already running.',
          id: active?.id,
        });
      }
      throw err;
    }
    this.audit?.record({
      tenantId,
      actorType: 'user',
      actorId: actorUserId,
      action: 'dashboards.sprint_health.verification.start',
      targetType: 'sprint',
      targetId: sprintExternalId,
      metadata: { runId: id, projects: scope },
    });
    return { id };
  }

  async list(
    tenantId: string,
    sprintExternalId: string,
    projects: string[] | undefined,
    before?: string,
  ): Promise<SprintVerificationRunView[]> {
    const rows = await this.prisma.sprintVerificationRun.findMany({
      where: {
        tenantId,
        sprintExternalId,
        ...(projects
          ? { scopeKey: normalizeProjects(projects).join(',') }
          : {}),
        ...(before ? { id: { lt: before } } : {}),
      },
      orderBy: { id: 'desc' },
      take: LIST_LIMIT,
      // The list never reads the item tuples, which are the bulk of a row.
      select: Object.fromEntries(RUN_FIELDS.map((f) => [f, true])) as Record<
        (typeof RUN_FIELDS)[number],
        true
      >,
    });
    return rows.map(toView);
  }

  async get(tenantId: string, id: string): Promise<SprintVerificationRunView> {
    return toView(await this.row(tenantId, id));
  }

  async items(
    tenantId: string,
    id: string,
    filter: { metric?: string; category?: string; offset?: number },
  ): Promise<{
    items: SprintVerificationItemView[];
    total: number;
    nextOffset: number | null;
  }> {
    const row = await this.row(tenantId, id);
    const bit = filter.metric ? METRIC_BIT[filter.metric as SprintMetric] : 0;
    const all = storedItems(row)
      .filter(([mask]) => !bit || (mask & bit) !== 0)
      .filter(
        ([, code]) =>
          !filter.category || CODE_CATEGORY[code] === filter.category,
      );
    const offset = Math.max(0, filter.offset ?? 0);
    const page = all.slice(offset, offset + PAGE_SIZE).map(toItemView);
    return {
      items: page,
      total: all.length,
      nextOffset: offset + PAGE_SIZE < all.length ? offset + PAGE_SIZE : null,
    };
  }

  /**
   * One discrepancy's source record, read live and never stored. Only refs the
   * run itself recorded can be read, so the route is not a general proxy. The
   * audit row is written strictly, before any source call: with no strict
   * sink wired, nothing is read.
   */
  async source(
    tenantId: string,
    actorUserId: string,
    id: string,
    ref: string,
  ): Promise<SprintVerificationSource> {
    const row = await this.row(tenantId, id);
    const item = storedItems(row).find(([, , r]) => r === ref);
    if (!item) {
      throw new NotFoundException('This run recorded no such item.');
    }
    if (!this.audit?.recordStrict) {
      throw new ServiceUnavailableException(
        'Source reads need the audit log; none is configured.',
      );
    }
    await this.audit.recordStrict({
      tenantId,
      actorType: 'user',
      actorId: actorUserId,
      action: 'dashboards.sprint_health.verification.source',
      targetType: 'sprint_verification_run',
      targetId: id,
      metadata: { ref, code: item[1] },
    });
    const kind = refKind(ref);
    if (kind === 'commit') {
      const [repoFullName, sha] = ref.split('@');
      const [lookup] = await this.github.lookupCommits(tenantId, [
        { repoFullName, sha },
      ]);
      return {
        kind,
        ref,
        status: lookup?.status ?? 'unverified',
        commit: lookup?.status === 'found' ? lookup.commit : null,
      };
    }
    if (kind === 'pull_request') {
      const at = ref.lastIndexOf('#');
      const pullRequest = await this.github.describePull(
        tenantId,
        ref.slice(0, at),
        ref.slice(at + 1),
      );
      return { kind, ref, pullRequest: pullRequest ?? null };
    }
    if (kind === 'issue') {
      const issue = await this.jira.describeIssue(tenantId, ref);
      return { kind, ref, issue: issue ?? null };
    }
    return {
      kind,
      ref,
      note: 'A Jira account no developer is mapped to. Map it on Admin → Identities; the account is not read from Jira.',
    };
  }

  // ------------------------------------------------------------ execution

  /** Worker-only: claim and execute one queued run per tick. */
  @Cron(CronExpression.EVERY_MINUTE)
  async pickUp(): Promise<void> {
    if (!this.shouldRun() || this.busy) return;
    this.busy = true;
    try {
      await this.markAbandoned();
      const claimed = await this.claim();
      if (claimed) {
        await this.tenantContext.runWithTenant(claimed.tenantId, () =>
          this.execute(claimed.id, claimed.tenantId),
        );
      }
    } catch (err) {
      this.logger.error(`sprint verification pickup failed: ${String(err)}`);
    } finally {
      this.busy = false;
    }
  }

  /** Worker-only, daily: delete runs past their retention. */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async purge(now: Date = new Date()): Promise<number> {
    if (!this.shouldRun()) return 0;
    const cutoff = new Date(
      now.getTime() - sprintVerifyRetentionDays() * 86_400_000,
    );
    let deleted = 0;
    const byTenant = new Map<string, number>();
    for (;;) {
      const batch = await this.prisma.sprintVerificationRun.findMany({
        where: { requestedAt: { lt: cutoff }, activeSlot: null },
        select: { id: true, tenantId: true },
        take: PURGE_BATCH,
      });
      if (batch.length === 0) break;
      const res = await this.prisma.sprintVerificationRun.deleteMany({
        where: { id: { in: batch.map((r) => r.id) } },
      });
      deleted += res.count;
      for (const r of batch) {
        byTenant.set(r.tenantId, (byTenant.get(r.tenantId) ?? 0) + 1);
      }
      if (batch.length < PURGE_BATCH) break;
    }
    for (const [tenantId, count] of byTenant) {
      this.audit?.record({
        tenantId,
        actorType: 'system',
        action: 'dashboards.sprint_health.verification.purge',
        targetType: 'sprint_verification_run',
        metadata: { deleted: count, before: cutoff.toISOString() },
      });
    }
    return deleted;
  }

  /** A run still "running" past its budget plus five minutes died with its process. */
  private async markAbandoned(): Promise<void> {
    const cutoff = new Date(Date.now() - sprintVerifyTimeBudgetMs() - 300_000);
    await this.prisma.sprintVerificationRun.updateMany({
      where: { status: 'running', startedAt: { lt: cutoff } },
      data: {
        status: 'failed',
        activeSlot: null,
        finishedAt: new Date(),
        error: 'Abandoned: the run stopped without finishing.',
      },
    });
  }

  /**
   * The oldest queued run whose tenant has none running — the one cross-tenant
   * read in this feature, and it selects ids only. Claimed by compare-and-set.
   * Safe with several workers: all walk the queue in the same order, so one
   * that loses a row to another then counts that row as running and moves on.
   */
  private async claim(): Promise<{ id: string; tenantId: string } | null> {
    const queued = await this.prisma.sprintVerificationRun.findMany({
      where: { status: 'queued' },
      select: { id: true, tenantId: true },
      orderBy: { requestedAt: 'asc' },
      take: 20,
    });
    for (const candidate of queued) {
      const running = await this.prisma.sprintVerificationRun.count({
        where: { tenantId: candidate.tenantId, status: 'running' },
      });
      if (running > 0) continue;
      const res = await this.prisma.sprintVerificationRun.updateMany({
        where: { id: candidate.id, status: 'queued' },
        data: { status: 'running', startedAt: new Date() },
      });
      if (res.count === 1) return candidate;
    }
    return null;
  }

  /** Runs one claimed verification. Public for tests; the cron is the only production caller. */
  async execute(id: string, tenantId: string): Promise<void> {
    const started = Date.now();
    const deadline = started + sprintVerifyTimeBudgetMs();
    try {
      const run = await this.prisma.sprintVerificationRun.findFirst({
        where: { id, tenantId },
      });
      if (!run) return;
      const asOf = new Date();
      const records = await this.detail.commitActivityRecords(
        tenantId,
        run.sprintExternalId,
        run.projects,
        asOf,
        { fresh: true },
      );
      if (!records) {
        await this.finish(id, tenantId, run.actorUserId, {
          status: 'failed',
          error: 'The sprint has no start date, or no longer exists.',
        });
        return;
      }
      const { window: win, sprint } = records;
      const [gh, jira] = await Promise.all([
        this.github.verifySprint({
          tenantId,
          from: win.from,
          to: win.to,
          deadline,
        }),
        this.jira.readSprint({
          tenantId,
          connectionId: sprint.connectionId,
          sprintExternalId: run.sprintExternalId,
          projects: run.projects,
          deadline,
        }),
      ]);
      const sprintKeys = new Set(records.sprintKeys);

      // ---- SprintIQ side: who the board counts, with evidence refs --------
      const sqCommitters = new Map<string, string[]>();
      for (const c of records.commits) {
        const a = records.attribute(c);
        const key = a.counted
          ? records.people.committerKey(a.developer!)
          : null;
        if (key) push(sqCommitters, key, commitEvidence(c.repoFullName, c.sha));
      }
      const sqAssignees = new Map<string, string[]>();
      for (const issue of records.assignedIssues) {
        if (!issue.assigneeLogin && !issue.assigneeName) continue;
        const key = records.people.assigneeKey({
          login: issue.assigneeLogin,
          name: issue.assigneeName,
          developer: records.bridge(issue.assigneeLogin, issue.assigneeName),
        });
        if (key) push(sqAssignees, key, issue.key);
      }

      // ---- Source side, keyed the same way --------------------------------
      const { linked, unclear } = linkGithubCommits(
        {
          commits: gh.commits,
          prs: gh.pullRequests,
        },
        sprintKeys,
        records.firstSeenBranches,
      );
      const srcCommitters = new Map<string, string[]>();
      const unmappedCommitters = new Map<string, string>();
      for (const c of linked.values()) {
        const a = records.attribute({
          authorLogin: c.authorLogin ?? null,
          authorEmail: c.authorEmail ?? null,
        });
        const evidence = commitEvidence(c.repoFullName, c.sha);
        if (!a.mapped && a.counted) {
          const who = (c.authorLogin ?? c.authorEmail ?? '').toLowerCase();
          if (who && !unmappedCommitters.has(who)) {
            unmappedCommitters.set(who, evidence);
          }
        }
        const key = a.counted
          ? records.people.committerKey(a.developer!)
          : null;
        if (key) push(srcCommitters, key, evidence);
      }
      const srcAssignees = new Map<string, string[]>();
      const unmappedAssignees = new Set<string>();
      const countedIssues = new Set(records.assignedIssues.map((i) => i.key));
      for (const issue of jira.issues) {
        if (issue.type === 'other' || !issue.assigneeAccountId) continue;
        // The sprint's own items count whatever their status; only an issue
        // the tile does not hold is left out for being finished before.
        if (!countedIssues.has(issue.key) && doneBeforeWindow(issue, win.from))
          continue;
        const developer = records.bridge(
          issue.assigneeAccountId,
          issue.assigneeName ?? null,
        );
        if (!developer)
          unmappedAssignees.add(`jira:${issue.assigneeAccountId}`);
        const key = records.people.assigneeKey({
          login: issue.assigneeAccountId,
          name: issue.assigneeName ?? null,
          developer,
        });
        if (key) push(srcAssignees, key, issue.key);
      }

      // ---- Key-only reads: stored but not counted vs never collected ------
      const tileShas = new Set(records.commits.map((c) => c.sha));
      const ghShas = new Set(gh.commits.map((c) => c.sha));
      const tileRefs = new Set(
        records.prs.map((p) => `${p.repoFullName}#${p.externalNumber}`),
      );
      const ghOnlyPrs = gh.pullRequests.filter(
        (p) => !tileRefs.has(`${p.repoFullName}#${p.number}`),
      );
      const commitGaps = gh.unverified.filter((u) => u.kind === 'commits');
      const partlyRead: ReadonlySet<string> | 'all' = commitGaps.some(
        (u) => !u.repoFullName,
      )
        ? 'all'
        : new Set(commitGaps.map((u) => u.repoFullName!));
      // Worth asking about only where the read was whole; elsewhere the commit
      // may sit on the branch that was not read.
      const toLookUp = records.commits.filter(
        (c) =>
          !ghShas.has(c.sha) &&
          partlyRead !== 'all' &&
          !partlyRead.has(c.repoFullName),
      );
      const sqOnlyCommits = toLookUp.slice(0, LOOKUP_CAP);
      const [storedCommits, storedPrs, storedIssues, lookups] =
        await Promise.all([
          this.code.findCommitsByShas(
            tenantId,
            [...linked.keys(), ...unclear.keys()].filter(
              (sha) => !tileShas.has(sha),
            ),
          ),
          this.storedPrs(tenantId, ghOnlyPrs),
          this.planning.findByKeys(
            tenantId,
            jira.issues.map((i) => i.key),
          ),
          sqOnlyCommits.length > 0
            ? this.github.lookupCommits(
                tenantId,
                sqOnlyCommits.map((c) => ({
                  repoFullName: c.repoFullName,
                  sha: c.sha,
                })),
                { deadline },
              )
            : Promise.resolve([]),
        ]);

      const unverified: Record<string, unknown>[] = [
        ...gh.unverified.map((u) => ({ source: 'github', ...u })),
        ...jira.unverified.map((u) => ({ source: 'jira', ...u })),
      ];
      // Parity: the records must add up to the numbers the board showed.
      const authored = records.commits.filter(
        (c) => (c.parentCount ?? 0) <= 1,
      ).length;
      if (
        authored !== records.view.commits ||
        records.prs.length !== records.view.prsRaised
      ) {
        unverified.push({
          source: 'sprintiq',
          kind: 'internal',
          reason: 'internal_count_mismatch',
          detail: `The records behind the tiles do not add up (${authored} commits vs ${records.view.commits}, ${records.prs.length} PRs vs ${records.view.prsRaised}).`,
        });
      }
      const storedComplete = !records.view.linkage.truncated;
      if (!storedComplete) {
        unverified.push({
          source: 'sprintiq',
          kind: 'commits',
          reason: 'read_limit',
          detail:
            'SprintIQ holds more commits for these dates than one read returns, so the oldest were not counted.',
        });
      }
      const commitsComplete = commitGaps.length === 0;
      const prsComplete = !gh.unverified.some(
        (u) => u.kind === 'pull_requests' || u.kind === 'reviews',
      );

      const result = reconcileSprint({
        asOf,
        window: { from: win.from, to: win.to },
        sprintOpen: !sprint.endAt || sprint.endAt > asOf,
        sprintKeys,
        sprintiq: {
          view: records.view,
          commitsComplete: storedComplete,
          commits: records.commits.map((c) => ({
            sha: c.sha,
            repoFullName: c.repoFullName,
            parentCount: c.parentCount,
            committedAt: c.committedAt,
          })),
          prs: records.prs,
          committers: sqCommitters,
          assignees: sqAssignees,
          firstSeenBranches: records.firstSeenBranches,
          issues: records.assignedIssues.map((i) => ({
            key: i.key,
            type: i.type,
            assigneeLogin: i.assigneeLogin,
          })),
        },
        github: {
          commits: gh.commits,
          prs: gh.pullRequests,
          commitsComplete,
          prsComplete,
          partlyRead,
          syncedThrough: gh.coverage.syncedThrough,
        },
        jira: {
          issues: jira.issues,
          complete: jira.complete,
          syncedThrough: jira.syncedThrough,
        },
        people: {
          committers: srcCommitters,
          assignees: srcAssignees,
          unmappedCommitters: [...unmappedCommitters.values()],
          unmappedAssignees: [...unmappedAssignees],
        },
        stored: {
          commitShas: new Set(storedCommits.map((c) => c.sha)),
          prs: storedPrs,
          issues: new Map(
            storedIssues.map((s) => [
              s.externalKey,
              { sprintExternalId: s.sprintExternalId },
            ]),
          ),
          commitLookups: new Map(lookups.map((l) => [l.sha, l.status])),
        },
        unverifiedCount: unverified.length,
      });

      await this.finish(id, tenantId, run.actorUserId, {
        status: result.status,
        asOf,
        window: {
          from: win.from.toISOString(),
          to: win.to.toISOString(),
          sprintOpen: !sprint.endAt || sprint.endAt > asOf,
        },
        summary: result.summary,
        items: result.items,
        unverified: unverified.slice(0, UNVERIFIED_CAP) as object[],
        coverage: {
          github: gh.coverage,
          jira: { requests: jira.requests, issues: jira.issues.length },
          itemsTruncated: result.itemsTruncated,
          unverifiedTruncated: Math.max(0, unverified.length - UNVERIFIED_CAP),
          commitLookups: lookups.length,
          commitLookupsSkipped: Math.max(0, toLookUp.length - LOOKUP_CAP),
          durationMs: Date.now() - started,
        },
      });
    } catch (err) {
      this.logger.error(`sprint verification ${id} failed: ${String(err)}`);
      await this.finish(id, tenantId, null, {
        status: 'failed',
        error: 'The run failed; see the server log.',
      });
    }
  }

  /** Final write, by compare-and-set: a run already marked abandoned stays so. */
  private async finish(
    id: string,
    tenantId: string,
    actorUserId: string | null,
    data: {
      status: RunStatus;
      asOf?: Date;
      window?: object;
      summary?: object;
      items?: SprintItem[];
      unverified?: object[];
      coverage?: object;
      error?: string;
    },
  ): Promise<void> {
    const res = await this.prisma.sprintVerificationRun.updateMany({
      where: { id, tenantId, status: 'running' },
      data: {
        status: data.status,
        activeSlot: null,
        finishedAt: new Date(),
        ...(data.asOf ? { asOf: data.asOf } : {}),
        ...(data.window ? { window: data.window } : {}),
        ...(data.summary ? { summary: data.summary } : {}),
        ...(data.items ? { items: data.items as Prisma.InputJsonValue } : {}),
        ...(data.unverified
          ? { unverified: data.unverified as Prisma.InputJsonValue }
          : {}),
        ...(data.coverage ? { coverage: data.coverage } : {}),
        ...(data.error ? { error: data.error } : {}),
      },
    });
    if (res.count === 1) {
      this.audit?.record({
        tenantId,
        actorType: 'system',
        action: 'dashboards.sprint_health.verification.finish',
        targetType: 'sprint_verification_run',
        targetId: id,
        metadata: {
          status: data.status,
          items: data.items?.length ?? 0,
          requestedBy: actorUserId,
        },
      });
    }
  }

  /** Stored PR rows for GitHub-only refs, across every repo id the name has had. */
  private async storedPrs(
    tenantId: string,
    prs: { repoFullName: string; number: string }[],
  ): Promise<Map<string, { openedAt: Date | null }>> {
    if (prs.length === 0) return new Map();
    const names = [...new Set(prs.map((p) => p.repoFullName))];
    const ids = await this.code.repoIdsByName(tenantId, names);
    const refs = prs.flatMap((p) =>
      [...(ids.get(p.repoFullName) ?? []), legacyRepoId(p.repoFullName)].map(
        (repoId) => ({ repoId, externalNumber: p.number }),
      ),
    );
    const rows = await this.code.findPullRequestsByNumbers(tenantId, refs);
    const out = new Map<string, { openedAt: Date | null }>();
    for (const row of rows) {
      out.set(`${row.repoFullName}#${row.externalNumber}`, {
        openedAt: row.openedAt,
      });
    }
    return out;
  }

  private async row(
    tenantId: string,
    id: string,
  ): Promise<SprintVerificationRun> {
    const row = await this.prisma.sprintVerificationRun.findFirst({
      where: { id, tenantId },
    });
    if (!row) throw new NotFoundException('No such verification run.');
    return row;
  }

  private shouldRun(): boolean {
    const role = this.config.get<AppRole>('appRole') ?? AppRole.API;
    const env = this.config.get<string>('env') ?? 'development';
    return env !== 'production' || roleRunsScheduler(role);
  }
}

// ---------------------------------------------------------------- helpers

/** Upper-case, valid Jira project keys, de-duplicated and sorted: the run's scope. */
export function normalizeProjects(projects: string[]): string[] {
  return [
    ...new Set(
      projects
        .map((p) => p.trim().toUpperCase())
        .filter((p) => PROJECT_KEY.test(p)),
    ),
  ].sort();
}

function push(map: Map<string, string[]>, key: string, ref: string): void {
  const refs = map.get(key);
  if (refs) refs.push(ref);
  else map.set(key, [ref]);
}

function storedItems(row: SprintVerificationRun): SprintItem[] {
  return Array.isArray(row.items) ? (row.items as unknown as SprintItem[]) : [];
}

export function refKind(ref: string): SprintVerificationItemView['kind'] {
  if (ref.startsWith('jira:')) return 'jira_account';
  if (/@[0-9a-f]{40}$/i.test(ref)) return 'commit';
  if (/#\d+$/.test(ref)) return 'pull_request';
  return 'issue';
}

function toItemView(item: SprintItem): SprintVerificationItemView {
  const [mask, code, ref, diffs] = item;
  return {
    ref,
    code,
    category: CODE_CATEGORY[code],
    metrics: (Object.keys(METRIC_BIT) as SprintMetric[]).filter(
      (m) => (mask & METRIC_BIT[m]) !== 0,
    ),
    ...(diffs ? { diffs } : {}),
    kind: refKind(ref),
  };
}

const RUN_FIELDS = [
  'id',
  'sprintExternalId',
  'projects',
  'status',
  'requestedAt',
  'startedAt',
  'finishedAt',
  'asOf',
  'definitionVersion',
  'window',
  'summary',
  'unverified',
  'coverage',
  'error',
] as const;

type RunRow = Pick<SprintVerificationRun, (typeof RUN_FIELDS)[number]>;

function toView(row: RunRow): SprintVerificationRunView {
  // Per category, from the summary's per-code counts (taken before the cap).
  const itemCounts: Partial<Record<ItemCategory, number>> = {};
  const codes =
    (row.summary as { codes?: Partial<Record<SprintCode, number>> } | null)
      ?.codes ?? {};
  for (const [code, n] of Object.entries(codes)) {
    const category = CODE_CATEGORY[code as SprintCode];
    if (category && n) itemCounts[category] = (itemCounts[category] ?? 0) + n;
  }
  return {
    id: row.id,
    sprintExternalId: row.sprintExternalId,
    projects: row.projects,
    status: row.status as RunStatus,
    requestedAt: row.requestedAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    asOf: row.asOf?.toISOString() ?? null,
    definitionVersion: row.definitionVersion,
    window: row.window,
    summary: row.summary,
    unverified: row.unverified,
    coverage: row.coverage,
    error: row.error,
    itemCounts,
    rules: SPRINT_VERIFICATION_RULES,
  };
}
