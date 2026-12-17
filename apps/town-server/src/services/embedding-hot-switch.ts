import { recordEmbeddingItemV72 } from './v72-engine-hooks.js';
/**
 * Embedding-dimension hot switch (spec §3.2).
 *
 * Two jobs, both of which only happened at process start before this existed:
 *
 *   1. when the active EMBEDDING model changes dimension, the partial
 *      `halfvec(<dim>)` HNSW index has to be rebuilt for the new dimension —
 *      otherwise the query's cast no longer matches the index predicate and
 *      retrieval silently falls back to a full scan;
 *   2. rows written before an embedding model existed (`embedding IS NULL`)
 *      have to be vectorised in the background, in bounded batches, without
 *      blocking requests.
 *
 * The contract this module keeps: a `HYBRID_RRF` query is only built for rows
 * whose `embedding_dim` matches the active dimension, so backfill must never
 * leave a row with a vector of the wrong size.
 */
import type { Pool } from 'pg';

export interface BackfillPort {
  /** Vectors for a batch; a `null` entry means the model refused that text. */
  embed(texts: readonly string[]): Promise<ReadonlyArray<readonly number[] | null>>;
}

export interface BackfillOptions {
  /** Which model is current; rows produced by another model are re-embedded. */
  readonly activeModelId?: string | null;
  readonly batchSize?: number;
  /** Hard stop so a runaway backfill cannot hammer the provider. */
  readonly maxBatches?: number;
  /**
   * Called once when a whole batch came back empty.
   *
   * That is the state where the configured model does not exist upstream, the
   * key is dead, or the quota is gone — and the difference between "nothing to
   * do" and "every attempt failed" has to be visible, because both leave the
   * pending count unchanged and only one of them is healthy.
   */
  readonly onProviderRefused?: (detail: { scanned: number; embedded: number }) => void;
}

export interface BackfillResult {
  readonly scanned: number;
  readonly embedded: number;
  readonly batches: number;
  readonly stopped: 'done' | 'max-batches' | 'no-model';
}

/** `[1,2,3]` — pgvector's text form for a bound parameter. */
function toVectorLiteral(values: readonly number[]): string {
  return '[' + values.join(',') + ']';
}

interface PendingRow {
  id: string;
  content: string;
}

/**
 * Fills missing/stale vectors for `memories` in bounded batches.
 *
 * "Pending" means the vector is absent *or* was built at a different width: the
 * second case is what keeps the index predicate honest after a dimension
 * switch, and skipping it would leave rows that can never match the index.
 *
 * Deliberately sequential: providers rate-limit, and a backfill is a background
 * chore, not a latency-critical path. Each batch is two statements, so an
 * interruption loses at most one batch and the next run picks up the same
 * `ORDER BY created_at` window.
 */
export async function backfillMemoryEmbeddings(
  pool: Pool,
  activeDim: number,
  port: BackfillPort,
  options: BackfillOptions = {},
): Promise<BackfillResult> {
  // Rows from another model are re-embedded even at the same dimension (F23).
  const activeModelId = options.activeModelId ?? null;
  const batchSize = Math.max(1, Math.min(200, options.batchSize ?? 40));
  const maxBatches = Math.max(1, options.maxBatches ?? 50);

  let scanned = 0;
  let embedded = 0;
  let batches = 0;

  for (let round = 0; round < maxBatches; round += 1) {
    const pending = await pool.query<PendingRow>(
      /*
       * Also re-embed when the vector came from another model.
       *
       * Same dimension does not mean same space: switching models at 1024 dims left
       * every vector untouched and mixed two spaces in one index. `$2` is the active
       * model id; a NULL there (an unknown/legacy model) keeps the old behaviour.
       */
      `SELECT memory_id AS id, content FROM memories
        WHERE embedding IS NULL
           OR embedding_dim IS DISTINCT FROM $1
           OR ($2::text IS NOT NULL AND embedding_model IS DISTINCT FROM $2)
        ORDER BY created_at ASC LIMIT $3`,
      [activeDim, activeModelId, batchSize],
    );
    if (pending.rows.length === 0) {
      return { scanned, embedded, batches, stopped: 'done' };
    }

    batches += 1;
    scanned += pending.rows.length;

    const texts = pending.rows.map((row) => String(row.content ?? ''));
    const vectors = await port.embed(texts).catch(() => [] as Array<null>);

    // Nothing came back for a full batch: the provider refuses every text, so
    // stop instead of re-selecting the same rows. Reported, not swallowed —
    // a dead upstream model and an empty queue look identical otherwise.
    if (vectors.length === 0) {
      options.onProviderRefused?.({ scanned, embedded });
      return { scanned, embedded, batches, stopped: 'no-model' };
    }

    // A batch where every entry came back null is the same failure with a
    // different shape (the provider answered, but rejected each request).
    let usable = 0;
    for (const vector of vectors) {
      if (vector && vector.length === activeDim) usable += 1;
    }
    if (usable === 0) {
      options.onProviderRefused?.({ scanned, embedded });
      return { scanned, embedded, batches, stopped: 'no-model' };
    }

    for (let index = 0; index < pending.rows.length; index += 1) {
      const row = pending.rows[index]!;
      const vector = vectors[index] ?? null;
      // A model that returns the wrong width is a misconfiguration; storing it
      // would corrupt the index predicate, so skip rather than poison the row.
      if (!vector || vector.length !== activeDim) continue;
      await pool.query(
        'UPDATE memories SET embedding = $2::vector, embedding_dim = $3 WHERE memory_id = $1',
        [row.id, toVectorLiteral(vector), activeDim],
      );
      await recordEmbeddingItemV72(pool, { collection: 'memories', modelId: 'active-embedder', dimension: activeDim, objectRef: `memory:${row.id}` });
      embedded += 1;
    }
  }

  return { scanned, embedded, batches, stopped: 'max-batches' };
}

/** Same contract for the experience playbooks table. */
export async function backfillPlaybookEmbeddings(
  pool: Pool,
  activeDim: number,
  port: BackfillPort,
  options: BackfillOptions = {},
): Promise<BackfillResult> {
  // Rows from another model are re-embedded even at the same dimension (F23).
  const activeModelId = options.activeModelId ?? null;
  const batchSize = Math.max(1, Math.min(200, options.batchSize ?? 40));
  const maxBatches = Math.max(1, options.maxBatches ?? 50);

  let scanned = 0;
  let embedded = 0;
  let batches = 0;

  for (let round = 0; round < maxBatches; round += 1) {
    const pending = await pool.query<PendingRow>(
      `SELECT playbook_id::text AS id,
              when_scenario || ' ' || pitfall_warning || ' ' || proven_solution AS content
         FROM experience_playbooks
        WHERE embedding IS NULL
           OR embedding_dim IS DISTINCT FROM $1
           OR ($2::text IS NOT NULL AND embedding_model IS DISTINCT FROM $2)
        ORDER BY updated_at ASC LIMIT $3`,
      [activeDim, activeModelId, batchSize],
    );
    if (pending.rows.length === 0) {
      return { scanned, embedded, batches, stopped: 'done' };
    }

    batches += 1;
    scanned += pending.rows.length;

    const texts = pending.rows.map((row) => String(row.content ?? ''));
    const vectors = await port.embed(texts).catch(() => [] as Array<null>);
    if (vectors.length === 0) {
      options.onProviderRefused?.({ scanned, embedded });
      return { scanned, embedded, batches, stopped: 'no-model' };
    }
    let usable = 0;
    for (const vector of vectors) {
      if (vector && vector.length === activeDim) usable += 1;
    }
    if (usable === 0) {
      options.onProviderRefused?.({ scanned, embedded });
      return { scanned, embedded, batches, stopped: 'no-model' };
    }

    for (let index = 0; index < pending.rows.length; index += 1) {
      const row = pending.rows[index]!;
      const vector = vectors[index] ?? null;
      if (!vector || vector.length !== activeDim) continue;
      await pool.query(
        'UPDATE experience_playbooks SET embedding = $2::vector, embedding_dim = $3 WHERE playbook_id = $1::uuid',
        [row.id, toVectorLiteral(vector), activeDim],
      );
      await recordEmbeddingItemV72(pool, { collection: 'playbooks', modelId: 'active-embedder', dimension: activeDim, objectRef: `playbook:${row.id}` });
      embedded += 1;
    }
  }

  return { scanned, embedded, batches, stopped: 'max-batches' };
}

/**
 * Resolves the active dimension from the enabled EMBEDDING models.
 *
 * The index can only serve one width, so the widest enabled model wins: it is
 * the one that loses information if ignored, and a narrower model can always
 * describe the same text in its own space.
 */
export async function resolveActiveEmbeddingDim(pool: Pool): Promise<number | null> {
  const res = await pool
    .query<{ dim: string | number | null }>(
      "SELECT MAX(embedding_dim) AS dim FROM api_models WHERE enabled = TRUE AND model_kind = 'EMBEDDING' AND embedding_dim BETWEEN 256 AND 4000",
    )
    .catch(() => null);
  const dim = Number(res?.rows[0]?.dim ?? 0);
  return Number.isInteger(dim) && dim >= 256 && dim <= 4000 ? dim : null;
}