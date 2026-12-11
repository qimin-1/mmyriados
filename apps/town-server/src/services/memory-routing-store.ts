/**
 * The worker's own note, written once per settled task.
 *
 * Not a fact: a fact answers "what is true about the town", and a worker's note answers
 * "how did I do this last time". They live in different namespaces for that reason, and
 * `mem:` is the one that gets injected as standing context.
 *
 * Idempotent per `(namespace, taskId)`: a task re-settled after a rework replaces its own
 * note instead of adding another near-identical copy, which is how `agent:worker-1`
 * reached 67 rows. The table has no unique constraint on that pair, so the check is an
 * explicit `EXISTS` rather than `ON CONFLICT`.
 */
import type { Pool } from 'pg';

export async function recordWorkerNote(
  pool: Pool,
  namespace: string,
  content: string,
  taskId: string,
  agentId: string,
): Promise<void> {
  const existing = await pool.query<{ memory_id: string }>(
    `SELECT memory_id FROM memories
      WHERE namespace = $1 AND metadata_json->>'taskId' = $2
      LIMIT 1`,
    [namespace, taskId],
  );
  if ((existing.rowCount ?? 0) > 0) {
    await pool.query(
      `UPDATE memories SET content = $2, updated_at = NOW()
        WHERE memory_id = $1`,
      [existing.rows[0]!.memory_id, content],
    );
    return;
  }

  await pool.query(
    `INSERT INTO memories (namespace, category, content, metadata_json)
     VALUES ($1, 'task_summary', $2, $3::jsonb)`,
    [
      namespace,
      content,
      JSON.stringify({ source: 'task-settlement', taskId, agentId, kind: 'worker-note' }),
    ],
  );
}
