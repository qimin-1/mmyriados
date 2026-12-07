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

export const FactExtractionResultSchema = z.object({
  operations: z.array(FactOperationSchema),
});

export type FactOperation = z.infer<typeof FactOperationSchema>;
export type FactExtractionResult = z.infer<typeof FactExtractionResultSchema>;

function stripMarkdownJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1]!.trim() : trimmed;
}

export interface ExtractAndApplyInput {
  readonly namespace: string;
  readonly conversationExcerpt: string;
  readonly existingMemories?: ReadonlyArray<{ memoryId: string; category: string; content: string }>;
  readonly metadata?: Record<string, unknown>;
}

export interface ExtractAndApplyResult {
  readonly operations: readonly FactOperation[];
  readonly applied: { added: number; updated: number; deleted: number; noop: number };
}

/**
 * Pure TypeScript + PostgreSQL NativeFactExtractor (zero mem0ai, zero SQLite).
 * Uses LlmCallPort + strict Zod validation and writes directly to table 19 `memories`.
 */
export class NativeFactExtractor {
  private readonly llm: LlmCallPort;
  private readonly pool: MemDbPool;

  constructor(options: { llm: LlmCallPort; pool: MemDbPool }) {
    this.llm = options.llm;
    this.pool = options.pool;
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
      'Extract durable facts as strict JSON matching {"operations":[{"op":"ADD|UPDATE|DELETE|NOOP","targetMemoryId":"optional-uuid","category":"string","content":"string"}]}. Return JSON only.';
    const userPrompt = [
      `Namespace: ${input.namespace}`,
      existingList ? `Existing memories:\n${existingList}` : 'Existing memories: (none)',
      `Conversation excerpt:\n${input.conversationExcerpt}`,
    ].join('\n\n');

    const llmRes = await this.llm.callStructured({ systemPrompt, userPrompt });
    const validated = this.parseResponse(llmRes.rawText);

    const applied = { added: 0, updated: 0, deleted: 0, noop: 0 };
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');
      const metaJson = JSON.stringify(input.metadata ?? {});

      for (const op of validated.operations) {
        if (op.op === 'NOOP') {
          applied.noop += 1;
          continue;
        }
        if (op.op === 'ADD') {
          await client.query(
            `INSERT INTO memories (namespace, category, content, metadata_json)
             VALUES ($1, $2, $3, $4::jsonb)`,
            [input.namespace, op.category, op.content, metaJson],
          );
          applied.added += 1;
        } else if (op.op === 'UPDATE') {
          const res = await client.query(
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
