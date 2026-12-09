import { describe, expect, it, vi } from 'vitest';

import {
  backfillMemoryEmbeddings,
  backfillPlaybookEmbeddings,
  resolveActiveEmbeddingDim,
} from './embedding-hot-switch.js';
import {
  reindexEmbeddingsAfterModelChange,
  resetEmbeddingReindexState,
} from './embedding-reindex.js';

/**
 * A pool whose statements are routed by substring.
 *
 * A route's `rows` may be a function, which is how the two-phase "first select
 * returns pending rows, the re-select returns none" shape is expressed without
 * relying on a counter captured before the query runs.
 */
type Rows = Array<Record<string, unknown>> | (() => Array<Record<string, unknown>>);

function fakePool(routes: ReadonlyArray<[string, Rows]>) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const resolve = (rows: Rows): Array<Record<string, unknown>> =>
    typeof rows === 'function' ? rows() : rows;

  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, ...(values ? { values } : {}) });
    const hit = routes.find(([needle]) => sql.includes(needle));
    if (!hit) throw new Error(`unexpected SQL in test: ${sql.slice(0, 70)}`);
    const rows = resolve(hit[1]);
    return { rows, rowCount: rows.length };
  });
  return { pool: { query } as never, calls };
}

/** Answers the first select with rows, every later one with nothing. */
function once(rows: Array<Record<string, unknown>>): Rows {
  let served = false;
  return () => {
    if (served) return [];
    served = true;
    return rows;
  };
}

describe('resolveActiveEmbeddingDim', () => {
  it('returns the widest enabled EMBEDDING dimension', async () => {
    const { pool } = fakePool([['MAX(embedding_dim)', [{ dim: '3072' }]]]);
    expect(await resolveActiveEmbeddingDim(pool)).toBe(3072);
  });

  it('returns null when no embedding model is enabled', async () => {
    const { pool } = fakePool([['MAX(embedding_dim)', [{ dim: null }]]]);
    expect(await resolveActiveEmbeddingDim(pool)).toBeNull();
  });

  it('rejects an out-of-range dimension rather than building an index for it', async () => {
    const { pool } = fakePool([['MAX(embedding_dim)', [{ dim: '64' }]]]);
    expect(await resolveActiveEmbeddingDim(pool)).toBeNull();
  });
});

/** Matches every write the backfills perform; recorded, never returned. */
const WRITE_ROUTES: ReadonlyArray<[string, Rows]> = [
  ['UPDATE memories SET embedding', []],
  ['UPDATE experience_playbooks SET embedding', []],
];

describe('backfillMemoryEmbeddings', () => {
  it('embeds pending rows and stores the vector at the active width', async () => {
    const { pool, calls } = fakePool([
      [
        'FROM memories WHERE embedding IS NULL',
        once([
          { id: 'm1', content: 'alpha' },
          { id: 'm2', content: 'beta' },
        ]),
      ],
      ...WRITE_ROUTES,
    ]);

    const result = await backfillMemoryEmbeddings(pool, 4, {
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    });

    expect(result.embedded).toBe(2);
    expect(result.stopped).toBe('done');
    const updates = calls.filter((c) => c.sql.startsWith('UPDATE memories'));
    expect(updates).toHaveLength(2);
    // Bound, never interpolated: the dimension travels as a parameter.
    expect(updates[0]!.values?.[2]).toBe(4);
  });

  it('skips a vector whose width does not match the active dimension', async () => {
    const { pool, calls } = fakePool([
      ['FROM memories WHERE embedding IS NULL', once([{ id: 'm1', content: 'alpha' }])],
      ...WRITE_ROUTES,
    ]);

    const result = await backfillMemoryEmbeddings(pool, 4, {
      // Wrong width on purpose: storing this would corrupt the index predicate.
      embed: async () => [[1, 2, 3]],
    });

    expect(result.embedded).toBe(0);
    expect(calls.filter((c) => c.sql.startsWith('UPDATE memories'))).toHaveLength(0);
  });

  it('stops instead of looping when the provider returns nothing', async () => {
    const { pool } = fakePool([
      ['FROM memories WHERE embedding IS NULL', [{ id: 'm1', content: 'alpha' }]],
    ]);
    const result = await backfillMemoryEmbeddings(pool, 4, { embed: async () => [] });
    expect(result.stopped).toBe('no-model');
    expect(result.batches).toBe(1);
  });

  it('reports a refusal when every text came back null', async () => {
    const { pool } = fakePool([
      ['FROM memories WHERE embedding IS NULL', [{ id: 'm1', content: 'alpha' }]],
    ]);
    const refusals: Array<{ scanned: number; embedded: number }> = [];
    const result = await backfillMemoryEmbeddings(
      pool,
      4,
      // The provider answered but refused each request — what a dead upstream
      // model name looks like after the first HTTP 400.
      { embed: async (texts) => texts.map(() => null) },
      { onProviderRefused: (detail) => refusals.push(detail) },
    );
    expect(result.stopped).toBe('no-model');
    expect(result.embedded).toBe(0);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.scanned).toBe(1);
  });

  it('reports a refusal when the whole batch has the wrong width', async () => {
    const { pool } = fakePool([
      ['FROM memories WHERE embedding IS NULL', [{ id: 'm1', content: 'alpha' }]],
    ]);
    const refusals: number[] = [];
    const result = await backfillMemoryEmbeddings(
      pool,
      4,
      { embed: async () => [[1, 2, 3]] },
      { onProviderRefused: (detail) => refusals.push(detail.scanned) },
    );
    expect(result.stopped).toBe('no-model');
    expect(refusals).toHaveLength(1);
  });

  it('reports done immediately when nothing is pending', async () => {
    const { pool } = fakePool([['FROM memories WHERE embedding IS NULL', []]]);
    const result = await backfillMemoryEmbeddings(pool, 4, { embed: async () => [[1, 2, 3, 4]] });
    expect(result).toEqual({ scanned: 0, embedded: 0, batches: 0, stopped: 'done' });
  });
});

describe('backfillPlaybookEmbeddings', () => {
  it('uses the playbook id cast and the same width guard', async () => {
    const { pool, calls } = fakePool([
      ['FROM experience_playbooks', once([{ id: 'p1', content: 'when x do y' }])],
      ...WRITE_ROUTES,
    ]);

    const result = await backfillPlaybookEmbeddings(pool, 8, {
      embed: async () => [new Array(8).fill(0.5)],
    });
    expect(result.embedded).toBe(1);
    const update = calls.find((c) => c.sql.startsWith('UPDATE experience_playbooks'));
    expect(update?.sql).toContain('$1::uuid');
  });
});

describe('reindexEmbeddingsAfterModelChange', () => {
  it('reports "no model" and does not touch the index when nothing is enabled', async () => {
    resetEmbeddingReindexState();
    const { pool } = fakePool([['MAX(embedding_dim)', [{ dim: null }]]]);
    const outcome = await reindexEmbeddingsAfterModelChange({ pool });
    expect(outcome.dimension).toBeNull();
    expect(outcome.indexRebuilt).toBe(false);
    expect(outcome.reason).toContain('no enabled EMBEDDING model');
  });

  it('publishes an alert instead of throwing when the index rebuild fails', async () => {
    resetEmbeddingReindexState();
    const alerts: string[] = [];
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('MAX(embedding_dim)')) return { rows: [{ dim: '1024' }], rowCount: 1 };
      if (sql.includes('FROM pg_indexes')) return { rows: [], rowCount: 0 };
      throw new Error('permission denied for schema public');
    });

    const outcome = await reindexEmbeddingsAfterModelChange({
      pool: { query } as never,
      publishAlert: (kind, frame) => alerts.push(`${kind}:${String(frame['reason'])}`),
    });

    expect(outcome.indexRebuilt).toBe(false);
    expect(alerts.join()).toContain('embedding index rebuild failed');
  });

  it('skips backfill when the owner disabled it, keeping the index rebuild', async () => {
    resetEmbeddingReindexState();
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('MAX(embedding_dim)')) return { rows: [{ dim: '1024' }], rowCount: 1 };
      if (sql.includes('FROM pg_indexes')) {
        return {
          rows: [
            {
              indexdef:
                'CREATE INDEX idx ON public.memories USING hnsw ((embedding::halfvec(1024)) halfvec_cosine_ops) WHERE (embedding_dim = 1024)',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const embed = vi.fn(async () => [[1]]);
    const outcome = await reindexEmbeddingsAfterModelChange({
      pool: { query } as never,
      embed,
      systemConfigs: { getValue: async () => false },
    });

    expect(outcome.dimension).toBe(1024);
    expect(outcome.reason).toContain('auto backfill disabled');
    expect(embed).not.toHaveBeenCalled();
  });

  it('returns as soon as the index and config are correct, leaving the backfill detached', async () => {
    resetEmbeddingReindexState();
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('MAX(embedding_dim)')) return { rows: [{ dim: '1024' }], rowCount: 1 };
      if (sql.includes('FROM pg_indexes')) {
        return {
          rows: [
            {
              indexdef:
                'CREATE INDEX idx ON public.memories USING hnsw ((embedding::halfvec(1024)) halfvec_cosine_ops) WHERE (embedding_dim = 1024)',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const patched: string[] = [];
    let embedCalls = 0;
    const outcome = await reindexEmbeddingsAfterModelChange({
      pool: { query } as never,
      // Never resolves: if the caller awaited it, this test would time out.
      embed: async () => {
        embedCalls += 1;
        return new Promise(() => undefined);
      },
      systemConfigs: {
        getValue: async () => true,
        patchConfig: async (key) => {
          patched.push(key);
          return undefined;
        },
      },
    });

    expect(outcome.indexRebuilt).toBe(true);
    expect(outcome.reason).toContain('background');
    // The active dimension is recorded before returning, or queries would cast
    // to a width the index does not have.
    expect(patched).toContain('embedding.active_dimension');
    // The detached pass may have started; it must not have been awaited.
    expect(embedCalls).toBeLessThanOrEqual(1);
  });
});