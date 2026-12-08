import { Injectable, Logger } from '@nestjs/common';
import { DomainEvent, DomainEventHandler } from './domain-event';

/**
 * Internal event bus abstraction. The scaffold ships an in-process implementation
 * (synchronous fan-out) suitable for the modular monolith. The same interface
 * maps onto Redis Streams / a broker after service extraction, so consumers do
 * not change (ADR-0001 §3).
 *
 * Handlers must be tenant-safe: the event carries `tenantId`; a handler that
 * persists should run within the corresponding tenant context.
 */
@Injectable()
export class EventBus {
  private readonly logger = new Logger(EventBus.name);
  private readonly handlers = new Map<string, DomainEventHandler[]>();

  /** Subscribe to an event type (exact match). Returns an unsubscribe fn. */
  subscribe<T>(type: string, handler: DomainEventHandler<T>): () => void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler as DomainEventHandler);
    this.handlers.set(type, list);
    return () => {
      const current = this.handlers.get(type) ?? [];
      this.handlers.set(
        type,
        current.filter((h) => h !== (handler as DomainEventHandler)),
      );
    };
  }

  /**
   * Publish an event to all subscribers. Handler failures are isolated — one
   * failing handler never stops the others — and logged, and **counted**: the
   * ingestion pipeline must know a projection failed, so it can leave the raw
   * event `received` for a retry instead of claiming it was processed
   * (api/README.md §12 #76). Swallowed silently, a database blip in a
   * projector lost that event for good.
   */
  async publish<T>(event: DomainEvent<T>): Promise<{ failures: number }> {
    const list = this.handlers.get(event.type) ?? [];
    let failures = 0;
    await Promise.all(
      list.map(async (handler) => {
        try {
          await handler(event);
        } catch (err) {
          failures++;
          this.logger.error(
            `Handler for "${event.type}" failed (tenant=${event.tenantId}): ${
              (err as Error).message
            }`,
          );
        }
      }),
    );
    return { failures };
  }
}
