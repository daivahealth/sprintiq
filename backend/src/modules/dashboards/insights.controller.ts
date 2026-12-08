import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Optional,
  Post,
  Query,
  ServiceUnavailableException,
  StreamableFile,
} from '@nestjs/common';
import { AUDIT_SINK, AuditSink } from '../../common/audit/audit-sink';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { Role } from '../../common/auth/role.enum';
import { Roles } from '../../common/auth/roles.decorator';
import { AuthUser } from '../../common/tenancy/tenant-context.service';
import {
  istDateKey,
  istDayEnd,
  istDayStart,
  istWindowFloor,
  previousWorkingDayKey,
} from '../../common/time';
import { CorrelationService } from '../../correlation/correlation.service';
import { ActivityVerificationService } from '../../metrics/activity-verification.service';
import { DeveloperActivityService } from '../../metrics/developer-activity.service';
import { InsightsService } from '../../metrics/insights.service';
import { NoCommitDetectionService } from '../../metrics/no-commit-detection.service';
import {
  effortsCsv,
  effortsCsvFilename,
} from '../../metrics/sprint-efforts-csv';
import { SprintHealthDetailService } from '../../metrics/sprint-health-detail.service';
import { CodeService } from '../code/code.service';
import { ConnectionsService } from '../connections/connections.service';
import {
  ACTIVITY_WINDOWS,
  parseDateKeyParam,
  resolveActivityRange,
} from './activity-range';
import { parseList } from './catalog.controller';

const ALL_ROLES = Object.values(Role);

/**
 * Longest range one verification may cover. Bounds the GitHub read (branch
 * histories scale with the range), and a month is the unit admins check in.
 */
export const VERIFY_MAX_DAYS = 31;

/**
 * The COMMON dashboards (not persona pages): every dashboard is metric-centric
 * and assignable to roles. Defaults below give all roles everything; per-tenant
 * assignment overrides are an admin feature on the roadmap (DASHBOARDS.md).
 */
export const DASHBOARD_REGISTRY: {
  key: string;
  title: string;
  path: string;
  description: string;
  roles: Role[];
  /**
   * Subsections of one dashboard, rendered as nested nav under the parent.
   *
   * Only Engineering Activity has these today. They are children rather than
   * four peer entries because they share one window, one dataset and one
   * purpose — listing them flat would read as four boards and grow the
   * sidebar by four permanent items (DASHBOARDS.md §4.4).
   */
  children?: {
    key: string;
    title: string;
    path: string;
    description: string;
    /**
     * Narrows the child to these roles; absent means everyone who sees the
     * parent. Filtered out of the payload, never sent.
     */
    roles?: Role[];
  }[];
  /**
   * `'later'` puts the entry in the sidebar's collapsed **Later** group
   * instead of the main list (decided 2026-10-15): the primary nav is cut to
   * the boards in active use, and everything else stays one click away rather
   * than being removed. Absent means primary. Omitted from the payload when
   * absent, so a frontend that predates it renders every entry flat, as before.
   */
  group?: 'later';
}[] = [
  // First in the nav (moved 2026-09-04); Sprint Health follows it, then the
  // Later group (2026-10-15). This array's order IS the sidebar
  // order — `/assignments` filters by role and hands it over unchanged — so
  // position here is a product decision, not a listing detail.
  //
  // Renamed from "Developer Activity" on 2026-08-31. The `key`s deliberately
  // keep the old name: they are role-assignment identifiers, not display text,
  // and rewriting them would silently drop any per-tenant assignment override
  // stored against them. Only `title` and `path` are user-facing.
  {
    key: 'developer-activity',
    title: 'Engineering Activity',
    path: '/engineering-activity/overview',
    description:
      'Team activity, the watchlist, one developer’s profile, and the review queue.',
    roles: ALL_ROLES,
    children: [
      {
        key: 'developer-activity-overview',
        title: 'Overview',
        path: '/engineering-activity/overview',
        description:
          'Team-shaped totals, the daily commit series, and data-health coverage.',
      },
      {
        key: 'developer-activity-watchlist',
        title: 'Watchlist',
        path: '/engineering-activity/watchlist',
        description:
          'Who has shown no tracked signal lately, and who is committing outside the plan. A prompt to ask, not a verdict.',
      },
      {
        key: 'developer-activity-developer',
        title: 'Developer',
        path: '/engineering-activity/developer',
        description:
          'One developer’s commits, repos, PRs and assigned work — activity context, never a ranking.',
      },
      {
        key: 'developer-activity-pr-status',
        title: 'PR Status',
        path: '/engineering-activity/pr-status',
        description:
          'Pull requests waiting on review and how review load is spread.',
      },
      // Moved here from the admin nav on 2026-10-30: the list decides who
      // every subpage above shows, so it lives beside them. Still admin-only.
      {
        key: 'developer-activity-tracked-developers',
        title: 'Developers with No GH-Recorded Activity',
        path: '/engineering-activity/tracked-developers',
        description:
          'Who Engineering Activity shows per person, and who the daily no-activity digest reports on.',
        roles: [Role.ADMIN],
      },
    ],
  },
  {
    key: 'sprint-health',
    title: 'Sprint Health',
    path: '/sprint-health',
    description: 'Committed vs completed, linkage coverage, by-type progress.',
    roles: ALL_ROLES,
    // Efforts (2026-11-23, ADR-0014) and People (2026-12-02) are admin-only,
    // so for every other role this filters down to the board alone and the
    // nav shows no sub-items.
    children: [
      {
        key: 'sprint-health-board',
        title: 'Board',
        path: '/sprint-health',
        description:
          'Commit activity, check-ins, productivity, quality and release candidates for one sprint.',
      },
      {
        key: 'sprint-health-efforts',
        title: 'Efforts',
        path: '/sprint-health/efforts',
        description:
          'Jira hours logged per day, for the people on Sprint Health’s list, A–Z. Admins only.',
        roles: [Role.ADMIN],
      },
      {
        key: 'sprint-health-people',
        title: 'People',
        path: '/sprint-health/people',
        description:
          'Sprint Health’s own editable list of people — who Efforts shows. Admins only.',
        roles: [Role.ADMIN],
      },
    ],
  },
  // ── Later (2026-10-15) ──────────────────────────────────────────────────
  // Everything below sits in the sidebar's collapsed Later group. The boards
  // still work and keep their routes; they are just not the primary nav.
  //
  // Delivery Explorer was the `/` landing page until this change. It moved to
  // `/delivery-explorer` so `/` can land on Engineering Activity, the first
  // primary entry. Its `key` is unchanged — keys are role-assignment ids.
  {
    key: 'delivery',
    title: 'Delivery Explorer',
    path: '/delivery-explorer',
    description: 'Any metric × scope × grouping over the delivery graph.',
    roles: ALL_ROLES,
    group: 'later',
  },
  {
    key: 'sprint-risk',
    title: 'Sprint Risk',
    path: '/sprint-risk',
    description: 'Open items without code, open bugs, unestimated work.',
    roles: ALL_ROLES,
    group: 'later',
  },
  {
    key: 'velocity',
    title: 'Velocity',
    path: '/velocity',
    description: 'Completed vs committed points per closed sprint.',
    roles: ALL_ROLES,
    group: 'later',
  },
  {
    key: 'forecast',
    title: 'Forecasting',
    path: '/forecast',
    description: 'Average velocity vs remaining backlog → projected finish.',
    roles: ALL_ROLES,
    group: 'later',
  },
  {
    key: 'productivity',
    title: 'Productivity',
    path: '/productivity',
    description: 'Weekly throughput: items, points, merged PRs, changed LOC.',
    roles: ALL_ROLES,
    group: 'later',
  },
  {
    key: 'efficiency',
    title: 'Efficiency',
    path: '/efficiency',
    description: 'PR + story cycle times and Jira↔GitHub traceability.',
    roles: ALL_ROLES,
    group: 'later',
  },
  {
    key: 'flow',
    title: 'Flow',
    path: '/flow',
    description:
      'Cycle time, WIP and ageing from the status-transition timeline.',
    roles: ALL_ROLES,
    group: 'later',
  },
  {
    key: 'project-activity',
    title: 'Project Activity',
    path: '/project-activity',
    description:
      'Most-active projects (commits + LOC across mapped repos) by day/week/month.',
    roles: ALL_ROLES,
    group: 'later',
  },
  {
    key: 'top-repos',
    title: 'Top Repos',
    path: '/top-repos',
    description: 'Repositories ranked by commit/LOC volume.',
    roles: ALL_ROLES,
    group: 'later',
  },
  // Team Capacity was retired into Engineering Activity §Watchlist (2026-08-25).
  // It answered "who has no PR activity in this window" — the same question,
  // over a narrower signal set, that the Watchlist's recency buckets answer
  // over commits, PRs opened, merges and reviews together. Two routes for one
  // question is the duplication this section was reorganised to remove; the
  // frontend redirects `/team-capacity` so existing links keep working.
];

/**
 * The registry entries a user with `userRoles` may see, in sidebar order.
 *
 * `children` and `group` are omitted rather than sent empty, so a frontend
 * deployed before either existed sees exactly the payload it saw before.
 */
export function dashboardAssignments(userRoles: readonly string[]) {
  const roles = new Set(userRoles);
  return DASHBOARD_REGISTRY.filter((d) =>
    d.roles.some((r) => roles.has(r)),
  ).map(({ key, title, path, description, children, group }) => {
    const visible = (children ?? [])
      .filter((c) => !c.roles || c.roles.some((r) => roles.has(r)))
      .map(({ roles: _roles, ...child }) => child);
    return {
      key,
      title,
      path,
      description,
      // One visible child is the parent itself under another name (Sprint
      // Health for non-admins: Board only). Sent as no children, so the nav
      // renders exactly as it did before the section had any.
      ...(visible.length > 1 ? { children: visible } : {}),
      ...(group ? { group } : {}),
    };
  });
}

/** BC-13 insight endpoints backing the common dashboards. JWT + tenant-scoped. */
@Controller('dashboards')
export class InsightsController {
  constructor(
    private readonly insights: InsightsService,
    private readonly detail: SprintHealthDetailService,
    private readonly devActivity: DeveloperActivityService,
    private readonly correlation: CorrelationService,
    private readonly code: CodeService,
    // Read-only, for the collection watermark the 12-month trend needs to tell
    // an empty month from an unwalked one. BC-13 never reaches a source itself.
    private readonly connections: ConnectionsService,
    // The digest's own detection, for the admin-only previous-day view.
    private readonly noCommit: NoCommitDetectionService,
    private readonly verification: ActivityVerificationService,
    @Optional() @Inject(AUDIT_SINK) private readonly audit?: AuditSink,
  ) {}

  /**
   * Developer activity verification — what SprintIQ stored for one developer
   * and range, reconciled record by record against an independent GitHub read
   * (docs/features/DASHBOARDS.md §4.4.3).
   *
   * **Admins only**: it is a data-quality tool for whoever runs collection,
   * and it spends the tenant's GitHub quota. POST because each call is an
   * action against GitHub, not a cacheable read — but it is read-only: nothing
   * is written to activity tables. Every run is audit-logged with its outcome.
   */
  @Roles(Role.ADMIN)
  @Post('developer-activity/verify')
  @HttpCode(200)
  async verifyDeveloperActivity(
    @CurrentUser() user: AuthUser,
    @Body()
    body: { developer?: string; from?: string; to?: string; scope?: string },
  ) {
    const developer = body?.developer?.trim();
    if (!developer) {
      throw new BadRequestException('developer is required.');
    }
    const scope = body.scope ?? 'active';
    if (scope !== 'active' && scope !== 'all') {
      throw new BadRequestException('scope must be "active" or "all".');
    }
    const fromKey = parseDateKeyParam(body.from, 'from');
    const toKey = parseDateKeyParam(body.to, 'to');
    if (!fromKey || !toKey) {
      throw new BadRequestException(
        'from and to are required IST dates (YYYY-MM-DD).',
      );
    }
    if (fromKey > istDateKey(new Date())) {
      throw new BadRequestException('from cannot be in the future.');
    }
    const range = resolveActivityRange('custom', fromKey, toKey);
    if (range.windowDays > VERIFY_MAX_DAYS) {
      throw new BadRequestException(
        `A verification covers at most ${VERIFY_MAX_DAYS} days.`,
      );
    }

    const report = await this.verification.verify(
      user.tenantId,
      developer,
      range.from,
      range.to,
      scope,
    );
    await this.audit?.record({
      tenantId: user.tenantId,
      actorType: 'user',
      actorId: user.userId,
      action: 'dashboards.developer_activity.verify',
      targetType: 'developer',
      targetId: developer,
      metadata: {
        from: fromKey,
        to: toKey,
        scope,
        status: report.status,
        discrepancies: report.items.filter((i) => i.category !== 'unverifiable')
          .length,
        unverifiedScopes: report.unverified.length,
        reposScanned: report.coverage.reposScanned.length,
        durationMs: report.coverage.durationMs,
      },
    });
    return report;
  }

  /**
   * Tracked developers with no delivery signal on one IST working day — the
   * daily digest's list, shown in the app (ADR-0009, 2026-10-19 amendment).
   *
   * **Admins only**, by the decision that permits it: the list names people,
   * and the exception covers this one admin surface beside the Teams channel.
   * Read-only — the digest's own `detect`, no run row, no message — and every
   * view is audit-logged. `day` defaults to the previous working day.
   */
  @Roles(Role.ADMIN)
  @Get('developer-activity/watchlist/previous-day')
  async previousDayInactive(
    @CurrentUser() user: AuthUser,
    @Query('day') day?: string,
  ) {
    const key = day ? parseDateKeyParam(day, 'day') : previousWorkingDayKey();
    if (!key) {
      throw new BadRequestException('day must be an IST date, YYYY-MM-DD.');
    }
    if (key > istDateKey(new Date())) {
      throw new BadRequestException('day cannot be in the future.');
    }
    const view = await this.noCommit.previousDayView(user.tenantId, key);
    await this.audit?.record({
      tenantId: user.tenantId,
      actorType: 'user',
      actorId: user.userId,
      action: 'dashboards.watchlist.previous_day.view',
      targetType: 'reported_day',
      targetId: key,
      metadata: { outcome: view.outcome, flaggedCount: view.flagged.length },
    });
    return view;
  }

  /** Dashboards visible to the current user's roles (role-based assignment). */
  @Get('assignments')
  assignments(@CurrentUser() user: AuthUser) {
    return { dashboards: dashboardAssignments(user.roles) };
  }

  /** Work-item detailing: story/bug/subtask/epic rows + linked PRs. */
  @Get('work-items')
  workItems(
    @Query('projects') projects?: string,
    @Query('types') types?: string,
    @Query('sprint') sprint?: string,
    @Query('epic') epic?: string,
    @Query('release') release?: string,
    @Query('assignee') assignee?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.insights
      .workItems({
        projects: parseList(projects),
        types: parseList(types),
        sprintExternalId: sprint || undefined,
        epicKey: epic || undefined,
        release: release || undefined,
        assigneeLogin: assignee || undefined,
        from: parseDate(from),
        to: parseDate(to),
      })
      .then((items) => ({ items, computedAt: new Date().toISOString() }));
  }

  /**
   * One card per selected project for each live sprint it has items in, over
   * that project's items only, ranked worst-pace-first. With no project
   * selected nothing is computed (`projectRequired`) — sprints are shared.
   */
  @Get('sprint-health/active')
  async activeSprintsHealth(@Query('projects') projects?: string) {
    const view = await this.insights.activeSprintsHealth(parseList(projects));
    return { ...view, computedAt: new Date().toISOString() };
  }

  @Get('sprint-health')
  async sprintHealth(
    @Query('sprint') sprint?: string,
    @Query('projects') projects?: string,
  ) {
    const id = requireParam(sprint, 'sprint');
    // A sprint can hold work from 25 projects; the panels answer for the
    // projects the reader has selected, not for the whole organisation.
    const scope = parseList(projects);
    const [view, commitActivity, productivity, qualityCheck, workBreakdown] =
      await Promise.all([
        this.insights.sprintHealth(id, scope),
        this.detail.commitActivity(id, scope),
        this.detail.productivity(id, scope),
        this.detail.qualityCheck(id, scope),
        this.detail.workBreakdown(id, scope),
      ]);
    if (!view) {
      throw new NotFoundException('Sprint not found.');
    }
    return {
      ...view,
      commitActivity,
      productivity,
      qualityCheck,
      workBreakdown,
      computedAt: new Date().toISOString(),
    };
  }

  /**
   * Ticket movement per developer per day. Its own route because the grid
   * pages by date range — folding it into `sprint-health` would re-run every
   * sprint aggregate on each page flip.
   */
  @Get('sprint-health/check-ins')
  async sprintCheckIns(
    @Query('sprint') sprint?: string,
    @Query('projects') projects?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    // `from`/`to` are IST calendar-date keys ("2026-08-31"), the same
    // convention `resolveActivityRange` uses for a custom range — NOT ISO
    // instants. `new Date('2026-08-31')` parses as UTC midnight (05:30 IST),
    // which shifted every page's bounds and made a full IST day unreachable
    // from any page. `istDayStart`/`istDayEnd` convert the key into the
    // actual IST-day instants the service windows against.
    const fromKey = parseDateKeyParam(from, 'from');
    const toKey = parseDateKeyParam(to, 'to');
    const view = await this.detail.checkIns(
      requireParam(sprint, 'sprint'),
      parseList(projects),
      fromKey ? istDayStart(fromKey) : undefined,
      toKey ? istDayEnd(toKey) : undefined,
    );
    if (!view) {
      throw new NotFoundException('Sprint not found.');
    }
    return { ...view, computedAt: new Date().toISOString() };
  }

  /**
   * Sprint Health → Efforts (ADR-0014): Jira hours logged per day by everyone
   * on Sprint Health's own people list, A–Z (amended 2026-12-02).
   *
   * **Admins only, and every view is audit-logged** — the conditions the
   * decision permitting a named per-person figure here was taken on. Not
   * modelled on `developer-activity`, which is open to every role and
   * unaudited; the Watchlist's previous-day view is the precedent. Same
   * `from`/`to` convention as check-ins: IST date keys, not instants.
   *
   * No project filter, deliberately (2026-11-24): the page follows a fixed
   * list of people, so their hours are read across the whole sprint, whatever
   * project each item belongs to.
   */
  @Roles(Role.ADMIN)
  @Get('sprint-health/efforts')
  async sprintEfforts(
    @CurrentUser() user: AuthUser,
    @Query('sprint') sprint?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const sprintId = requireParam(sprint, 'sprint');
    const fromKey = parseDateKeyParam(from, 'from');
    const toKey = parseDateKeyParam(to, 'to');
    const view = await this.detail.efforts(
      sprintId,
      [],
      fromKey ? istDayStart(fromKey) : undefined,
      toKey ? istDayEnd(toKey) : undefined,
    );
    if (!view) {
      throw new NotFoundException('Sprint not found.');
    }
    await this.audit?.record({
      tenantId: user.tenantId,
      actorType: 'user',
      actorId: user.userId,
      action: 'dashboards.sprint_health.efforts.view',
      targetType: 'sprint',
      targetId: sprintId,
      metadata: {
        from: view.days[0] ?? null,
        to: view.days[view.days.length - 1] ?? null,
        shown: view.rows.map((row) => row.displayName),
      },
    });
    return { ...view, computedAt: new Date().toISOString() };
  }

  /**
   * Sprint Health → Efforts as a CSV file (ADR-0014, amendment 2026-12-08):
   * the same view as `sprintEfforts`, over the **whole elapsed sprint** by
   * default — `from` defaults to the sprint's start and `to` to today, both
   * clamped into the elapsed window by the service exactly as the page's are.
   *
   * Admins only, and **every download is audit-logged before the file is
   * produced** — no audit sink, no file. The file keeps the page's
   * conditions (A–Z, no totals, gaps never zeros, the rule and disclosures
   * written in): `sprint-efforts-csv.ts`.
   */
  @Roles(Role.ADMIN)
  @Get('sprint-health/efforts/export')
  async sprintEffortsExport(
    @CurrentUser() user: AuthUser,
    @Query('sprint') sprint?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<StreamableFile> {
    const sprintId = requireParam(sprint, 'sprint');
    const fromKey = parseDateKeyParam(from, 'from');
    const toKey = parseDateKeyParam(to, 'to');
    // The strict write rejects when the row was not stored; the default
    // `record` swallows failures, which would let the file out unaudited.
    if (!this.audit?.recordStrict) {
      throw new ServiceUnavailableException(
        'The audit log is unavailable, so the export was not produced.',
      );
    }
    const view = await this.detail.efforts(
      sprintId,
      [],
      fromKey ? istDayStart(fromKey) : undefined,
      toKey ? istDayEnd(toKey) : new Date(),
    );
    if (!view) {
      throw new NotFoundException('Sprint not found.');
    }
    const days = {
      from: view.days[0] ?? null,
      to: view.days[view.days.length - 1] ?? null,
    };
    await this.audit.recordStrict({
      tenantId: user.tenantId,
      actorType: 'user',
      actorId: user.userId,
      action: 'dashboards.sprint_health.efforts.export',
      targetType: 'sprint',
      targetId: sprintId,
      metadata: {
        format: 'csv',
        ...days,
        shown: view.rows.map((row) => row.displayName),
      },
    });
    const csv = effortsCsv(view, {
      sprintName: view.sprintName ?? null,
      sprintExternalId: sprintId,
      generatedAt: new Date().toISOString(),
    });
    return new StreamableFile(Buffer.from(csv, 'utf8'), {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="${effortsCsvFilename(sprintId, view.days)}"`,
    });
  }

  /**
   * The Efforts picker: every ongoing sprint in the tenant, newest first, with
   * no project needed (ADR-0014, 2026-11-24). Sprint names and dates only —
   * nobody is named — but admin-only like the page it serves.
   */
  @Roles(Role.ADMIN)
  @Get('sprint-health/efforts/sprints')
  async sprintEffortsSprints() {
    return {
      sprints: await this.insights.ongoingSprints(),
      computedAt: new Date().toISOString(),
    };
  }

  /**
   * Per-release scope: which stories shipped, which are still pending, and
   * the defect load — one card per release the sprint's own items carry.
   * Its own route for the same reason as check-ins: folding it into
   * `sprint-health` would re-run every sprint aggregate just to render one
   * more panel.
   */
  @Get('sprint-health/release-candidates')
  async sprintReleaseCandidates(
    @Query('sprint') sprint?: string,
    @Query('projects') projects?: string,
  ) {
    const rows = await this.detail.releaseCandidates(
      requireParam(sprint, 'sprint'),
      parseList(projects),
    );
    if (!rows) {
      throw new NotFoundException('Sprint not found.');
    }
    return { rows, computedAt: new Date().toISOString() };
  }

  /** Risk of EVERY active sprint in scope, ranked most-at-risk-first. */
  @Get('sprint-risk/active')
  async activeSprintsRisk(@Query('projects') projects?: string) {
    const view = await this.insights.activeSprintsRisk(parseList(projects));
    return { ...view, computedAt: new Date().toISOString() };
  }

  @Get('sprint-risk')
  async sprintRisk(@Query('sprint') sprint?: string) {
    const view = await this.insights.sprintRisk(requireParam(sprint, 'sprint'));
    if (!view) {
      throw new NotFoundException('Sprint not found.');
    }
    return view;
  }

  @Get('velocity')
  velocity(
    @Query('projects') projects?: string,
    @Query('limit') limit?: string,
  ) {
    const n = parseInt(limit ?? '6', 10);
    return this.insights
      .velocity(parseList(projects), Number.isFinite(n) && n > 0 ? n : 6)
      .then((groups) => ({ groups, computedAt: new Date().toISOString() }));
  }

  @Get('forecast')
  forecast(@Query('projects') projects?: string) {
    return this.insights
      .forecast(parseList(projects))
      .then((rows) => ({ rows, computedAt: new Date().toISOString() }));
  }

  @Get('productivity')
  async productivity(
    @CurrentUser() user: AuthUser,
    @Query('projects') projects?: string,
    @Query('repos') repos?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const projectKeys = parseList(projects);
    const scopeRepos = await this.resolveRepos(
      user.tenantId,
      parseList(repos),
      projectKeys,
    );
    const fromDate = parseDate(from) ?? defaultFrom();
    const weeks = await this.insights.productivity(
      projectKeys,
      scopeRepos,
      fromDate,
      parseDate(to),
    );
    return { weeks, computedAt: new Date().toISOString() };
  }

  @Get('efficiency')
  async efficiency(
    @CurrentUser() user: AuthUser,
    @Query('projects') projects?: string,
    @Query('repos') repos?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const projectKeys = parseList(projects);
    const scopeRepos = await this.resolveRepos(
      user.tenantId,
      parseList(repos),
      projectKeys,
    );
    const fromDate = parseDate(from) ?? defaultFrom();
    const view = await this.insights.efficiency(
      projectKeys,
      scopeRepos,
      fromDate,
      parseDate(to),
    );
    return { ...view, computedAt: new Date().toISOString() };
  }

  /**
   * Flow metrics from the status-transition timeline. `agingDays` is the
   * threshold beyond which an in-progress item counts as ageing (METRICS.md
   * makes this tenant-configurable; it's a query param until that config
   * surface exists).
   */
  @Get('flow')
  async flow(
    @Query('projects') projects?: string,
    @Query('agingDays') agingDays?: string,
  ) {
    const threshold = Number(agingDays ?? 7);
    if (!Number.isFinite(threshold) || threshold <= 0) {
      throw new BadRequestException('agingDays must be a positive number.');
    }
    const view = await this.insights.flowMetrics(
      parseList(projects),
      threshold,
    );
    return { ...view, computedAt: new Date().toISOString() };
  }

  /** Most-active projects for day|week|month (commits/LOC over mapped repos). */
  @Get('project-activity')
  async projectActivity(@Query('window') window = 'week') {
    const days = ACTIVITY_WINDOWS[window];
    if (!days) {
      throw new BadRequestException(
        `Unsupported window: ${window}. Supported: ${Object.keys(ACTIVITY_WINDOWS).join(', ')}.`,
      );
    }
    const view = await this.insights.projectActivity(istWindowFloor(days));
    return { window, ...view, computedAt: new Date().toISOString() };
  }

  /**
   * Team-level daily commit log: which developers committed on each day, with
   * counts. Activity context, not a ranking — developers come back
   * alphabetical per day; a volume sort is the reader's explicit act in the
   * UI (DASHBOARDS.md §4.1.3).
   */
  @Get('developer-activity/daily')
  async dailyDeveloperActivity(@Query('window') window = 'month') {
    const days = ACTIVITY_WINDOWS[window] ?? 30;
    const view = await this.insights.dailyCommitActivity(
      [],
      istWindowFloor(days),
    );
    // `windowDays` is the range actually measured, which is not always the one
    // asked for: an unrecognised window falls back to 30 rather than 400ing, so
    // a frontend deployed ahead of this backend keeps working (§ frontend/
    // backend skew). Echoing only the requested key would then label 30 days of
    // data as "90 days" — the board renders its interval from this number so it
    // states what was measured, never what was requested.
    return {
      window,
      windowDays: days,
      ...view,
      computedAt: new Date().toISOString(),
    };
  }

  /**
   * Engineering Activity §Overview — team-shaped totals, the daily commit series
   * with its contributors, and both coverage figures.
   *
   * Carries no per-developer roster on purpose: the Watchlist owns people, and
   * rendering the same roster on both is what made the two pages one dataset
   * (DASHBOARDS.md §4.4.1).
   */
  @Get('developer-activity/overview')
  async developerActivityOverview(
    @Query('window') window = 'week',
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const range = resolveActivityRange(window, from, to);
    const view = await this.devActivity.overview(
      [],
      range.from,
      range.to,
      range.windowDays,
    );
    return { window, ...view };
  }

  /**
   * Engineering Activity §Overview — commit and changed-LOC volume per month
   * over the last year.
   *
   * Takes no window parameter: it is a trend, and one that resized with the
   * section's range selector could not be compared against itself between two
   * visits. The 12 months are fixed and the widget says so on screen.
   *
   * The collection watermark is read here rather than inside the metrics
   * service so BC-8 keeps its hands off connection tables — the same
   * composition the freshness endpoint does, and the reason a month the
   * backfill never reached can be drawn as a gap instead of a zero.
   */
  @Get('developer-activity/monthly-trend')
  async developerActivityMonthlyTrend(@CurrentUser() user: AuthUser) {
    const freshness = await this.connections.getDataFreshness(user.tenantId);
    return this.devActivity.monthlyTrend([], freshness.collectedBackTo);
  }

  /**
   * Engineering Activity §Watchlist — recency buckets and the planning gap.
   *
   * A prompt to ask a question, never a conclusion about a person. Both
   * coverage figures ride along because an unmatched Jira assignee and a
   * developer with nothing assigned are the same absence on screen and
   * opposite findings in fact (DASHBOARDS.md §4.4.2).
   */
  @Get('developer-activity/watchlist')
  async developerActivityWatchlist(
    @Query('window') window = 'week',
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const range = resolveActivityRange(window, from, to);
    const view = await this.devActivity.watchlist(
      range.from,
      range.to,
      range.windowDays,
    );
    return { window, ...view };
  }

  /**
   * Engineering Activity §PR Status — the review queue and how load is spread.
   *
   * Reports no cycle-time percentiles: those are Efficiency's, over a
   * merged-only denominator (DASHBOARDS.md §4.4.4).
   */
  @Get('developer-activity/pr-status')
  async developerActivityPrStatus(
    @Query('window') window = 'week',
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const range = resolveActivityRange(window, from, to);
    const view = await this.devActivity.prStatus(
      [],
      range.from,
      range.to,
      range.windowDays,
    );
    return { window, ...view };
  }

  /** GitHub-style per-developer activity (commit history, repos, LOC, projects). */
  @Get('developer-activity')
  async developerActivity(
    @Query('developer') developer?: string,
    @Query('window') window = 'month',
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const range = resolveActivityRange(window, from, to);
    const who = requireParam(developer, 'developer');
    // Engineering Activity profiles tracked developers only, once a list
    // exists (2026-10-27). The person's data stays in the database; the page
    // just doesn't show it.
    if (!(await this.devActivity.isDisplayable(who))) {
      throw new NotFoundException(
        `${who} is not on the Developers with No GH-Recorded Activity list. Add them there to see their activity.`,
      );
    }
    // Fetched alongside rather than folded into `developerActivity`: reviews
    // given and Jira bridge coverage are BC-5/BC-6 facts about the person, not
    // commit-history facts, and keeping them separate leaves the older read
    // model untouched for every other caller.
    const [view, context] = await Promise.all([
      // `range.to` was previously left to default to now. A range that ends in
      // the past has to pass it, or the profile answers for a wider range than
      // the one its own heading states.
      this.insights.developerActivity(who, range.from, range.to),
      this.devActivity.developerContext(who, range.from, range.to),
    ]);
    // Every other insight endpoint stamps this; this one didn't, which is why
    // the board had no way to show when its numbers were computed.
    // `windowDays`: see the daily endpoint — the range measured, not requested.
    return {
      windowDays: range.windowDays,
      ...view,
      ...context,
      computedAt: new Date().toISOString(),
    };
  }

  private async resolveRepos(
    tenantId: string,
    explicit: string[],
    projects: string[],
  ): Promise<string[]> {
    if (explicit.length > 0) {
      return explicit;
    }
    if (projects.length > 0) {
      return this.correlation.reposLinkedToProjects(tenantId, projects);
    }
    // Every repo, not the picker's first page — see CodeService.listAllRepos.
    return this.code.listAllRepos(tenantId);
  }
}

function requireParam(value: string | undefined, name: string): string {
  if (!value) {
    throw new BadRequestException(`Query param "${name}" is required.`);
  }
  return value;
}

function parseDate(value?: string): Date | undefined {
  if (!value) {
    return undefined;
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function defaultFrom(): Date {
  return new Date(Date.now() - 30 * 86_400_000);
}
