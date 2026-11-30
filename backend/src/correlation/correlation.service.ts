import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma, PullRequest } from '@prisma/client';
import { CodePullRequestPayload } from '../common/events/contracts';
import { CODE_PR_EVENT_TYPES } from '../common/events/event-types';
import { DomainEvent } from '../common/events/domain-event';
import { EventBus } from '../common/events/event-bus';
import { parsePrRef, prRef } from '../common/github-repo-ref';
import { newId } from '../common/id';
import { PrismaService } from '../database/prisma.service';
import { CodeService } from '../modules/code/code.service';
import { PlanningService } from '../modules/planning/planning.service';
import { extractJiraKeys } from './jira-key.util';

export interface OrphanReconcileResult {
  candidates: number;
  resolved: number;
  stillOrphaned: number;
}

/**
 * BC-5 Correlation & Delivery Graph — the moat. On each PR event it extracts
 * Jira keys (title/branch/commits), resolves the story, and writes a
 * confidence-scored `pr_implements_story` edge — or flags an orphan when no
 * key is present or the story is unknown. It never guesses silently.
 */
@Injectable()
export class CorrelationService implements OnModuleInit {
  private readonly logger = new Logger(CorrelationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventBus: EventBus,
    private readonly planning: PlanningService,
    private readonly code: CodeService,
  ) {}

  onModuleInit(): void {
    for (const type of CODE_PR_EVENT_TYPES) {
      this.eventBus.subscribe<CodePullRequestPayload>(type, (e) =>
        this.correlatePullRequest(e),
      );
    }
  }

  /**
   * Repos linked to the given projects via the delivery graph — the scope
   * system's cross-filter (DASHBOARDS.md §3.2). A repo qualifies when at least
   * one of its PRs has a `pr_implements_story` edge into a story of one of the
   * projects. Edge fromId is "<repoId>#<prNumber>" (ADR-0015, see
   * correlatePullRequest); the answer is in repo NAMES, from the code context —
   * every name each linked repo id has carried.
   */
  async reposLinkedToProjects(
    tenantId: string,
    projectKeys: string[],
  ): Promise<string[]> {
    const storyIds = await this.planning.listStoryIdsForProjects(
      tenantId,
      projectKeys,
    );
    if (storyIds.length === 0) {
      return [];
    }
    const links = await this.prisma.correlationLink.findMany({
      where: {
        tenantId,
        edgeType: 'pr_implements_story',
        toType: 'story',
        toId: { in: storyIds },
      },
      select: { fromId: true },
    });
    const repoIds = [
      ...new Set(
        links
          .map((link) => parsePrRef(link.fromId)?.repoId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const names = await this.code.repoNamesByIds(tenantId, repoIds);
    const repos = new Set<string>();
    for (const id of repoIds) {
      for (const name of names.get(id) ?? []) repos.add(name);
    }
    return [...repos].sort();
  }

  /**
   * PR refs grouped by project through `pr_implements_story` links. This is the
   * project rollup bridge for dashboard metrics without hard-coded mappings.
   */
  async pullRequestRefsByProject(
    tenantId: string,
    projectKeys: string[],
  ): Promise<Map<string, string[]>> {
    const stories = await this.planning.listStoryRefsForProjects(
      tenantId,
      projectKeys,
    );
    const storyProject = new Map(stories.map((s) => [s.id, s.projectKey]));
    if (storyProject.size === 0) {
      return new Map(projectKeys.map((key) => [key, []]));
    }
    const links = await this.prisma.correlationLink.findMany({
      where: {
        tenantId,
        edgeType: 'pr_implements_story',
        fromType: 'pull_request',
        toType: 'story',
        toId: { in: [...storyProject.keys()] },
      },
      select: { fromId: true, toId: true },
    });
    const byProject = new Map(projectKeys.map((key) => [key, [] as string[]]));
    for (const link of links) {
      const project = storyProject.get(link.toId);
      if (!project) {
        continue;
      }
      byProject.set(project, [...(byProject.get(project) ?? []), link.fromId]);
    }
    return byProject;
  }

  /** PR refs ("{repoId}#{n}") linked to each story — the Jira→GitHub direction. */
  async prRefsByStoryId(
    tenantId: string,
    storyIds: string[],
  ): Promise<Map<string, string[]>> {
    if (storyIds.length === 0) {
      return new Map();
    }
    const links = await this.prisma.correlationLink.findMany({
      where: {
        tenantId,
        edgeType: 'pr_implements_story',
        fromType: 'pull_request',
        toType: 'story',
        toId: { in: storyIds },
      },
      select: { fromId: true, toId: true },
    });
    const byStory = new Map<string, string[]>();
    for (const link of links) {
      byStory.set(link.toId, [...(byStory.get(link.toId) ?? []), link.fromId]);
    }
    return byStory;
  }

  /** Bug story ids linked to each repository through PR→story edges. */
  async bugStoryIdsByRepo(
    tenantId: string,
    repos: string[],
    from?: Date,
    to?: Date,
  ): Promise<Map<string, Set<string>>> {
    if (repos.length === 0) {
      return new Map();
    }
    const links = await this.prisma.correlationLink.findMany({
      where: {
        tenantId,
        edgeType: 'pr_implements_story',
        fromType: 'pull_request',
        toType: 'story',
      },
      select: { fromId: true, toId: true },
    });
    const candidateStoryIds = [...new Set(links.map((link) => link.toId))];
    if (candidateStoryIds.length === 0) {
      return new Map(repos.map((repo) => [repo, new Set<string>()]));
    }
    const bugIds = new Set(
      await this.planning.listBugStoryIds(
        tenantId,
        candidateStoryIds,
        from,
        to,
      ),
    );
    const byRepo = new Map(repos.map((repo) => [repo, new Set<string>()]));
    // A repo NAME covers every repo id it has labelled (ADR-0015): a deleted
    // repo and its same-name recreation both count toward the name.
    const idsByName = await this.code.repoIdsByName(tenantId, repos);
    const namesById = new Map<string, string[]>();
    for (const [name, ids] of idsByName) {
      for (const id of ids) {
        namesById.set(id, [...(namesById.get(id) ?? []), name]);
      }
    }
    for (const link of links) {
      if (!bugIds.has(link.toId)) {
        continue;
      }
      const repoId = parsePrRef(link.fromId)?.repoId;
      for (const name of (repoId && namesById.get(repoId)) || []) {
        byRepo.get(name)?.add(link.toId);
      }
    }
    return byRepo;
  }

  private async correlatePullRequest(
    event: DomainEvent<CodePullRequestPayload>,
  ): Promise<void> {
    const p = event.payload;
    // The PR's identity is its repo id, never its name (ADR-0015). Every PR
    // event carries one (the code context rejects events without it); an
    // id-less event is skipped rather than linked under a name ref.
    if (!p.repoId) {
      this.logger.warn(
        `[tenant ${event.tenantId}] PR ${p.repoFullName}#${p.externalNumber} has no repoId; not correlated`,
      );
      return;
    }
    const ref = prRef(p.repoId, p.externalNumber);

    const matches = extractJiraKeys({
      title: p.title,
      branch: p.branch,
      commit: (p.commitMessages ?? []).join('\n'),
    });

    if (matches.length === 0) {
      await this.upsertOrphan(event.tenantId, 'pull_request', ref, 'no_key');
      return;
    }

    for (const match of matches) {
      const story = await this.planning.findByKey(event.tenantId, match.key);
      if (!story) {
        await this.upsertOrphan(
          event.tenantId,
          'pull_request',
          ref,
          'unknown_project',
        );
        continue;
      }

      const confidence = this.scoreConfidence(match.foundIn, matches.length);
      await this.upsertLink(event.tenantId, {
        edgeType: 'pr_implements_story',
        fromType: 'pull_request',
        fromId: ref,
        toType: 'story',
        toId: story.id,
        confidence,
        method: 'regex',
        evidence: { key: match.key, foundIn: match.foundIn },
        sourceEventId: event.sourceEventIds?.[0],
      });
      this.logger.debug(
        `linked ${ref} → ${match.key} (confidence=${confidence})`,
      );
    }
  }

  /**
   * One-off maintenance: re-attempts correlation for PRs already flagged as
   * orphans. Correlation only ever runs once, at PR-ingestion time (see
   * `onModuleInit`) — a PR ingested before the Jira story it references
   * existed becomes a permanent orphan, since nothing re-triggers matching
   * once that story later arrives. This needs no external API calls (title/
   * branch/commit messages and story keys are already in our own DB), so
   * it's cheap and safe to re-run.
   */
  async reconcileOrphans(
    tenantId: string,
    limit = 500,
  ): Promise<OrphanReconcileResult> {
    const orphans = await this.prisma.orphan.findMany({
      where: { tenantId, nodeType: 'pull_request', resolvedAt: null },
      take: limit,
    });

    let resolved = 0;
    let stillOrphaned = 0;

    for (const orphan of orphans) {
      const ref = parsePrRef(orphan.nodeRef);
      if (!ref) {
        stillOrphaned++;
        continue;
      }
      // TRANSITIONAL (ADR-0015): stored orphan refs are re-keyed from
      // `{repoFullName}#{n}` to `{repoId}#{n}` by the A2 backfill. Until that
      // has run for a row, a repo id containing '/' is a legacy NAME ref
      // (a real repo id is numeric, and `legacy:{name}` ids are real PR keys),
      // so it is looked up by name. The same name can belong to a deleted and
      // a recreated repo, so two matches are ambiguous: surfaced, never guessed.
      const isNameRef =
        ref.repoId.includes('/') && !ref.repoId.startsWith('legacy:');
      let pr: PullRequest | null;
      if (isNameRef) {
        const found = await this.prisma.pullRequest.findMany({
          where: {
            tenantId,
            repoFullName: ref.repoId,
            externalNumber: ref.externalNumber,
          },
          take: 2,
        });
        if (found.length > 1) {
          this.logger.warn(
            `[tenant ${tenantId}] orphan ${orphan.nodeRef} is ambiguous: PR #${ref.externalNumber} exists under more than one repository id for ${ref.repoId}; left unresolved`,
          );
          if (orphan.reason !== 'ambiguous_repo') {
            await this.prisma.orphan.update({
              where: { id: orphan.id },
              data: { reason: 'ambiguous_repo' },
            });
          }
          stillOrphaned++;
          continue;
        }
        pr = found[0] ?? null;
      } else {
        pr = await this.prisma.pullRequest.findUnique({
          where: {
            tenantId_repoId_externalNumber: {
              tenantId,
              repoId: ref.repoId,
              externalNumber: ref.externalNumber,
            },
          },
        });
      }
      if (!pr) {
        stillOrphaned++;
        continue;
      }

      const matches = extractJiraKeys({
        title: pr.title,
        branch: pr.branch,
        commit: (pr.commitMessages ?? []).join('\n'),
      });

      let linkedAny = false;
      for (const match of matches) {
        const story = await this.planning.findByKey(tenantId, match.key);
        if (!story) {
          continue;
        }
        const confidence = this.scoreConfidence(match.foundIn, matches.length);
        await this.upsertLink(tenantId, {
          edgeType: 'pr_implements_story',
          fromType: 'pull_request',
          // The PR's own id ref, also for a legacy name-ref orphan (ADR-0015).
          fromId: prRef(pr.repoId, pr.externalNumber),
          toType: 'story',
          toId: story.id,
          confidence,
          method: 'regex',
          evidence: { key: match.key, foundIn: match.foundIn },
        });
        linkedAny = true;
      }

      if (linkedAny) {
        await this.prisma.orphan.update({
          where: { id: orphan.id },
          data: { resolvedAt: new Date() },
        });
        resolved++;
      } else {
        stillOrphaned++;
      }
    }

    this.logger.log(
      `Reconciled orphans: ${resolved} resolved, ${stillOrphaned} still orphaned, ${orphans.length} candidates`,
    );
    return { candidates: orphans.length, resolved, stillOrphaned };
  }

  /**
   * Confidence heuristic: a single key found in the title is strongest; presence
   * in multiple inputs raises it; multiple distinct keys on one PR lowers it
   * (ambiguous). Bounded to [0.5, 0.95].
   */
  private scoreConfidence(foundIn: string[], totalKeys: number): number {
    let score = 0.6;
    if (foundIn.includes('title')) score += 0.2;
    if (foundIn.length > 1) score += 0.15;
    if (totalKeys > 1) score -= 0.25;
    return Math.max(0.5, Math.min(0.95, Number(score.toFixed(2))));
  }

  private async upsertLink(
    tenantId: string,
    link: {
      edgeType: string;
      fromType: string;
      fromId: string;
      toType: string;
      toId: string;
      confidence: number;
      method: string;
      evidence: Prisma.InputJsonValue;
      sourceEventId?: string;
    },
  ): Promise<void> {
    const existing = await this.prisma.correlationLink.findFirst({
      where: {
        tenantId,
        edgeType: link.edgeType,
        fromId: link.fromId,
        toId: link.toId,
      },
      select: { id: true },
    });
    if (existing) {
      await this.prisma.correlationLink.update({
        where: { id: existing.id },
        data: { confidence: link.confidence, evidence: link.evidence },
      });
      return;
    }
    await this.prisma.correlationLink.create({
      data: { id: newId(), tenantId, ...link },
    });
  }

  private async upsertOrphan(
    tenantId: string,
    nodeType: string,
    nodeRef: string,
    reason: string,
  ): Promise<void> {
    const existing = await this.prisma.orphan.findFirst({
      where: { tenantId, nodeType, nodeRef, resolvedAt: null },
      select: { id: true },
    });
    if (existing) {
      return;
    }
    await this.prisma.orphan.create({
      data: { id: newId(), tenantId, nodeType, nodeRef, reason },
    });
    this.logger.debug(`orphan ${nodeRef} (${reason})`);
  }
}
