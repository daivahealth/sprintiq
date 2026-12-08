import { Connection } from '@prisma/client';
import { PollOptions, PollResult } from './source-collector';

/**
 * For collector specs written before `PollResult.cursors` (api/README.md §12
 * #76): collectors no longer save their own cursors — the scheduler does, after
 * ingestion. This wraps `poll()` to save the returned cursors through the
 * spec's `setSyncCursors` mock exactly as the scheduler would, so a spec that
 * asserts on the persisted cursor content keeps asserting on the same thing.
 *
 * The contract itself — `poll()` never calls `setSyncCursors` — is tested
 * directly, without this wrapper.
 */
export function persistCursorsLikeScheduler<
  C extends {
    poll(connection: Connection, options?: PollOptions): Promise<PollResult>;
  },
>(
  collector: C,
  connections: {
    setSyncCursors: (id: string, cursors: Record<string, unknown>) => unknown;
    setBackfillCompletedAt?: (id: string) => unknown;
  },
): C {
  const poll = collector.poll.bind(collector);
  collector.poll = async (connection: Connection, options?: PollOptions) => {
    const result = await poll(connection, options);
    if (result.cursors) {
      await connections.setSyncCursors(connection.id, result.cursors);
    }
    if (result.backfillComplete && !connection.backfillCompletedAt) {
      await connections.setBackfillCompletedAt?.(connection.id);
    }
    return result;
  };
  return collector;
}
