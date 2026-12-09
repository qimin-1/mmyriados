import { z } from 'zod';

export interface MemDbClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  release?(): void;
}

export interface MemDbPool {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  connect(): Promise<MemDbClient>;
}

/**
 * Mockable LLM port (wired to @ai-town/model-router in town-server, billed to SYSTEM_OVERHEAD).
 */
export interface LlmCallPort {
  callStructured(params: {
    systemPrompt: string;
    userPrompt: string;
  }): Promise<{
    rawText: string;
    usage?: { promptTokens: number; thinkingTokens?: number; outputTokens: number };
  }>;
}

export const FactOperationSchema = z
  .object({
    op: z.enum(['ADD', 'UPDATE', 'DELETE', 'NOOP']),
    targetMemoryId: z.string().uuid().optional(),
    category: z.string().min(1).max(32),
    content: z.string().min(1),
  })
  .superRefine((val, ctx) => {
    if ((val.op === 'UPDATE' || val.op === 'DELETE') && !val.targetMemoryId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetMemoryId'],
        message: `Operation ${val.op} requires targetMemoryId`,
      });
    }
  });

/**
 * One bi-temporal relationship the conversation established.
 *
 * `predicate` is the relationship name (`owns`, `works_on`, `prefers`); the
 * triple is what makes a later contradiction detectable — a new edge for the
 * same (subject, predicate) invalidates the old one in the same transaction.
 * Kept optional in the response so a model that emits only operations still
 * parses; the writer simply records nothing.
 */
export const EntityEdgeSchema = z.object({
  subjectEntity: z.string().min(1).max(128),
  predicate: z.string().min(1).max(64),
  objectEntity: z.string().min(1).max(512),
});

export const FactExtractionResultSchema = z.object({
  operations: z.array(FactOperationSchema),
  entityEdges: z.array(EntityEdgeSchema).max(20).optional(),
});

export type FactOperation = z.infer<typeof FactOperationSchema>;
export type ExtractedEntityEdge = z.infer<typeof EntityEdgeSchema>;
export type FactExtractionResult = z.infer<typeof FactExtractionResultSchema>;

function stripMarkdownJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1]!.trim() : trimmed;
}

/**
 * Produces a vector for one piece of memory text.
 *
 * Returns `null` when no embedding model is configured — the caller then stores
 * the row without a vector, which is the documented `TRGM_ONLY_FALLBACK` state
 * (§3.2). Implementations must never throw for a mere absence of a model; a
 * failed embedding must not lose the memory itself.
 */
export type EmbedTextPort = (text: string) => Promise<readonly number[] | null>;

export interface ExtractAndApplyInput {
  readonly namespace: string;
  readonly conversationExcerpt: string;
  readonly existingMemories?: ReadonlyArray<{ memoryId: string; category: string; content: string }>;
  readonly metadata?: Record<string, unknown>;
  /**
   * Optional vectoriser. When supplied, every ADD and UPDATE stores the vector
   * alongside the text so the `halfvec(<dim>)` index built for the active
   * dimension can actually be used by `HYBRID_RRF` retrieval.
   *
   * Without it the rows still land, with `embedding` NULL, and retrieval stays
   * on the trigram path.
   */
  readonly embed?: EmbedTextPort;
}

export interface ExtractAndApplyResult {
  readonly operations: readonly FactOperation[];
  readonly applied: {
    added: number;
    updated: number;
    deleted: number;
    noop: number;
    /** Relationship edges written, after invalidating any superseded edge. */
    edgesUpserted: number;
  };
}

/**
 * Pure TypeScript + PostgreSQL NativeFactExtractor (zero mem0ai, zero SQLite).
 * Uses LlmCallPort + strict Zod validation and writes directly to table 19 `memories`.
 */
export class NativeFactExtractor {
  private readonly llm: LlmCallPort;
  private readonly pool: MemDbPool;
  /**
   * Default vectoriser, used when a caller does not pass one per call.
   *
   * Set once at construction from the model router, so the two settle paths that
   * write memories do not each have to know about embeddings.
   */
  private readonly embed?: EmbedTextPort;

  constructor(options: { llm: LlmCallPort; pool: MemDbPool; embed?: EmbedTextPort }) {
    this.llm = options.llm;
    this.pool = options.pool;
    if (options.embed) this.embed = options.embed;
  }

  parseResponse(rawText: string): FactExtractionResult {
    const cleaned = stripMarkdownJsonFence(rawText);
    const parsedJson = JSON.parse(cleaned) as unknown;
    return FactExtractionResultSchema.parse(parsedJson);
  }

  async extractAndApply(input: ExtractAndApplyInput): Promise<ExtractAndApplyResult> {
    const existingList = (input.existingMemories ?? [])
      .map((m) => `- [${m.memoryId}] (${m.category}) ${m.content}`)
      .join('\n');

    const systemPrompt =
      'Extract durable facts as strict JSON matching {"operations":[{"op":"ADD|UPDATE|DELETE|NOOP","targetMemoryId":"optional-uuid","category":"string","content":"string"}],"entityEdges":[{"subjectEntity":"string","predicate":"string","objectEntity":"string"}]}. ' +
      'entityEdges captures durable relationships stated in the excerpt (who owns/uses/prefers what), one row per relationship; omit when none. Return JSON only.';
    const userPrompt = [
      `Namespace: ${input.namespace}`,
      existingList ? `Existing memories:\n${existingList}` : 'Existing memories: (none)',
      `Conversation excerpt:\n${input.conversationExcerpt}`,
    ].join('\n\n');

    const llmRes = await this.llm.callStructured({ systemPrompt, userPrompt });
    const validated = this.parseResponse(llmRes.rawText);

    const applied = { added: 0, updated: 0, deleted: 0, noop: 0, edgesUpserted: 0 };
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');
      const metaJson = JSON.stringify(input.metadata ?? {});

      /*
       * Vectors are computed before the transaction opens, not inside it.
       *
       * `embed` reaches an HTTP endpoint; holding a write transaction open for
       * the round-trip would block the memory table for every other agent. Keyed
       * by operation index so an UPDATE and an ADD with identical text share one
       * call, and a failure degrades that single row to a NULL vector instead of
       * aborting the batch.
       */
      const vectors = new Map<number, readonly number[]>();
      // Per-call vectoriser wins; otherwise the one configured at construction.
      const embed = input.embed ?? this.embed;
      if (embed) {
        for (let index = 0; index < validated.operations.length; index += 1) {
          const candidate = validated.operations[index]!;
          if (candidate.op !== 'ADD' && candidate.op !== 'UPDATE') continue;
          try {
            const vector = await embed(candidate.content);
            if (vector && vector.length > 0) vectors.set(index, vector);
          } catch {
            // No vector for this row; the text still lands.
          }
        }
      }

      const toVectorLiteral = (values: readonly number[]): string => '[' + values.join(',') + ']';

      for (let index = 0; index < validated.operations.length; index += 1) {
        const op = validated.operations[index]!;
        if (op.op === 'NOOP') {
          applied.noop += 1;
          continue;
        }
        const vector = vectors.get(index);
        if (op.op === 'ADD') {
          if (vector) {
            await client.query(
              `INSERT INTO memories (namespace, category, content, metadata_json, embedding, embedding_dim)
               VALUES ($1, $2, $3, $4::jsonb, $5::vector, $6)`,
              [
                input.namespace,
                op.category,
                op.content,
                metaJson,
                toVectorLiteral(vector),
                vector.length,
              ],
            );
          } else {
            await client.query(
              `INSERT INTO memories (namespace, category, content, metadata_json)
               VALUES ($1, $2, $3, $4::jsonb)`,
              [input.namespace, op.category, op.content, metaJson],
            );
          }
          applied.added += 1;
        } else if (op.op === 'UPDATE') {
          const res = vector
            ? await client.query(
                `UPDATE memories
                 SET category = $1, content = $2, embedding = $5::vector,
                     embedding_dim = $6, updated_at = NOW()
                 WHERE memory_id = $3 AND namespace = $4`,
                [
                  op.category,
                  op.content,
                  op.targetMemoryId!,
                  input.namespace,
                  toVectorLiteral(vector),
                  vector.length,
                ],
              )
            : await client.query(
                `UPDATE memories
                 SET category = $1, content = $2, updated_at = NOW()
                 WHERE memory_id = $3 AND namespace = $4`,
                [op.category, op.content, op.targetMemoryId!, input.namespace],
              );
          if ((res.rowCount ?? 0) > 0) applied.updated += 1;
        } else if (op.op === 'DELETE') {
          const res = await client.query(
            `DELETE FROM memories WHERE memory_id = $1 AND namespace = $2`,
            [op.targetMemoryId!, input.namespace],
          );
          if ((res.rowCount ?? 0) > 0) applied.deleted += 1;
        }
      }

      /*
       * Relationship edges, in the same transaction as the facts.
       *
       * Table 21 existed with no writer: `TemporalEntityEdgeService` was
       * complete and nothing ever called it, so `memory_entity_edges` stayed at
       * zero rows and the town had no way to notice that a new statement
       * contradicted an old one. The spec's rule is that a new edge for the same
       * (namespace, subject, predicate) marks the old one invalidated in the
       * same breath — otherwise retrieval returns both truths at once.
       */
      for (const edge of validated.entityEdges ?? []) {
        await client.query(
          `UPDATE memory_entity_edges
           SET invalidated_at = NOW()
           WHERE namespace = $1 AND subject_entity = $2 AND predicate = $3
             AND invalidated_at IS NULL`,
          [input.namespace, edge.subjectEntity, edge.predicate],
        );
        await client.query(
          `INSERT INTO memory_entity_edges (namespace, subject_entity, predicate, object_entity, source_ref)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            input.namespace,
            edge.subjectEntity,
            edge.predicate,
            edge.objectEntity,
            typeof input.metadata?.['sourceRef'] === 'string'
              ? String(input.metadata['sourceRef'])
              : null,
          ],
        );
        applied.edgesUpserted += 1;
      }

      await client.query('COMMIT');
      return { operations: validated.operations, applied };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release?.();
    }
  }
}
