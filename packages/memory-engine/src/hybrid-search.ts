import type { MemDbPool } from './fact-extractor.js';

export type MemorySearchMode = 'TRGM_ONLY_FALLBACK' | 'HYBRID_RRF';

export interface MemorySearchQueryInput {
  readonly namespace: string;
  readonly queryText: string;
  readonly activeEmbeddingDim: number | null;
  readonly queryEmbedding?: readonly number[] | null;
  readonly limit?: number;
  readonly rrfK?: number;
}

export interface BuiltMemorySearchQuery {
  readonly mode: MemorySearchMode;
  readonly sql: string;
  readonly values: readonly unknown[];
}

export interface MemorySearchHit {
  readonly memoryId: string;
  readonly namespace: string;
  readonly category: string;
  readonly content: string;
  readonly score: number;
}

function assertValidEmbeddingDim(dim: number): number {
  if (!Number.isInteger(dim) || dim < 256 || dim > 4000) {
    throw new Error(`Invalid embedding dimension ${dim}: must be integer between 256 and 4000`);
  }
  return dim;
}

/**
 * Generates the exact dynamic partial halfvec HNSW index DDL (Spec Ch 3.2).
 */
export function createHalfvecHnswIndexSql(
  table: 'memories' | 'experience_playbooks',
  dim: number,
): string {
  const safeDim = assertValidEmbeddingDim(dim);
  const idxName = table === 'memories' ? 'idx_memories_vec_active' : 'idx_playbooks_vec_active';
  return [
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName}`,
    `  ON ${table} USING hnsw ((embedding::halfvec(${safeDim})) halfvec_cosine_ops)`,
    `  WHERE embedding_dim = ${safeDim};`,
  ].join('\n');
}

export function formatVectorLiteral(vec: readonly number[]): string {
  for (const n of vec) {
    if (!Number.isFinite(n)) {
      throw new Error('Embedding vector contains non-finite value');
    }
  }
  return `[${vec.join(',')}]`;
}

/**
 * Builds either TRGM_ONLY_FALLBACK SQL (when embedding.active_dimension is null or queryEmbedding absent)
 * or HYBRID_RRF SQL combining pg_trgm + (embedding::halfvec(<dim>)) <=> $vec::halfvec(<dim>) WHERE embedding_dim = <dim>.
 */
export function buildMemorySearchQuery(input: MemorySearchQueryInput): BuiltMemorySearchQuery {
  const limit = Math.max(1, Math.min(100, input.limit ?? 10));
  const hasValidEmbedding =
    input.activeEmbeddingDim !== null &&
    input.queryEmbedding !== null &&
    input.queryEmbedding !== undefined &&
    input.queryEmbedding.length === input.activeEmbeddingDim;

  if (!hasValidEmbedding) {
    const sql = `
SELECT
  memory_id,
  namespace,
  category,
  content,
  GREATEST(similarity(content, $2), word_similarity($2, content))::double precision AS score
FROM memories
WHERE namespace = $1
  AND (content % $2 OR similarity(content, $2) > 0.05 OR content ILIKE '%' || $2 || '%')
ORDER BY score DESC, updated_at DESC
LIMIT $3`.trim();

    return {
      mode: 'TRGM_ONLY_FALLBACK',
      sql,
      values: [input.namespace, input.queryText, limit],
    };
  }

  const dim = assertValidEmbeddingDim(input.activeEmbeddingDim!);
  const rrfK = input.rrfK ?? 60;
  const vecLiteral = formatVectorLiteral(input.queryEmbedding!);
  const candidateLimit = Math.max(limit * 4, 20);

  const sql = `
WITH trgm_candidates AS (
  SELECT
    memory_id,
    ROW_NUMBER() OVER (ORDER BY GREATEST(similarity(content, $2), word_similarity($2, content)) DESC, updated_at DESC) AS r_trgm
  FROM memories
  WHERE namespace = $1
    AND (content % $2 OR similarity(content, $2) > 0.05 OR content ILIKE '%' || $2 || '%')
  LIMIT ${candidateLimit}
),
vec_candidates AS (
  SELECT
    memory_id,
    ROW_NUMBER() OVER (ORDER BY (embedding::halfvec(${dim})) <=> $3::halfvec(${dim})) AS r_vec
  FROM memories
  WHERE namespace = $1
    AND embedding_dim = ${dim}
  ORDER BY (embedding::halfvec(${dim})) <=> $3::halfvec(${dim})
  LIMIT ${candidateLimit}
),
fused AS (
  SELECT
    COALESCE(t.memory_id, v.memory_id) AS memory_id,
    (COALESCE(1.0 / (${rrfK} + t.r_trgm), 0.0) + COALESCE(1.0 / (${rrfK} + v.r_vec), 0.0))::double precision AS score
  FROM trgm_candidates t
  FULL OUTER JOIN vec_candidates v ON t.memory_id = v.memory_id
)
SELECT m.memory_id, m.namespace, m.category, m.content, f.score
FROM fused f
JOIN memories m ON m.memory_id = f.memory_id
ORDER BY f.score DESC, m.updated_at DESC
LIMIT $4`.trim();

  return {
    mode: 'HYBRID_RRF',
    sql,
    values: [input.namespace, input.queryText, vecLiteral, limit],
  };
}

export class MemorySearchService {
  private readonly pool: MemDbPool;

  constructor(pool: MemDbPool) {
    this.pool = pool;
  }

  async searchMemories(
    input: MemorySearchQueryInput,
  ): Promise<{ mode: MemorySearchMode; results: MemorySearchHit[] }> {
    const built = buildMemorySearchQuery(input);
    const res = await this.pool.query(built.sql, [...built.values]);
    return {
      mode: built.mode,
      results: res.rows.map((r) => ({
        memoryId: String(r['memory_id']),
        namespace: String(r['namespace']),
        category: String(r['category']),
        content: String(r['content']),
        score: Number(r['score']),
      })),
    };
  }
}
