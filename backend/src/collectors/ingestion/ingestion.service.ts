import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { EventBus } from '../../common/events/event-bus';
import { DomainEvent } from '../../common/events/domain-event';
import { newId } from '../../common/id';
import { CanonicalEnvelope } from './canonical-envelope';

export interface IngestResult {
  status: 'accepted' | 'duplicate';
  eventId: string;
}

export interface StuckRecoveryResult {
  /** Published again, and processed this time. */
  replayed: number;
  /** Not replayed: a newer event for the same entity was processed since. */
  superseded: number;
  /** Replayed, but a handler failed again — still `received`. */
  stillFailing: number;
  /** An event type with no recovery rule — left as it is. */
  unknownType: number;
}

/**
 * How long a `received` event may stay unprocessed before it counts as stuck.
 * Ingestion publishes within milliseconds of storing; a few minutes' grace
 * keeps an event still in flight in another pass from being published twice.
 */
const STUCK_AFTER_MS = 5 * 60_000;

/** Stuck events examined per recovery run, oldest first. */
const RECOVERY_BATCH = 500;

/**
 * How long a stuck event whose replay failed waits before the next attempt.
 * One its handler rejects outright (a legacy event without a repo id,
 * ADR-0015) would otherwise be retried — and logged as an error — every tick.
 * While an event is `received`, `processedAt` records the last attempt.
 */
const RETRY_FAILED_AFTER_MS = 6 * 3_600_000;

/**
 * Which stored event a stuck one competes with, by event type. A stateful
 * entity's stuck event is replayed only when nothing newer for the SAME
 * entity was processed since — replaying an older story would roll the row
 * back, and a stale complete worklog set would delete hours logged since.
 * Immutable facts (a commit, a branch sighting, an audit push) have no newer
 * state, so they are always safe to replay.
 */
type RecoveryRule =
  | { kind: 'immutable' }
  | { kind: 'entity'; family: string[]; paths: string[][] };

const PR_EVENTS = [
  'code.pull_request.opened',
  'code.pull_request.updated',
  'code.pull_request.merged',
  'code.pull_request.closed',
];

const RECOVERY_RULES: Record<string, RecoveryRule> = {
  'planning.issue.created': {
    kind: 'entity',
    family: ['planning.issue.created', 'planning.issue.updated'],
    paths: [['data', 'externalKey']],
  },
  'planning.issue.updated': {
    kind: 'entity',
    family: ['planning.issue.created', 'planning.issue.updated'],
    paths: [['data', 'externalKey']],
  },
  // Effort logging (ADR-0014): one issue's worklog set, a snapshot of its own.
  'planning.issue.worklogs': {
    kind: 'entity',
    family: ['planning.issue.worklogs'],
    paths: [['data', 'externalKey']],
  },
  'planning.version.upserted': {
    kind: 'entity',
    family: ['planning.version.upserted'],
    paths: [['data', 'externalId']],
  },
  'code.commit.pushed': { kind: 'immutable' },
  'code.commit.branch_observed': { kind: 'immutable' },
  'code.push.observed': { kind: 'immutable' },
  ...Object.fromEntries(
    PR_EVENTS.map((type) => [
      type,
      {
        kind: 'entity',
        family: PR_EVENTS,
        paths: [
          ['data', 'repoId'],
          ['data', 'externalNumber'],
        ],
      } satisfies RecoveryRule,
    ]),
  ),
  // One audit document each, projected idempotently per document — a later
  // entry for the same repo does not replace an earlier one, so a stuck entry
  // is never "superseded".
  'code.repo.lifecycle': { kind: 'immutable' },
};

const RECOVERABLE_TYPES = Object.keys(RECOVERY_RULES);

/**
 * The single internal ingestion pipeline (BC-1). Every collected event — from a
 * webhook receiver or a poller — flows through here:
 *
 *   idempotency check → durable raw-event store → normalize → publish domain event
 *
 * Effectively-once persistence is guaranteed by the unique (tenant, idempotency)
 * key; normalization/correlation happen downstream off the event bus.
 *
 * At-least-once processing (api/README.md §12 #76): a raw event is marked
 * `normalized` only when every handler of its domain event succeeded. One
 * left `received` — the process died between storing and publishing, or a
 * handler threw — is processed when the source delivers it again, and
 * otherwise by `recoverStuck`. Before this, such an event was "a duplicate"
 * forever and its data never reached the tables.
 */
@Injectable()
export class IngestionService {
  private readonly logger = new Logger(IngestionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventBus: EventBus,
  ) {}

  async ingest(
    tenantId: string,
    collected: CanonicalEnvelope,
  ): Promise<IngestResult> {
    // PostgreSQL JSON rejects U+0000, and source text (an issue summary, a
    // worklog comment, a commit message) can carry it. Stored as-is it would
    // throw on every attempt — and since the cursor now waits for ingestion,
    // stall the connection for good.
    const envelope = stripNul(collected);

    // 1. Idempotency — webhook + poll converge to one persisted record.
    const existing = await this.prisma.rawEvent.findUnique({
      where: {
        tenantId_idempotencyKey: {
          tenantId,
          idempotencyKey: envelope.idempotencyKey,
        },
      },
      select: {
        id: true,
        processingStatus: true,
        createdAt: true,
        processedAt: true,
      },
    });
    if (existing) {
      // Stored but never processed — and past both the in-flight grace window
      // and the backoff after a failed attempt.
      if (
        existing.processingStatus === 'received' &&
        Date.now() - existing.createdAt.getTime() > STUCK_AFTER_MS &&
        (!existing.processedAt ||
          Date.now() - existing.processedAt.getTime() > RETRY_FAILED_AFTER_MS)
      ) {
        // The row never reached the tables, so its stored envelope has no
        // standing; the one just collected is the source's current state (a
        // PR key is not a content hash, so it can carry newer data). Store it
        // first, so the raw store holds exactly what is projected.
        await this.prisma.rawEvent.update({
          where: { id: existing.id },
          data: {
            envelope: envelope as unknown as object,
            occurredAt: new Date(envelope.occurredAt),
            collectedAt: new Date(envelope.collectedAt),
          },
        });
        await this.publishAndMark(tenantId, existing.id, envelope);
        return { status: 'accepted', eventId: existing.id };
      }
      return { status: 'duplicate', eventId: existing.id };
    }

    // 2. Durable raw capture (ack happens after this — replay source of truth).
    const raw = await this.prisma.rawEvent.create({
      data: {
        id: newId(),
        tenantId,
        connectionId: envelope.connectionId,
        sourceSystem: envelope.sourceSystem,
        collectionMode: envelope.collectionMode,
        eventType: envelope.eventType,
        idempotencyKey: envelope.idempotencyKey,
        occurredAt: new Date(envelope.occurredAt),
        collectedAt: new Date(envelope.collectedAt),
        envelope: envelope as unknown as object,
        processingStatus: 'received',
      },
    });

    // 3–4. Normalize → domain event → downstream consumers.
    await this.publishAndMark(tenantId, raw.id, envelope);
    return { status: 'accepted', eventId: raw.id };
  }

  /**
   * Re-publishes a stored raw event — the replay source of truth — with a
   * payload patch (ADR-0015 repair: inject the repo id that raw events stored
   * before the repo-id change lack). Writes no raw row and never edits the
   * stored envelope; lineage points at the original raw event. Tenant-scoped:
   * a raw event of another tenant is "not found".
   */
  async replay(
    tenantId: string,
    rawEventId: string,
    payloadPatch: Record<string, unknown>,
  ): Promise<void> {
    const raw = await this.prisma.rawEvent.findFirst({
      where: { id: rawEventId, tenantId },
    });
    if (!raw) {
      throw new Error(
        `raw event ${rawEventId} not found for tenant ${tenantId}`,
      );
    }
    const envelope = raw.envelope as unknown as CanonicalEnvelope;
    await this.eventBus.publish({
      type: envelope.eventType,
      tenantId,
      connectionId: raw.connectionId,
      sourceEventIds: [raw.id],
      occurredAt: raw.occurredAt,
      payload: { ...(envelope.data ?? {}), ...payloadPatch },
    });
  }

  /**
   * Processes this tenant's events stuck at `received` past the grace window,
   * oldest first — those no source will deliver again (api/README.md §12
   * #76). Each is replayed from its stored envelope when that is safe
   * (`RECOVERY_RULES`): always for an immutable fact; for a stateful entity
   * only when no newer event for the same entity was processed since —
   * otherwise it is marked `superseded`, since the newer state is already in
   * the tables. Types with no rule are left as they are and counted.
   */
  async recoverStuck(tenantId: string): Promise<StuckRecoveryResult> {
    const result: StuckRecoveryResult = {
      replayed: 0,
      superseded: 0,
      stillFailing: 0,
      unknownType: 0,
    };
    const stuck = await this.prisma.rawEvent.findMany({
      where: {
        tenantId,
        processingStatus: 'received',
        createdAt: { lt: new Date(Date.now() - STUCK_AFTER_MS) },
        // A type with no rule is never processed here, so it must never take
        // a batch slot: oldest-first, it would pin the batch for good.
        eventType: { in: RECOVERABLE_TYPES },
        OR: [
          { processedAt: null },
          {
            processedAt: { lt: new Date(Date.now() - RETRY_FAILED_AFTER_MS) },
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: RECOVERY_BATCH,
    });

    for (const raw of stuck) {
      const envelope = raw.envelope as unknown as CanonicalEnvelope;
      const rule = RECOVERY_RULES[raw.eventType];
      if (!rule) {
        result.unknownType++;
        continue;
      }
      if (rule.kind === 'entity') {
        const values = rule.paths.map((path) => valueAt(envelope, path));
        if (values.some((v) => v === undefined)) {
          // Cannot tell which entity it is, so cannot tell it is safe. The
          // attempt is recorded so it backs off instead of pinning the batch.
          await this.prisma.rawEvent.update({
            where: { id: raw.id },
            data: { processedAt: new Date() },
          });
          result.unknownType++;
          continue;
        }
        const newer = await this.prisma.rawEvent.findFirst({
          where: {
            tenantId,
            sourceSystem: raw.sourceSystem,
            processingStatus: 'normalized',
            eventType: { in: rule.family },
            occurredAt: { gte: raw.occurredAt },
            id: { not: raw.id },
            AND: rule.paths.map((path, i) => ({
              envelope: {
                path,
                equals: values[i] as Prisma.InputJsonValue,
              },
            })),
          },
          select: { id: true },
        });
        if (newer) {
          await this.prisma.rawEvent.update({
            where: { id: raw.id },
            data: { processingStatus: 'superseded', processedAt: new Date() },
          });
          result.superseded++;
          continue;
        }
      }
      const processed = await this.publishAndMark(tenantId, raw.id, envelope);
      if (processed) result.replayed++;
      else result.stillFailing++;
    }

    if (stuck.length > 0) {
      this.logger.log(
        `Recovered stuck raw events (tenant ${tenantId}): ${result.replayed} replayed, ${result.superseded} superseded, ${result.stillFailing} still failing, ${result.unknownType} with no recovery rule`,
      );
    }
    return result;
  }

  /**
   * Publishes the domain event for a stored raw event and marks it
   * `normalized` — only when every handler succeeded. Returns whether it was.
   */
  private async publishAndMark(
    tenantId: string,
    rawEventId: string,
    envelope: CanonicalEnvelope,
  ): Promise<boolean> {
    const domainEvent: DomainEvent = {
      type: envelope.eventType,
      tenantId,
      connectionId: envelope.connectionId,
      sourceEventIds: [rawEventId],
      occurredAt: new Date(envelope.occurredAt),
      payload: envelope.data,
    };
    const { failures } = await this.eventBus.publish(domainEvent);
    if (failures > 0) {
      // Left `received`: re-delivery, or `recoverStuck`, processes it again —
      // after `RETRY_FAILED_AFTER_MS`, counted from the attempt recorded here.
      await this.prisma.rawEvent.update({
        where: { id: rawEventId },
        data: { processedAt: new Date() },
      });
      this.logger.warn(
        `${failures} handler(s) failed for ${envelope.eventType} (tenant=${tenantId}, raw=${rawEventId}) — left for a retry`,
      );
      return false;
    }
    await this.prisma.rawEvent.update({
      where: { id: rawEventId },
      data: { processingStatus: 'normalized', processedAt: new Date() },
    });
    this.logger.debug(
      `ingested ${envelope.eventType} (tenant=${tenantId}, mode=${envelope.collectionMode})`,
    );
    return true;
  }
}

/**
 * The envelope with every U+0000 character removed from its strings
 * (PostgreSQL JSON rejects it). Walks the values rather than editing the
 * serialised JSON, where the literal text `\u0000` — common in commit messages
 * about escaping — looks the same as the character.
 */
function stripNul(envelope: CanonicalEnvelope): CanonicalEnvelope {
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.includes('\u0000') ? value.replace(/\u0000/g, '') : value;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, walk(v)]),
      );
    }
    return value;
  };
  return JSON.stringify(envelope).includes('\\u0000')
    ? (walk(envelope) as CanonicalEnvelope)
    : envelope;
}

function valueAt(envelope: CanonicalEnvelope, path: string[]): unknown {
  let value: unknown = envelope;
  for (const key of path) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value === null ? undefined : value;
}
