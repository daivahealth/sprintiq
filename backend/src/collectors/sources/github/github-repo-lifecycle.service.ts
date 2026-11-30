import {
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type { Connection } from '@prisma/client';
import { AUDIT_SINK, AuditSink } from '../../../common/audit/audit-sink';
import { DomainEvent } from '../../../common/events/domain-event';
import { EventBus } from '../../../common/events/event-bus';
import { EventTypes } from '../../../common/events/event-types';
import { newId } from '../../../common/id';
import { SecretsService } from '../../../common/secrets/secrets.service';
import { PrismaService } from '../../../database/prisma.service';
import { ConnectionsService } from '../../../modules/connections/connections.service';
import { CanonicalEnvelope } from '../../ingestion/canonical-envelope';
import { IngestionService } from '../../ingestion/ingestion.service';
import { GithubAuditLogClient } from './github-audit-log.client';
import { loadGithubOrgs } from './github-orgs';
import {
  MissingRepoVerdict,
  RepoLifecycleAction,
  RepoLifecycleRecord,
  classifyMissingRepo,
} from './repo-lifecycle';

/** Re-read this much before the newest stored entry: the log is eventually consistent. */
const OVERLAP_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
/** A first read takes everything the log still holds; lifecycle entries are few. */
const MAX_PAGES = 20;

export interface LifecycleSyncResult {
  status: 'complete' | 'skipped' | 'failed';
  reason?: string;
  fetched: number;
  ingested: number;
}

/** The `code.repo.lifecycle` payload: a lifecycle record with ISO dates. */
export interface RepoLifecyclePayload extends Omit<
  RepoLifecycleRecord,
  'occurredAt'
> {
  occurredAt: string;
}

const repoOf = (c: Connection): string =>
  (c.config as { repoFullName?: string } | null)?.repoFullName ?? c.name;

const orgOf = (repoFullName: string): string => repoFullName.split('/')[0];

/**
 * GitHub repository lifecycle (ADR-0016), inside the Collector context.
 *
 *  - `syncOrg` reads an organisation's audit log for `repo.create`, `destroy`,
 *    `rename`, `transfer`, `archived` and `unarchived`, and ingests each entry
 *    through the single pipeline (`github:audit:{documentId}`, the same key
 *    family as audit `git.push` events — document ids are unique across
 *    actions).
 *  - The `code.repo.lifecycle` projector stores each entry, with its raw event
 *    as lineage, and brings back a deleted connection when its name is
 *    created again.
 *  - `resolveMissing` explains a 404 on a connection's repository: a confirmed
 *    deletion retires the connection (status `deleted`, which no longer
 *    blocks the digest), a rename or transfer moves it, and anything else is
 *    left to the existing failure handling, which still blocks the digest.
 *
 * Every decision is audit-logged. Uses the organisation's audit-log token
 * (`auditLogTokenRef`); an organisation without one has no lifecycle data,
 * and its 404s keep today's behaviour.
 */
@Injectable()
export class GithubRepoLifecycleService implements OnModuleInit {
  private readonly logger = new Logger(GithubRepoLifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventBus: EventBus,
    private readonly ingestion: IngestionService,
    private readonly connections: ConnectionsService,
    private readonly secrets: SecretsService,
    private readonly auditLog: GithubAuditLogClient,
    @Optional() @Inject(AUDIT_SINK) private readonly audit?: AuditSink,
  ) {}

  onModuleInit(): void {
    this.eventBus.subscribe<RepoLifecyclePayload>(
      EventTypes.CODE_REPO_LIFECYCLE,
      (e) => this.project(e),
    );
  }

  /** Reads and ingests one organisation's new lifecycle entries. */
  async syncOrg(
    tenantId: string,
    organization: string,
  ): Promise<LifecycleSyncResult> {
    const org = (await loadGithubOrgs(this.prisma, { tenantId })).find(
      (o) => o.organization.toLowerCase() === organization.toLowerCase(),
    );
    const ref = org?.secretRefs.auditLogTokenRef;
    if (!org || !ref) {
      return {
        status: 'skipped',
        reason: `no audit-log token configured for ${organization}`,
        fetched: 0,
        ingested: 0,
      };
    }
    const token = await this.secrets.resolve(tenantId, ref);
    if (!token) {
      return {
        status: 'skipped',
        reason: `no value stored for audit-log token ref "${ref}"`,
        fetched: 0,
        ingested: 0,
      };
    }
    const newest = await this.prisma.githubRepoLifecycleEvent.findFirst({
      where: { tenantId, organization: org.organization },
      orderBy: { occurredAt: 'desc' },
      select: { occurredAt: true },
    });
    const since = newest
      ? new Date(newest.occurredAt.getTime() - OVERLAP_MS)
      : null;
    const result = await this.auditLog.listRepoLifecycle(
      org.organization,
      token,
      since,
      PAGE_SIZE,
      MAX_PAGES,
    );
    if (result.status !== 'complete') {
      this.logger.warn(
        `[tenant ${tenantId}] [org ${org.organization}] repo lifecycle read ${result.status}: ${result.message}`,
      );
      return {
        status: 'failed',
        reason: result.message,
        fetched: 0,
        ingested: 0,
      };
    }
    let ingested = 0;
    const now = new Date();
    for (const e of result.events) {
      const out = await this.ingestion.ingest(
        tenantId,
        lifecycleEnvelope(org.configId, e, now),
      );
      if (out.status === 'accepted') ingested++;
    }
    return { status: 'complete', fetched: result.events.length, ingested };
  }

  /**
   * Projects one lifecycle entry: stored once per audit document, and a
   * recreation of a deleted connection's name reactivates it.
   */
  private async project(
    event: DomainEvent<RepoLifecyclePayload>,
  ): Promise<void> {
    const p = event.payload;
    await this.prisma.githubRepoLifecycleEvent.createMany({
      data: [
        {
          id: newId(),
          tenantId: event.tenantId,
          organization: p.organization,
          documentId: p.documentId,
          action: p.action,
          repoId: p.repoId,
          repoFullName: p.repoFullName,
          previousFullName: p.previousFullName,
          actor: p.actor,
          occurredAt: new Date(p.occurredAt),
          rawEventId: event.sourceEventIds?.[0] ?? null,
        },
      ],
      skipDuplicates: true,
    });
    if (p.action !== 'repo.create') return;
    for (const c of await this.connections.findDeletedGithubByRepoName(
      event.tenantId,
      p.repoFullName,
    )) {
      // Only a creation after the recorded deletion brings it back.
      if (c.deletedAt && new Date(p.occurredAt) <= c.deletedAt) continue;
      await this.reactivate(c, {
        source: 'audit_log',
        repoId: p.repoId,
        auditDocumentId: p.documentId,
        createdAt: p.occurredAt,
      });
    }
  }

  /**
   * Brings back a connection retired as deleted, because its name exists on
   * GitHub again (a recreation, or a restore). The next poll sees GitHub's id
   * and, if it is a new repository, restarts the walk (ADR-0015). Audited.
   */
  async reactivate(
    connection: Connection,
    cause: {
      source: 'audit_log' | 'org_sync';
      repoId: string | null;
      auditDocumentId?: string;
      createdAt?: string;
    },
  ): Promise<void> {
    await this.connections.reactivateDeletedRepo(connection.id);
    this.logger.log(
      `[tenant ${connection.tenantId}] ${repoOf(connection)}: exists again as repository ${cause.repoId ?? '(unknown id)'} (${cause.source}); connection reactivated`,
    );
    await this.audit?.record({
      tenantId: connection.tenantId,
      actorType: 'system',
      action: 'collectors.github_repo.reactivated',
      targetType: 'connection',
      targetId: connection.id,
      metadata: {
        repoFullName: repoOf(connection),
        previousRepoId: connection.repoId,
        repoId: cause.repoId,
        source: cause.source,
        ...(cause.auditDocumentId
          ? { auditDocumentId: cause.auditDocumentId }
          : {}),
        ...(cause.createdAt ? { createdAt: cause.createdAt } : {}),
        deletedAt: connection.deletedAt?.toISOString() ?? null,
      },
    });
  }

  /**
   * Explains a 404 on `connection`'s repository and acts on it. Reads the
   * stored lifecycle; when that explains nothing, reads the organisation's
   * audit log once more (a deletion minutes old may not have been synced yet)
   * and decides again. Returns the verdict; `unexplained` changes nothing.
   */
  async resolveMissing(
    connection: Connection,
    repoFullName: string = repoOf(connection),
  ): Promise<MissingRepoVerdict> {
    const tenantId = connection.tenantId;
    let verdict = classifyMissingRepo(
      { repoId: connection.repoId ?? null, repoFullName },
      await this.loadEvents(tenantId, connection.repoId ?? null, repoFullName),
    );
    if (verdict.kind === 'unexplained') {
      const refreshed = await this.syncOrg(tenantId, orgOf(repoFullName));
      if (refreshed.status === 'complete' && refreshed.ingested > 0) {
        verdict = classifyMissingRepo(
          { repoId: connection.repoId ?? null, repoFullName },
          await this.loadEvents(
            tenantId,
            connection.repoId ?? null,
            repoFullName,
          ),
        );
      }
    }

    if (verdict.kind === 'deleted') {
      const e = verdict.event;
      const gapSeconds = connection.lastSyncAt
        ? Math.max(
            0,
            Math.round(
              (e.occurredAt.getTime() - connection.lastSyncAt.getTime()) / 1000,
            ),
          )
        : null;
      await this.connections.markRepoDeleted(connection.id, {
        deletedAt: e.occurredAt,
        deletedBy: e.actor,
        auditDocumentId: e.documentId,
      });
      this.logger.warn(
        `[tenant ${tenantId}] ${repoFullName}: repository ${e.repoId ?? ''} destroyed on GitHub at ${e.occurredAt.toISOString()}; connection retired (status deleted)`,
      );
      await this.audit?.record({
        tenantId,
        actorType: 'system',
        action: 'collectors.github_repo.deleted',
        targetType: 'connection',
        targetId: connection.id,
        metadata: {
          repoFullName,
          repoId: e.repoId,
          deletedAt: e.occurredAt.toISOString(),
          deletedBy: e.actor,
          auditDocumentId: e.documentId,
          lastSyncAt: connection.lastSyncAt?.toISOString() ?? null,
          // The window between the last successful sync and the deletion:
          // anything pushed in it was never collected.
          syncGapSeconds: gapSeconds,
        },
      });
    } else if (verdict.kind === 'moved') {
      await this.moveConnection(connection, repoFullName, verdict.newFullName, {
        repoId: verdict.event.repoId,
        reason: verdict.event.action,
        auditDocumentId: verdict.event.documentId,
      });
    } else {
      this.logger.warn(
        `[tenant ${tenantId}] ${repoFullName}: not found on GitHub, unexplained (${verdict.reason}); left failing`,
      );
    }
    return verdict;
  }

  /**
   * Points a connection at its repository's new name (a rename or transfer),
   * or — when another connection already holds that name — retires this one
   * as status `moved`, so one repository is collected once. A holder that is
   * not active is brought back, since it is now the repository's only
   * connection. Audited (`collectors.github_repo.moved`).
   *
   * `reason` is the lifecycle action that proved the move, or `alias` when
   * daily reconciliation found two connections on one repository id.
   */
  async moveConnection(
    connection: Connection,
    from: string,
    to: string,
    cause: { repoId: string | null; reason: string; auditDocumentId?: string },
  ): Promise<'renamed' | 'retired'> {
    const tenantId = connection.tenantId;
    const holder = await this.connections.findByTenantSourceAndName(
      tenantId,
      'github',
      to,
    );
    const retire = Boolean(holder && holder.id !== connection.id);
    if (retire) {
      await this.connections.setStatus(connection.id, 'moved');
      await this.connections.setSyncHealth(connection.id, null);
      if (holder!.status === 'deleted') {
        await this.connections.reactivateDeletedRepo(holder!.id);
      } else if (holder!.status !== 'active') {
        await this.connections.setStatus(holder!.id, 'active');
      }
    } else {
      await this.connections.renameRepo(connection.id, to);
    }
    this.logger.log(
      `[tenant ${tenantId}] ${from}: ${cause.reason} to ${to}; ${retire ? `connection retired (${to} is collected by ${holder!.id})` : 'connection moved'}`,
    );
    await this.audit?.record({
      tenantId,
      actorType: 'system',
      action: 'collectors.github_repo.moved',
      targetType: 'connection',
      targetId: connection.id,
      metadata: {
        from,
        to,
        repoId: cause.repoId,
        reason: cause.reason,
        ...(cause.auditDocumentId
          ? { auditDocumentId: cause.auditDocumentId }
          : {}),
        retired: retire,
        ...(retire
          ? {
              collectedBy: holder!.id,
              holderReactivated: holder!.status !== 'active',
            }
          : {}),
      },
    });
    return retire ? 'retired' : 'renamed';
  }

  private async loadEvents(
    tenantId: string,
    repoId: string | null,
    repoFullName: string,
  ): Promise<RepoLifecycleRecord[]> {
    const rows = await this.prisma.githubRepoLifecycleEvent.findMany({
      where: {
        tenantId,
        OR: [
          ...(repoId ? [{ repoId }] : []),
          { repoFullName: { equals: repoFullName, mode: 'insensitive' } },
          { previousFullName: { equals: repoFullName, mode: 'insensitive' } },
        ],
      },
    });
    return rows.map((r) => ({
      documentId: r.documentId,
      organization: r.organization,
      action: r.action as RepoLifecycleAction,
      repoId: r.repoId,
      repoFullName: r.repoFullName,
      previousFullName: r.previousFullName,
      actor: r.actor,
      occurredAt: r.occurredAt,
    }));
  }
}

/** One lifecycle entry as a canonical envelope (org-level: `connectionId` is the org's config row). */
export function lifecycleEnvelope(
  connectionId: string,
  e: RepoLifecycleRecord,
  now: Date,
): CanonicalEnvelope {
  const data: RepoLifecyclePayload = {
    ...e,
    occurredAt: e.occurredAt.toISOString(),
  };
  return {
    schemaVersion: '1.0',
    eventId: newId(),
    idempotencyKey: `github:audit:${e.documentId}`,
    sourceSystem: 'github',
    connectionId,
    collectionMode: 'poll',
    eventType: EventTypes.CODE_REPO_LIFECYCLE,
    occurredAt: e.occurredAt.toISOString(),
    collectedAt: now.toISOString(),
    externalRefs: {
      repo: e.repoFullName,
      ...(e.repoId ? { repo_id: e.repoId } : {}),
      org: e.organization,
      auditDocumentId: e.documentId,
    },
    actor: { sourceLogin: e.actor ?? undefined },
    data: data as unknown as Record<string, unknown>,
  };
}
