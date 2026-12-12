/**
 * The one place a model write triggers an embedding re-index.
 *
 * The index is a `WHERE embedding_dim = <dim>` partial expression index, so it is
 * only valid for one width at a time. `ensureActiveHalfvecIndexes` was written
 * for exactly this and only ever ran at process start: enabling, editing or
 * deleting an EMBEDDING model never rebuilt the index, so after a dimension
 * change every `HYBRID_RRF` query silently fell back to a sequential scan.
 *
 * Design notes:
 *   * coalescing — several writes in a row (the bulk import path writes one row
 *     per model) must not stack up N index rebuilds;
 *   * idempotent — re-running with the same dimension finds the index already
 *     correct and does nothing;
 *   * never throws into the request — a re-index failure is reported through the
 *     alert stream, because the model write itself already succeeded;
 *   * backfill is detached — it makes one provider call per row, and running it
 *     inline made the model PATCH hang past the client timeout on a table with
 *     a few dozen pending rows (observed live). The index rebuild stays inline
 *     because queries depend on it; vectors can arrive afterwards.
 */
import type { FastifyBaseLogger } from 'fastify';
import type { Pool } from 'pg';
import { ensureActiveHalfvecIndexes } from '@ai-town/kernel-core';

import {
  backfillMemoryEmbeddings,
  backfillPlaybookEmbeddings,
  resolveActiveEmbeddingDim,
  type BackfillPort,
  type BackfillResult,
} from './embedding-hot-switch.js';

export interface EmbeddingReindexDeps {
  readonly pool: Pool;
  /** Vectoriser used for the backfill. Absent means "index only". */
  readonly embed?: BackfillPort['embed'];
  readonly log?: FastifyBaseLogger;
  readonly publishAlert?: (kind: string, frame: Record<string, unknown>) => void;
  /** Stored so backfill can be skipped when the owner does not want the spend. */
  readonly systemConfigs?: {
    getValue(key: string): Promise<unknown>;
    patchConfig?(key: string, value: unknown, updatedBy?: string): Promise<unknown>;
  };
  /**
   * Set false in tests (and anywhere a caller needs the result inline) so the
   * backfill runs awaited instead of detached.
   */
  readonly detachedBackfill?: boolean;
}

export interface ReindexOutcome {
  readonly dimension: number | null;
  readonly indexRebuilt: boolean;
  readonly memories?: BackfillResult;
  readonly playbooks?: BackfillResult;
  readonly reason?: string;
}

/** Result of the backfill pass, before it is folded into the outcome. */
interface BackfillOutcome {
  readonly memories?: BackfillResult;
  readonly playbooks?: BackfillResult;
}

/**
 * Runs both backfill passes and reports provider refusal as an alert.
 *
 * The provider refusing every text is a configuration failure, not an empty
 * queue: it means the model does not exist upstream, the key is dead, or the
 * quota is spent. Both states leave the pending count unchanged, so the alert
 * is what tells the owner which one they are in.
 */
async function runBackfill(
  deps: EmbeddingReindexDeps,
  dimension: number,
  embed: BackfillPort['embed'],
): Promise<BackfillOutcome> {
  if (!embed) return {};

  const reportRefusal = (table: string) => (detail: { scanned: number; embedded: number }) => {
    deps.publishAlert?.('TOAST_ERROR', {
      reason: `${table} backfill refused by the embedding provider after ${String(
        detail.scanned,
      )} row(s) at dim ${String(dimension)}; check that the model name exists upstream, the key is valid and quota remains`,
    });
  };

  const memories = await backfillMemoryEmbeddings(
    deps.pool,
    dimension,
    { embed },
    { onProviderRefused: reportRefusal('memory') },
  ).catch((err: unknown) => {
    deps.publishAlert?.('TOAST_WARNING', {
      reason: `memory backfill failed: ${
        err instanceof Error ? err.message.slice(0, 160) : 'error'
      }`,
    });
    return undefined;
  });

  const playbooks = await backfillPlaybookEmbeddings(
    deps.pool,
    dimension,
    { embed },
    { onProviderRefused: reportRefusal('playbook') },
  ).catch((err: unknown) => {
    deps.publishAlert?.('TOAST_WARNING', {
      reason: `playbook backfill failed: ${
        err instanceof Error ? err.message.slice(0, 160) : 'error'
      }`,
    });
    return undefined;
  });

  return {
    ...(memories ? { memories } : {}),
    ...(playbooks ? { playbooks } : {}),
  };
}

/**
 * Serialises re-index work per process.
 *
 * A single in-flight promise is enough: concurrent writes all want the same
 * end state (index at the active dimension), so the second caller awaits the
 * first one's result instead of starting a second rebuild of the same index.
 * After that wait it falls through and re-resolves the dimension itself, so a
 * write that landed during the rebuild is still honoured.
 */
let inFlight: Promise<ReindexOutcome> | null = null;

/**
 * Re-resolves the active dimension and, when it changed, rebuilds the indexes
 * and (detached) backfills vectors.
 *
 * Called by every route that writes `api_models`. Safe to call per request.
 */
export async function reindexEmbeddingsAfterModelChange(
  deps: EmbeddingReindexDeps,
): Promise<ReindexOutcome> {
  if (inFlight) {
    await inFlight.catch(() => undefined);
  }

  // Resolved before the promise is built so the detached branch can name it.
  const dimension = await resolveActiveEmbeddingDim(deps.pool);
  if (dimension === null) {
    return { dimension: null, indexRebuilt: false, reason: 'no enabled EMBEDDING model' };
  }

  const run = (async (): Promise<ReindexOutcome> => {
    let indexRebuilt = false;
    try {
      await ensureActiveHalfvecIndexes(deps.pool, dimension);
      indexRebuilt = true;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      deps.publishAlert?.('TOAST_ERROR', {
        reason: `embedding index rebuild failed at dim ${String(dimension)}: ${reason.slice(0, 200)}`,
      });
      return { dimension, indexRebuilt: false, reason };
    }

    /*
     * Record the resolved width as the active one.
     *
     * `embedding.active_dimension` is what the *query* side reads to build its
     * `halfvec(<dim>)` cast; leaving it at an old width after a model change is
     * exactly the mismatch that makes the index unusable. Written after the
     * rebuild so a failed rebuild cannot advertise a dimension the index does
     * not have.
     */
    await deps.systemConfigs
      ?.patchConfig?.('embedding.active_dimension', dimension, 'SYSTEM')
      .catch(() => undefined);

    const embed = deps.embed;
    if (!embed) {
      return { dimension, indexRebuilt };
    }

    const enabled = await deps.systemConfigs
      ?.getValue('embedding.auto_backfill')
      .then((value) => value !== false)
      .catch(() => true);
    if (enabled === false) {
      return { dimension, indexRebuilt, reason: 'auto backfill disabled' };
    }

    if (deps.detachedBackfill === false) {
      const outcome = await runBackfill(deps, dimension, embed);
      return { dimension, indexRebuilt, ...outcome };
    }

    // Detached: the request returns as soon as the index and config are correct.
    /*
   * A swallowed backfill is why a broken statement stayed invisible.
   *
   * `runBackfill` already catches per table and reports through `TOAST_WARNING`; discarding
   * its outcome here meant nothing at all was recorded when the whole pass threw.
   */
  void runBackfill(deps, dimension, embed).catch((err: unknown) => {
    deps.publishAlert?.('TOAST_WARNING', {
      reason:
        'embedding backfill failed: ' +
        (err instanceof Error ? err.message : String(err)).slice(0, 200),
    });
  });
    return { dimension, indexRebuilt, reason: 'backfill running in background' };
  })();

  inFlight = run.finally(() => {
    inFlight = null;
  });

  return await run;
}

/** Test seam: forget any in-flight rebuild. */
export function resetEmbeddingReindexState(): void {
  inFlight = null;
}