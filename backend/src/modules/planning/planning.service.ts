import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Release, Sprint, Story } from '@prisma/client';
import {
  PlanningSprintChangeRef,
  PlanningSprintRef,
  PlanningStoryPayload,
  PlanningTransitionRef,
  PlanningVersionPayload,
  PlanningWorklogsPayload,
} from '../../common/events/contracts';
import {
  PLANNING_STORY_EVENT_TYPES,
  PLANNING_VERSION_EVENT_TYPES,
  PLANNING_WORKLOG_EVENT_TYPES,
} from '../../common/events/event-types';
import { DomainEvent } from '../../common/events/domain-event';
import { EventBus } from '../../common/events/event-bus';
import { newId } from '../../common/id';
import { PrismaService } from '../../database/prisma.service';

/** Statuses treated as "done" for velocity/health math (tenant-tunable later). */
export const DONE_STATUSES = ['Done', 'Closed', 'Resolved'];

/**
 * Done as a Jira board's Done column counts it: the status CATEGORY, not the
 * status name. Workflows here put "READY FOR UAT" and "Story Closed" in the
 * done category, which `DONE_STATUSES` cannot know — on Sprint-26-11 that was
 * 61 of ACT's done items. Falls back to the names for a row collected before
 * the category was.
 */
export function isJiraDone(item: {
  status: string;
  statusCategory: string | null;
}): boolean {
  return item.statusCategory
    ? item.statusCategory === 'done'
    : DONE_STATUSES.includes(item.status);
}

/** Row cap for work-item TABLES. Aggregates must not use it — see `listWorkItems`. */
const WORK_ITEM_DISPLAY_LIMIT = 500;

/** Work-item detail filters — the detailing dimensions (DASHBOARDS.md). */
export interface WorkItemFilters {
  projects?: string[];
  types?: string[]; // story | bug | task | spike | subtask | epic
  sprintExternalId?: string;
  epicKey?: string;
  release?: string;
  assigneeLogin?: string;
  from?: Date;
  to?: Date;
}

/**
 * BC-3 Planning (Jira domain). Consumes planning.issue.* events and upserts the
 * full work-item detail (hierarchy, sprint, releases, assignee); exposes the
 * detailing reads every dashboard granularity is built on.
 */
@Injectable()
export class PlanningService implements OnModuleInit {
  private readonly logger = new Logger(PlanningService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventBus: EventBus,
  ) {}

  onModuleInit(): void {
    for (const type of PLANNING_STORY_EVENT_TYPES) {
      this.eventBus.subscribe<PlanningStoryPayload>(type, (e) =>
        this.handleStory(e),
      );
    }
    for (const type of PLANNING_VERSION_EVENT_TYPES) {
      this.eventBus.subscribe<PlanningVersionPayload>(type, (e) =>
        this.handleVersion(e),
      );
    }
    for (const type of PLANNING_WORKLOG_EVENT_TYPES) {
      this.eventBus.subscribe<PlanningWorklogsPayload>(type, (e) =>
        this.handleWorklogs(e),
      );
    }
  }

  /**
   * An issue's worklog set (ADR-0014). A snapshot, so it is reconciled rather
   * than appended: a complete set upserts every worklog present and deletes the
   * issue's rows that are absent (edited away or deleted in Jira), in one
   * transaction. An incomplete set only upserts — the absent rows may simply be
   * the ones the read failed to fetch, and deleting them would erase logged
   * time on a transient error.
   *
   * Only a complete set stamps `story.worklogsCollectedAt`, which is what the
   * Efforts page reads to say how many items have never been fully collected.
   */
  private async handleWorklogs(
    event: DomainEvent<PlanningWorklogsPayload>,
  ): Promise<void> {
    const p = event.payload;
    const tenantId = event.tenantId;
    const connectionId = event.connectionId ?? '';
    const rawEventId = event.sourceEventIds?.[0] ?? null;

    await this.prisma.$transaction(
      async (tx) => {
        for (const w of p.worklogs) {
          const startedAt = new Date(w.started);
          if (Number.isNaN(startedAt.getTime())) {
            continue;
          }
          const fields = {
            externalKey: p.externalKey,
            authorLogin: w.authorLogin ?? null,
            authorName: w.authorName ?? null,
            authorEmail: w.authorEmail ?? null,
            startedAt,
            timeSpentSeconds: w.timeSpentSeconds,
            sourceUpdatedAt: w.updated ? new Date(w.updated) : null,
            rawEventId,
          };
          await tx.jiraWorklog.upsert({
            where: {
              tenantId_connectionId_sourceWorklogId: {
                tenantId,
                connectionId,
                sourceWorklogId: w.id,
              },
            },
            create: {
              id: newId(),
              tenantId,
              connectionId,
              sourceWorklogId: w.id,
              ...fields,
            },
            update: fields,
          });
        }

        if (p.complete) {
          await tx.jiraWorklog.deleteMany({
            where: {
              tenantId,
              connectionId,
              externalKey: p.externalKey,
              sourceWorklogId: { notIn: p.worklogs.map((w) => w.id) },
            },
          });
          // updateMany, not update: a no-op rather than a throw if the story row
          // is somehow not there yet. The reconciler re-asks for such an item.
          await tx.story.updateMany({
            where: { tenantId, externalKey: p.externalKey },
            data: { worklogsCollectedAt: new Date() },
          });
        }
        // One upsert per worklog; a long-lived issue can carry hundreds, which
        // overruns Prisma's 5s interactive-transaction default.
      },
      { timeout: 30_000 },
    );

    this.logger.debug(
      `worklogs for ${p.externalKey}: ${p.worklogs.length} (${p.complete ? 'complete' : 'partial'})`,
    );
  }

  private async handleStory(
    event: DomainEvent<PlanningStoryPayload>,
  ): Promise<void> {
    const p = event.payload;
    const connectionId = event.connectionId ?? '';

    if (p.sprint) {
      await this.upsertSprint(
        event.tenantId,
        connectionId,
        p.projectKey,
        p.sprint,
      );
    }
    for (const release of p.releases ?? []) {
      await this.upsertRelease(
        event.tenantId,
        connectionId,
        p.projectKey,
        release,
      );
    }

    await this.recordTransitions(
      event.tenantId,
      connectionId,
      p.externalKey,
      p.transitions ?? [],
    );
    await this.recordSprintChanges(
      event.tenantId,
      connectionId,
      p.externalKey,
      p.sprintChanges ?? [],
    );

    const fields = {
      connectionId,
      projectKey: p.projectKey,
      type: p.type ?? 'story',
      status: p.status,
      statusCategory: p.statusCategory ?? null,
      storyPoints: p.storyPoints ?? null,
      title: p.title,
      epicKey: p.epicKey ?? null,
      parentKey: p.parentKey ?? null,
      sprintExternalId: p.sprint?.externalId ?? null,
      releases: p.releases ?? [],
      affectsReleases: p.affectsReleases ?? [],
      assigneeLogin: p.assigneeLogin ?? null,
      assigneeName: p.assigneeName ?? null,
      // Written unconditionally with the rest of the assignee, and deliberately
      // NOT preserved across an event that omits it the way `sourceCreatedAt`
      // below is. The two look similar and are not: a creation date belongs to
      // the ISSUE and never changes, so keeping a known one is strictly better.
      // This email belongs to whoever is assigned RIGHT NOW. Retaining it when
      // an event doesn't carry one would leave the previous assignee's address
      // attached after a reassignment — and the identity bridge would then
      // credit their work to the wrong person, the worst failure this feature
      // has. Losing an email to intermittent visibility only costs a fallback
      // to name matching; the reconciler restores it.
      assigneeEmail: p.assigneeEmail ?? null,
      priority: p.priority ?? null,
      resolvedAt: p.resolvedAt ? new Date(p.resolvedAt) : null,
    };

    // Jira's own creation timestamp — never defaulted to `new Date()` or to the
    // row's `createdAt`: a wrong date here silently becomes a wrong lead_time,
    // whereas null is excluded from the metric and disclosed. Applied to the
    // update only when the event actually carries one, so an event from a path
    // that doesn't collect it can never wipe a value already resolved.
    const sourceCreatedAt = p.sourceCreatedAt
      ? new Date(p.sourceCreatedAt)
      : undefined;
    // The creator belongs to the ISSUE and never changes, so — like the
    // creation date, and unlike the assignee — a known value is kept when an
    // event (e.g. a path that does not collect it) omits it.
    const creator =
      p.creatorLogin || p.creatorName
        ? {
            creatorLogin: p.creatorLogin ?? null,
            creatorName: p.creatorName ?? null,
          }
        : undefined;

    await this.prisma.story.upsert({
      where: {
        tenantId_externalKey: {
          tenantId: event.tenantId,
          externalKey: p.externalKey,
        },
      },
      create: {
        id: newId(),
        tenantId: event.tenantId,
        externalKey: p.externalKey,
        sourceCreatedAt: sourceCreatedAt ?? null,
        ...(creator ?? {}),
        ...fields,
      },
      update: {
        ...fields,
        ...(sourceCreatedAt ? { sourceCreatedAt } : {}),
        ...(creator ?? {}),
      },
    });

    this.logger.debug(`upserted ${fields.type} ${p.externalKey} (${p.status})`);
  }

  /**
   * A Jira version (fixVersion) with its dates. Writes only source-owned
   * columns: `plannedReleaseAt` and its provenance are user input and are not
   * in this object at all, so a poll can never overwrite them.
   */
  private async handleVersion(
    event: DomainEvent<PlanningVersionPayload>,
  ): Promise<void> {
    const p = event.payload;
    const fields = {
      connectionId: event.connectionId ?? '',
      externalId: p.externalId,
      startAt: p.startDate ? new Date(p.startDate) : null,
      releaseDate: p.releaseDate ? new Date(p.releaseDate) : null,
      released: p.released,
      archived: p.archived,
    };
    await this.prisma.release.upsert({
      where: {
        tenantId_projectKey_name: {
          tenantId: event.tenantId,
          projectKey: p.projectKey,
          name: p.name,
        },
      },
      create: {
        id: newId(),
        tenantId: event.tenantId,
        name: p.name,
        projectKey: p.projectKey,
        ...fields,
      },
      update: fields,
    });
  }

  /**
   * Appends the work item's status-transition timeline (`issue_status_history`).
   *
   * `createMany({ skipDuplicates })` on the (tenant, connection, changelogId)
   * unique key makes this safe to replay: a backfill re-walk, a poll that
   * re-includes the boundary issue, and a webhook for a transition already
   * polled all converge on one row instead of duplicating the timeline — which
   * would silently inflate every duration derived from it.
   */
  private async recordTransitions(
    tenantId: string,
    connectionId: string,
    externalKey: string,
    transitions: PlanningTransitionRef[],
  ): Promise<void> {
    if (transitions.length === 0) {
      return;
    }
    await this.prisma.issueStatusHistory.createMany({
      data: transitions.map((t) => ({
        id: newId(),
        tenantId,
        connectionId,
        externalKey,
        changelogId: t.changelogId,
        fromStatus: t.fromStatus ?? null,
        toStatus: t.toStatus,
        fromCategory: t.fromCategory ?? null,
        toCategory: t.toCategory ?? null,
        transitionedAt: new Date(t.at),
        authorLogin: t.authorLogin ?? null,
        authorName: t.authorName ?? null,
      })),
      skipDuplicates: true,
    });
  }

  /**
   * Appends the work item's sprint-membership timeline
   * (`sprint_scope_change`) — one row per sprint touched per changelog entry,
   * so a move (one entry: removed A, added B) lands as two rows sharing the
   * changelog id. Same replay contract as `recordTransitions`:
   * `createMany({ skipDuplicates })` on the
   * (tenant, connection, changelogId, sprintExternalId) unique key makes a
   * backfill re-walk, a boundary re-poll and a webhook converge on one row —
   * a duplicated `added` would double-count scope_creep.
   */
  private async recordSprintChanges(
    tenantId: string,
    connectionId: string,
    externalKey: string,
    changes: PlanningSprintChangeRef[],
  ): Promise<void> {
    const rows = changes.flatMap((c) =>
      [
        ...c.addedSprintIds.map((sprintExternalId) => ({
          sprintExternalId,
          action: 'added',
        })),
        ...c.removedSprintIds.map((sprintExternalId) => ({
          sprintExternalId,
          action: 'removed',
        })),
      ].map((row) => ({
        id: newId(),
        tenantId,
        connectionId,
        externalKey,
        changelogId: c.changelogId,
        changedAt: new Date(c.at),
        authorLogin: c.authorLogin ?? null,
        authorName: c.authorName ?? null,
        ...row,
      })),
    );
    if (rows.length === 0) {
      return;
    }
    await this.prisma.sprintScopeChange.createMany({
      data: rows,
      skipDuplicates: true,
    });
  }

  /**
   * Per-item flow timestamps derived from `issue_status_history`: when the item
   * FIRST entered work ("indeterminate") and when it FIRST reached a done
   * category, plus when it entered its current status.
   *
   * "First" rather than "last" is deliberate — real workflows bounce (this
   * site's items routinely go In QA -> Story has open defects -> In Development
   * and back). Cycle time measures from the start of work to the first time it
   * was called done; taking the last entry would silently shrink every item
   * that was ever reopened.
   */
  async flowTimestamps(
    tenantId: string,
    projectKeys?: string[],
  ): Promise<
    Map<
      string,
      {
        firstInProgressAt?: Date;
        firstDoneAt?: Date;
        currentStatusEnteredAt?: Date;
      }
    >
  > {
    const rows = await this.prisma.issueStatusHistory.findMany({
      where: {
        tenantId,
        ...(projectKeys?.length
          ? {
              externalKey: {
                in: await this.keysForProjects(tenantId, projectKeys),
              },
            }
          : {}),
      },
      orderBy: { transitionedAt: 'asc' },
      select: {
        externalKey: true,
        toCategory: true,
        transitionedAt: true,
      },
    });

    const out = new Map<
      string,
      {
        firstInProgressAt?: Date;
        firstDoneAt?: Date;
        currentStatusEnteredAt?: Date;
      }
    >();
    for (const r of rows) {
      const e = out.get(r.externalKey) ?? {};
      if (r.toCategory === 'indeterminate' && !e.firstInProgressAt) {
        e.firstInProgressAt = r.transitionedAt;
      }
      if (r.toCategory === 'done' && !e.firstDoneAt) {
        e.firstDoneAt = r.transitionedAt;
      }
      // rows are ascending, so the last one seen is the most recent
      e.currentStatusEnteredAt = r.transitionedAt;
      out.set(r.externalKey, e);
    }
    return out;
  }

  /**
   * Minimal work-item rows for flow aggregation — deliberately NOT
   * `listWorkItems`, which caps at 500 for table display. An aggregate computed
   * over an arbitrary 500-item slice but reported as the whole scope is exactly
   * the kind of number that reads as authoritative while being wrong, so this
   * selects only the columns flow needs and applies no limit.
   */
  async listFlowItems(
    tenantId: string,
    projectKeys?: string[],
  ): Promise<
    { externalKey: string; projectKey: string; status: string; type: string }[]
  > {
    return this.prisma.story.findMany({
      where: {
        tenantId,
        ...(projectKeys?.length ? { projectKey: { in: projectKeys } } : {}),
        type: { not: 'epic' },
      },
      select: {
        externalKey: true,
        projectKey: true,
        status: true,
        type: true,
      },
    });
  }

  private async keysForProjects(
    tenantId: string,
    projectKeys: string[],
  ): Promise<string[]> {
    const rows = await this.prisma.story.findMany({
      where: { tenantId, projectKey: { in: projectKeys } },
      select: { externalKey: true },
    });
    return rows.map((r) => r.externalKey);
  }

  private async upsertSprint(
    tenantId: string,
    connectionId: string,
    projectKey: string,
    sprint: PlanningSprintRef,
  ): Promise<void> {
    const fields = {
      connectionId,
      name: sprint.name,
      state: sprint.state ?? 'active',
      projectKey,
      startAt: sprint.startAt ? new Date(sprint.startAt) : null,
      endAt: sprint.endAt ? new Date(sprint.endAt) : null,
      goal: sprint.goal ?? null,
    };
    await this.prisma.sprint.upsert({
      where: {
        tenantId_externalId: { tenantId, externalId: sprint.externalId },
      },
      create: {
        id: newId(),
        tenantId,
        externalId: sprint.externalId,
        ...fields,
      },
      update: fields,
    });
  }

  private async upsertRelease(
    tenantId: string,
    connectionId: string,
    projectKey: string,
    name: string,
  ): Promise<void> {
    await this.prisma.release.upsert({
      where: { tenantId_projectKey_name: { tenantId, projectKey, name } },
      create: { id: newId(), tenantId, connectionId, name, projectKey },
      update: {},
    });
  }

  // ---- Detailing reads (catalog + work-item level) -------------------------

  /**
   * Sprints in scope for the given projects.
   *
   * A sprint belongs to every project that has work in it, not only the one
   * `Sprint.projectKey` happens to name. That column holds a single value
   * assigned by whichever project was observed first, and sprints here are
   * genuinely cross-project — 57 of 63 on the reference tenant span more than
   * one, and Sprint-25-12 spans 27. Filtering on it alone hid NHC's 346 items
   * in Sprint-26-8 and its 62 in the running Sprint-26-9, and cost ACT four of
   * its nine 2026 months to CMS, AADI2, NHIL and AS2.
   *
   * The owner is still honoured, so a sprint created for a project that has no
   * collected items yet does not vanish from its own picker.
   */
  async listSprints(
    tenantId: string,
    projectKeys?: string[],
    /** One state, or a set of them — the picker asks for several at once. */
    state?: string | string[],
  ): Promise<Sprint[]> {
    const states = typeof state === 'string' ? [state] : (state ?? []);
    const scoped = projectKeys && projectKeys.length > 0;
    // Only asked when a project scope exists — an unfiltered picker has no
    // reason to pay for it.
    const participating = scoped
      ? await this.sprintIdsWithItemsIn(tenantId, projectKeys)
      : [];

    return this.prisma.sprint.findMany({
      where: {
        tenantId,
        ...(scoped
          ? {
              OR: [
                { projectKey: { in: projectKeys } },
                { externalId: { in: participating } },
              ],
            }
          : {}),
        ...(states.length > 0 ? { state: { in: states } } : {}),
      },
      // `nulls: 'last'` is load-bearing, not tidiness. Postgres sorts NULLs
      // FIRST on a descending sort, so an unstarted sprint — which has no
      // dates at all — outranked every real one and arrived at the top of the
      // sprint picker, presented ahead of the sprint actually running.
      orderBy: [{ endAt: { sort: 'desc', nulls: 'last' } }, { name: 'desc' }],
      take: 100,
    });
  }

  listReleases(tenantId: string, projectKeys?: string[]): Promise<Release[]> {
    return this.prisma.release.findMany({
      where: {
        tenantId,
        ...(projectKeys && projectKeys.length > 0
          ? { projectKey: { in: projectKeys } }
          : {}),
      },
      orderBy: [{ releaseDate: 'desc' }, { name: 'asc' }],
      take: 100,
    });
  }

  listEpics(tenantId: string, projectKeys?: string[]): Promise<Story[]> {
    return this.prisma.story.findMany({
      where: {
        tenantId,
        type: 'epic',
        ...(projectKeys && projectKeys.length > 0
          ? { projectKey: { in: projectKeys } }
          : {}),
      },
      orderBy: { externalKey: 'asc' },
      take: 200,
    });
  }

  /** Work items at any granularity: story/bug/subtask/epic × sprint/release/epic/assignee. */
  /**
   * Work items for TABLE DISPLAY — capped at `WORK_ITEM_DISPLAY_LIMIT`.
   *
   * Never use this to compute an aggregate. The cap silently narrows the set a
   * number is derived from while the number still reads as covering the whole
   * scope: on a real tenant this reported 500 items where 12,675 existed, a 25x
   * under-count on every denominator. Use `listAllWorkItems` for anything
   * summed, averaged, or percentaged.
   */
  listWorkItems(tenantId: string, filters: WorkItemFilters): Promise<Story[]> {
    return this.prisma.story.findMany({
      where: this.workItemWhere(tenantId, filters),
      orderBy: { externalKey: 'asc' },
      take: WORK_ITEM_DISPLAY_LIMIT,
    });
  }

  /** Same filters as `listWorkItems`, uncapped — for aggregates. */
  listAllWorkItems(
    tenantId: string,
    filters: WorkItemFilters,
  ): Promise<Story[]> {
    return this.prisma.story.findMany({
      where: this.workItemWhere(tenantId, filters),
      orderBy: { externalKey: 'asc' },
    });
  }

  private workItemWhere(tenantId: string, filters: WorkItemFilters) {
    return {
      tenantId,
      ...(filters.projects && filters.projects.length > 0
        ? { projectKey: { in: filters.projects } }
        : {}),
      ...(filters.types && filters.types.length > 0
        ? { type: { in: filters.types } }
        : {}),
      ...(filters.sprintExternalId
        ? { sprintExternalId: filters.sprintExternalId }
        : {}),
      ...(filters.epicKey ? { epicKey: filters.epicKey } : {}),
      ...(filters.release ? { releases: { has: filters.release } } : {}),
      ...(filters.assigneeLogin
        ? { assigneeLogin: filters.assigneeLogin }
        : {}),
      ...(filters.from || filters.to
        ? {
            updatedAt: {
              ...(filters.from ? { gte: filters.from } : {}),
              ...(filters.to ? { lte: filters.to } : {}),
            },
          }
        : {}),
    };
  }

  /**
   * One sprint by its source id — a point read on the unique key.
   *
   * NOT `listSprints(...).find(...)`: that read is capped at 100 rows, so
   * scanning it silently reports "not found" for any sprint outside the most
   * recent hundred. This board is opened from links to closed sprints.
   */
  findSprintByExternalId(
    tenantId: string,
    externalId: string,
  ): Promise<Sprint | null> {
    return this.prisma.sprint.findUnique({
      where: { tenantId_externalId: { tenantId, externalId } },
    });
  }

  /** Items committed to a sprint (velocity / health / risk inputs). */
  /**
   * A sprint's work items, optionally narrowed to the projects in scope.
   *
   * The narrowing is what stops a panel reporting the whole organisation:
   * Sprint-26-8 holds 2,268 items across 25 projects, so a check-in grid built
   * from the unnarrowed sprint listed every developer in the company rather
   * than the ones working on the project the reader had selected.
   *
   * Unnarrowed remains correct when nothing is selected — the board's
   * unfiltered view genuinely is cross-project.
   */
  listItemsForSprint(
    tenantId: string,
    sprintExternalId: string,
    projectKeys?: string[],
  ): Promise<Story[]> {
    return this.prisma.story.findMany({
      where: {
        tenantId,
        sprintExternalId,
        ...(projectKeys && projectKeys.length > 0
          ? { projectKey: { in: projectKeys } }
          : {}),
      },
    });
  }

  /**
   * Bugs created in Jira between two instants, whatever sprint they are in —
   * most bugs are never given one.
   */
  listBugsCreatedBetween(
    tenantId: string,
    from: Date,
    to: Date,
    projectKeys: string[],
  ): Promise<Pick<Story, 'priority' | 'statusCategory'>[]> {
    return this.prisma.story.findMany({
      where: {
        tenantId,
        type: 'bug',
        sourceCreatedAt: { gte: from, lte: to },
        ...(projectKeys.length > 0 ? { projectKey: { in: projectKeys } } : {}),
      },
      select: { priority: true, statusCategory: true },
    });
  }

  /**
   * The sub-tasks of the given items, whatever sprint each is stored under.
   *
   * Jira moves a sub-task between sprints with its parent, without changing
   * its `updated`, so the poller can leave it on the previous sprint's id.
   * The parent link is the one to trust for sprint membership.
   */
  listSubtasksOf(
    tenantId: string,
    parentKeys: string[],
  ): Promise<
    Pick<
      Story,
      'externalKey' | 'type' | 'title' | 'assigneeLogin' | 'assigneeName'
    >[]
  > {
    if (parentKeys.length === 0) {
      return Promise.resolve([]);
    }
    return this.prisma.story.findMany({
      where: { tenantId, type: 'subtask', parentKey: { in: parentKeys } },
      select: {
        externalKey: true,
        type: true,
        title: true,
        assigneeLogin: true,
        assigneeName: true,
      },
    });
  }

  /**
   * Items that belong to a sprint but are stored under another sprint id (or
   * none): sub-tasks of the given sprint items, which Jira moves with their
   * parent without bumping `updated`, and issues whose last recorded sprint
   * change for this sprint is an `added`. Whole rows, so a caller can read
   * type, assignee and status. Items already stored under the sprint are left
   * out, and so are carried-over issues with no link to it at all — those
   * cannot be reconstructed from stored data.
   */
  async listCarriedOverInto(
    tenantId: string,
    sprintExternalId: string,
    parentKeys: string[],
  ): Promise<Story[]> {
    const [children, changes] = await Promise.all([
      parentKeys.length > 0
        ? this.prisma.story.findMany({
            where: { tenantId, type: 'subtask', parentKey: { in: parentKeys } },
          })
        : Promise.resolve([] as Story[]),
      this.prisma.sprintScopeChange.findMany({
        where: { tenantId, sprintExternalId },
        select: { externalKey: true, action: true, changedAt: true },
        orderBy: { changedAt: 'asc' },
      }),
    ]);
    const lastAction = new Map<string, string>();
    for (const change of changes) {
      lastAction.set(change.externalKey, change.action);
    }
    const added = [...lastAction]
      .filter(([, action]) => action === 'added')
      .map(([key]) => key);
    const scoped =
      added.length > 0
        ? await this.prisma.story.findMany({
            where: { tenantId, externalKey: { in: added } },
          })
        : [];
    const byKey = new Map<string, Story>();
    for (const item of [...children, ...scoped]) {
      if (item.sprintExternalId !== sprintExternalId) {
        byKey.set(item.externalKey, item);
      }
    }
    return [...byKey.values()];
  }

  /**
   * Sprint ids holding at least one item from the given projects.
   *
   * Reads `Story.projectKey` rather than parsing the issue key: it is the
   * column the collector writes, and on the reference tenant it agrees with
   * the key prefix on all 18,112 rows that carry a sprint.
   */
  private async sprintIdsWithItemsIn(
    tenantId: string,
    projectKeys: string[],
  ): Promise<string[]> {
    const rows = await this.prisma.story.findMany({
      where: {
        tenantId,
        projectKey: { in: projectKeys },
        sprintExternalId: { not: null },
      },
      select: { sprintExternalId: true },
      distinct: ['sprintExternalId'],
    });
    return rows
      .map((r) => r.sprintExternalId)
      .filter((id): id is string => Boolean(id));
  }

  /** Open (not-done) non-epic backlog for forecasting. */
  listOpenBacklog(tenantId: string, projectKeys: string[]): Promise<Story[]> {
    return this.prisma.story.findMany({
      where: {
        tenantId,
        ...(projectKeys.length > 0 ? { projectKey: { in: projectKeys } } : {}),
        type: { notIn: ['epic'] },
        status: { notIn: DONE_STATUSES },
      },
    });
  }

  /** Resolve a story by its Jira key within a tenant (correlation target). */
  findByKey(tenantId: string, externalKey: string): Promise<Story | null> {
    return this.prisma.story.findUnique({
      where: { tenantId_externalKey: { tenantId, externalKey } },
    });
  }

  /** Stories by key, tenant-scoped — keys that match nothing are simply absent. */
  findByKeys(
    tenantId: string,
    externalKeys: string[],
  ): Promise<
    Pick<
      Story,
      | 'externalKey'
      | 'projectKey'
      | 'type'
      | 'status'
      | 'title'
      | 'sprintExternalId'
    >[]
  > {
    if (externalKeys.length === 0) {
      return Promise.resolve([]);
    }
    return this.prisma.story.findMany({
      where: { tenantId, externalKey: { in: externalKeys } },
      select: {
        externalKey: true,
        projectKey: true,
        type: true,
        status: true,
        title: true,
        sprintExternalId: true,
      },
    });
  }

  /** Distinct project keys known to this tenant (catalog for pickers/portfolio). */
  async listProjectKeys(tenantId: string, search?: string): Promise<string[]> {
    const rows = await this.prisma.story.findMany({
      where: {
        tenantId,
        ...(search ? { projectKey: { contains: search.toUpperCase() } } : {}),
      },
      distinct: ['projectKey'],
      select: { projectKey: true },
      orderBy: { projectKey: 'asc' },
      take: 100,
    });
    return rows.map((r) => r.projectKey);
  }

  /** Story ids for a set of projects (input to graph cross-filtering). */
  async listStoryIdsForProjects(
    tenantId: string,
    projectKeys: string[],
  ): Promise<string[]> {
    if (projectKeys.length === 0) {
      return [];
    }
    const rows = await this.prisma.story.findMany({
      where: { tenantId, projectKey: { in: projectKeys } },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /** Story ids with project keys for graph rollups. */
  async listStoryRefsForProjects(
    tenantId: string,
    projectKeys: string[],
  ): Promise<Array<{ id: string; projectKey: string }>> {
    if (projectKeys.length === 0) {
      return [];
    }
    return this.prisma.story.findMany({
      where: { tenantId, projectKey: { in: projectKeys } },
      select: { id: true, projectKey: true },
    });
  }

  async listBugStoryIds(
    tenantId: string,
    storyIds: string[],
    from?: Date,
    to?: Date,
  ): Promise<string[]> {
    if (storyIds.length === 0) {
      return [];
    }
    const rows = await this.prisma.story.findMany({
      where: {
        tenantId,
        id: { in: storyIds },
        type: 'bug',
        updatedAt: {
          ...(from ? { gte: from } : {}),
          ...(to ? { lte: to } : {}),
        },
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /** Bug story ids grouped by project for dashboard defect context. */
  async listBugStoryIdsByProject(
    tenantId: string,
    projectKeys: string[],
    from?: Date,
    to?: Date,
  ): Promise<Map<string, string[]>> {
    if (projectKeys.length === 0) {
      return new Map();
    }
    const rows = await this.prisma.story.findMany({
      where: {
        tenantId,
        projectKey: { in: projectKeys },
        type: 'bug',
        updatedAt: {
          ...(from ? { gte: from } : {}),
          ...(to ? { lte: to } : {}),
        },
      },
      select: { id: true, projectKey: true },
    });
    const byProject = new Map<string, string[]>();
    for (const row of rows) {
      byProject.set(row.projectKey, [
        ...(byProject.get(row.projectKey) ?? []),
        row.id,
      ]);
    }
    return byProject;
  }

  /** Bug work items grouped by update date for dashboard day trends. */
  async listBugCountsByDay(
    tenantId: string,
    projectKeys: string[],
    from?: Date,
    to?: Date,
  ): Promise<Map<string, number>> {
    const rows = await this.prisma.story.findMany({
      where: {
        tenantId,
        ...(projectKeys.length > 0 ? { projectKey: { in: projectKeys } } : {}),
        type: 'bug',
        updatedAt: {
          ...(from ? { gte: from } : {}),
          ...(to ? { lte: to } : {}),
        },
      },
      select: { updatedAt: true },
    });
    const byDay = new Map<string, number>();
    for (const row of rows) {
      const day = row.updatedAt.toISOString().slice(0, 10);
      byDay.set(day, (byDay.get(day) ?? 0) + 1);
    }
    return byDay;
  }
}
