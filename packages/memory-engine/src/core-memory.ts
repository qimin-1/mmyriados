import type { MemDbClient, MemDbPool } from './fact-extractor.js';

export const DEFAULT_CORE_MEMORY_MAX_TOKENS = 1500;

export class CoreMemoryOverflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoreMemoryOverflowError';
  }
}

export interface CoreMemoryBlock {
  readonly agentId: string;
  readonly blockLabel: string;
  readonly blockContent: string;
  readonly maxTokens: number;
}

export interface PendingCoreMemOp {
  readonly op: 'REPLACE' | 'APPEND';
  readonly blockLabel: string;
  readonly oldText?: string;
  readonly newText?: string;
  readonly textToAppend?: string;
  readonly stagedAt: string;
}

export interface MemoryEntityEdge {
  readonly edgeId: string;
  readonly namespace: string;
  readonly subjectEntity: string;
  readonly predicate: string;
  readonly objectEntity: string;
  readonly validFrom: string;
  readonly invalidatedAt: string | null;
  readonly sourceRef: string | null;
}

/**
 * Deterministic lightweight token estimator (counts CJK characters ~1 token, ASCII words/chunks ~1 token per 4 chars).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let nonCjkChars = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f)
    ) {
      cjkCount += 1;
    } else {
      nonCjkChars += 1;
    }
  }
  return cjkCount + Math.ceil(nonCjkChars / 4);
}

/**
 * Manages self-editable agent_core_memory_blocks (<=1500 tokens/block) and deferred step-end flush
 * from task_checkpoints.pending_core_mem_ops to keep Slot 1 prefix cache immutable mid-step.
 */
export class CoreMemoryService {
  private readonly pool: MemDbPool;
  private readonly defaultMaxTokens: number;

  constructor(pool: MemDbPool, defaultMaxTokens = DEFAULT_CORE_MEMORY_MAX_TOKENS) {
    this.pool = pool;
    this.defaultMaxTokens = defaultMaxTokens;
  }

  async getBlocks(agentId: string): Promise<CoreMemoryBlock[]> {
    const res = await this.pool.query(
      `SELECT agent_id, block_label, block_content, max_tokens
       FROM agent_core_memory_blocks
       WHERE agent_id = $1
       ORDER BY block_label ASC`,
      [agentId],
    );
    return res.rows.map((r) => ({
      agentId: String(r['agent_id']),
      blockLabel: String(r['block_label']),
      blockContent: String(r['block_content']),
      maxTokens: Number(r['max_tokens']),
    }));
  }

  async coreMemoryReplace(input: {
    agentId: string;
    blockLabel: string;
    oldText: string;
    newText: string;
    maxTokens?: number;
  }): Promise<CoreMemoryBlock> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const block = await this.applyReplaceTx(client, input);
      await client.query('COMMIT');
      return block;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release?.();
    }
  }

  async coreMemoryAppend(input: {
    agentId: string;
    blockLabel: string;
    textToAppend: string;
    maxTokens?: number;
  }): Promise<CoreMemoryBlock> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const block = await this.applyAppendTx(client, input);
      await client.query('COMMIT');
      return block;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release?.();
    }
  }

  /**
   * Stages a core memory edit into task_checkpoints.pending_core_mem_ops so Slot 1 stays frozen mid-step.
   */
  async stagePendingOp(taskId: string, op: Omit<PendingCoreMemOp, 'stagedAt'>): Promise<PendingCoreMemOp> {
    const entry: PendingCoreMemOp = { ...op, stagedAt: new Date().toISOString() };
    await this.pool.query(
      `UPDATE task_checkpoints
       SET pending_core_mem_ops = COALESCE(pending_core_mem_ops, '[]'::jsonb) || $2::jsonb,
           updated_at = NOW()
       WHERE task_id = $1`,
      [taskId, JSON.stringify([entry])],
    );
    return entry;
  }

  /**
   * Flushes all staged task_checkpoints.pending_core_mem_ops into agent_core_memory_blocks after step ends.
   *
   * Each op is applied in its own transaction, and one that fails is dropped
   * rather than rolled back with the rest. The stage used to apply the whole
   * batch in one transaction, so a single op that overflowed the block cap threw
   * away every memory the task had staged — including the ones that were fine.
   * An overflow is a property of that one op (`oldText` no longer present, or the
   * text grew past 1500 tokens), so it should cost that op, not the batch.
   *
   * Individual failures come back as `failed` so the caller can report them.
   */
  async flushPendingOps(
    taskId: string,
    agentId: string,
  ): Promise<{ flushedCount: number; blocks: CoreMemoryBlock[]; failed: string[] }> {
    const claimed = await this.claimPendingOps(taskId);
    if (claimed.length === 0) return { flushedCount: 0, blocks: [], failed: [] };

    const updatedMap = new Map<string, CoreMemoryBlock>();
    const failed: string[] = [];

    for (const op of claimed) {
      try {
        const block =
          op.op === 'REPLACE'
            ? await this.coreMemoryReplace({
                agentId,
                blockLabel: op.blockLabel,
                oldText: op.oldText ?? '',
                newText: op.newText ?? '',
              })
            : await this.coreMemoryAppend({
                agentId,
                blockLabel: op.blockLabel,
                textToAppend: op.textToAppend ?? '',
              });
        updatedMap.set(block.blockLabel, block);
      } catch (err) {
        failed.push(op.blockLabel + ': ' + (err instanceof Error ? err.message : 'failed'));
      }
    }

    return { flushedCount: updatedMap.size, blocks: Array.from(updatedMap.values()), failed };
  }

  /**
   * Reads and clears the staged ops in one statement so a concurrent flush cannot
   * replay them.
   *
   * The read has to happen in a CTE. `UPDATE ... SET x = '[]' RETURNING x`
   * returns the *new* value, so a single-statement claim written that way reads
   * back the empty array it just wrote. Both CTE branches see the same snapshot,
   * so `before` holds the ops that the `cleared` branch is removing.
   */
  private async claimPendingOps(taskId: string): Promise<PendingCoreMemOp[]> {
    const res = await this.pool.query(
      `WITH before AS (
         SELECT pending_core_mem_ops FROM task_checkpoints WHERE task_id = $1 FOR UPDATE
       ), cleared AS (
         UPDATE task_checkpoints
         SET pending_core_mem_ops = '[]'::jsonb, updated_at = NOW()
         WHERE task_id = $1
       )
       SELECT pending_core_mem_ops FROM before`,
      [taskId],
    );
    const raw = res.rows[0]?.['pending_core_mem_ops'];
    return Array.isArray(raw) ? (raw as PendingCoreMemOp[]) : [];
  }

  /** Applies a whole staged batch in one transaction. Kept for callers that need batch atomicity. */
  async flushPendingOpsAtomic(
    taskId: string,
    agentId: string,
  ): Promise<{ flushedCount: number; blocks: CoreMemoryBlock[] }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const cpRes = await client.query(
        `SELECT pending_core_mem_ops FROM task_checkpoints WHERE task_id = $1 FOR UPDATE`,
        [taskId],
      );
      if (cpRes.rows.length === 0) {
        await client.query('COMMIT');
        return { flushedCount: 0, blocks: [] };
      }

      const rawOps = cpRes.rows[0]!['pending_core_mem_ops'];
      const ops = Array.isArray(rawOps) ? (rawOps as PendingCoreMemOp[]) : [];
      const updatedMap = new Map<string, CoreMemoryBlock>();

      for (const op of ops) {
        if (op.op === 'REPLACE') {
          const b = await this.applyReplaceTx(client, {
            agentId,
            blockLabel: op.blockLabel,
            oldText: op.oldText ?? '',
            newText: op.newText ?? '',
          });
          updatedMap.set(b.blockLabel, b);
        } else if (op.op === 'APPEND') {
          const b = await this.applyAppendTx(client, {
            agentId,
            blockLabel: op.blockLabel,
            textToAppend: op.textToAppend ?? '',
          });
          updatedMap.set(b.blockLabel, b);
        }
      }

      await client.query(
        `UPDATE task_checkpoints
         SET pending_core_mem_ops = '[]'::jsonb, updated_at = NOW()
         WHERE task_id = $1`,
        [taskId],
      );

      await client.query('COMMIT');
      return { flushedCount: ops.length, blocks: Array.from(updatedMap.values()) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release?.();
    }
  }

  private async applyReplaceTx(
    client: MemDbClient,
    input: { agentId: string; blockLabel: string; oldText: string; newText: string; maxTokens?: number },
  ): Promise<CoreMemoryBlock> {
    const res = await client.query(
      `SELECT block_content, max_tokens FROM agent_core_memory_blocks
       WHERE agent_id = $1 AND block_label = $2 FOR UPDATE`,
      [input.agentId, input.blockLabel],
    );
    const existing = res.rows[0]?.['block_content'] ? String(res.rows[0]['block_content']) : '';
    const cap = Number(res.rows[0]?.['max_tokens'] ?? input.maxTokens ?? this.defaultMaxTokens);

    let nextContent: string;
    if (input.oldText.length === 0) {
      nextContent = input.newText;
    } else if (existing.includes(input.oldText)) {
      nextContent = existing.replace(input.oldText, input.newText);
    } else {
      throw new Error(`oldText not found in core memory block "${input.blockLabel}"`);
    }

    const tokens = estimateTokens(nextContent);
    if (tokens > cap) {
      throw new CoreMemoryOverflowError(
        `Core memory block "${input.blockLabel}" exceeds cap (${tokens} > ${cap} tokens)`,
      );
    }

    await client.query(
      `INSERT INTO agent_core_memory_blocks (agent_id, block_label, block_content, max_tokens, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (agent_id, block_label) DO UPDATE SET
         block_content = EXCLUDED.block_content,
         updated_at = NOW()`,
      [input.agentId, input.blockLabel, nextContent, cap],
    );

    return {
      agentId: input.agentId,
      blockLabel: input.blockLabel,
      blockContent: nextContent,
      maxTokens: cap,
    };
  }

  private async applyAppendTx(
    client: MemDbClient,
    input: { agentId: string; blockLabel: string; textToAppend: string; maxTokens?: number },
  ): Promise<CoreMemoryBlock> {
    const res = await client.query(
      `SELECT block_content, max_tokens FROM agent_core_memory_blocks
       WHERE agent_id = $1 AND block_label = $2 FOR UPDATE`,
      [input.agentId, input.blockLabel],
    );
    const existing = res.rows[0]?.['block_content'] ? String(res.rows[0]['block_content']) : '';
    const cap = Number(res.rows[0]?.['max_tokens'] ?? input.maxTokens ?? this.defaultMaxTokens);

    const nextContent = existing.length > 0 ? `${existing}\n${input.textToAppend}` : input.textToAppend;
    const tokens = estimateTokens(nextContent);
    if (tokens > cap) {
      throw new CoreMemoryOverflowError(
        `Core memory block "${input.blockLabel}" exceeds cap (${tokens} > ${cap} tokens)`,
      );
    }

    await client.query(
      `INSERT INTO agent_core_memory_blocks (agent_id, block_label, block_content, max_tokens, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (agent_id, block_label) DO UPDATE SET
         block_content = EXCLUDED.block_content,
         updated_at = NOW()`,
      [input.agentId, input.blockLabel, nextContent, cap],
    );

    return {
      agentId: input.agentId,
      blockLabel: input.blockLabel,
      blockContent: nextContent,
      maxTokens: cap,
    };
  }
}

/**
 * Bi-temporal entity relationship edges (table 21 `memory_entity_edges`):
 * inserting a new edge atomically invalidates prior active edges for (namespace, subject, predicate).
 */
export class TemporalEntityEdgeService {
  private readonly pool: MemDbPool;

  constructor(pool: MemDbPool) {
    this.pool = pool;
  }

  async upsertEdge(input: {
    namespace: string;
    subjectEntity: string;
    predicate: string;
    objectEntity: string;
    sourceRef?: string;
  }): Promise<MemoryEntityEdge> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE memory_entity_edges
         SET invalidated_at = NOW()
         WHERE namespace = $1 AND subject_entity = $2 AND predicate = $3 AND invalidated_at IS NULL`,
        [input.namespace, input.subjectEntity, input.predicate],
      );

      const insRes = await client.query(
        `INSERT INTO memory_entity_edges (namespace, subject_entity, predicate, object_entity, source_ref)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING edge_id, namespace, subject_entity, predicate, object_entity, valid_from, invalidated_at, source_ref`,
        [
          input.namespace,
          input.subjectEntity,
          input.predicate,
          input.objectEntity,
          input.sourceRef ?? null,
        ],
      );
      await client.query('COMMIT');
      const r = insRes.rows[0]!;
      return {
        edgeId: String(r['edge_id']),
        namespace: String(r['namespace']),
        subjectEntity: String(r['subject_entity']),
        predicate: String(r['predicate']),
        objectEntity: String(r['object_entity']),
        validFrom: new Date(String(r['valid_from'])).toISOString(),
        invalidatedAt: r['invalidated_at'] ? new Date(String(r['invalidated_at'])).toISOString() : null,
        sourceRef: r['source_ref'] ? String(r['source_ref']) : null,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release?.();
    }
  }

  async getActiveEdges(namespace: string, subjectEntity?: string): Promise<MemoryEntityEdge[]> {
    const sql = subjectEntity
      ? `SELECT edge_id, namespace, subject_entity, predicate, object_entity, valid_from, invalidated_at, source_ref
         FROM memory_entity_edges
         WHERE namespace = $1 AND subject_entity = $2 AND invalidated_at IS NULL
         ORDER BY valid_from DESC`
      : `SELECT edge_id, namespace, subject_entity, predicate, object_entity, valid_from, invalidated_at, source_ref
         FROM memory_entity_edges
         WHERE namespace = $1 AND invalidated_at IS NULL
         ORDER BY valid_from DESC`;
    const params = subjectEntity ? [namespace, subjectEntity] : [namespace];
    const res = await this.pool.query(sql, params);
    return res.rows.map((r) => ({
      edgeId: String(r['edge_id']),
      namespace: String(r['namespace']),
      subjectEntity: String(r['subject_entity']),
      predicate: String(r['predicate']),
      objectEntity: String(r['object_entity']),
      validFrom: new Date(String(r['valid_from'])).toISOString(),
      invalidatedAt: null,
      sourceRef: r['source_ref'] ? String(r['source_ref']) : null,
    }));
  }
}
