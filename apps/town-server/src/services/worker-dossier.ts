/**
 * RW-6 — a worker's settlement never touched its own dossier.
 *
 * `archive_dossier_nodes` sat at 18 rows from 9 December: the third-level specialty volume —
 * the thing that is supposed to accumulate what a worker has learned — was never written by
 * the settlement path. `recordWorkerNote` covers the *content* in `memories`; this is the tree
 * entry that makes the worker findable in the archive at all.
 *
 * Idempotent by (hierarchy_path, subject_ref_id) through an explicit lookup: the table has no
 * unique constraint on the path, so `ON CONFLICT` is not available and a read-then-write is the
 * honest way to say "one volume per worker".
 */
import type { Pool } from 'pg';

export interface WorkerDossierInput {
  readonly agentId: string;
  readonly zoneId: string;
  readonly taskTitle: string;
  readonly replyText: string;
}

/** The path a worker's specialty volume lives at. */
export function workerDossierPath(zoneId: string, agentId: string): string {
  return `ministry:workforce/${zoneId}/agent:${agentId}`;
}

/**
 * Creates or updates the worker's specialty volume.
 *
 * The summary is the latest settlement, not an accumulation: a volume states what this worker
 * does now, and the per-task history already lives in `memories`. Latest-wins is what keeps the
 * node readable a month later.
 */
export async function upsertWorkerDossier(pool: Pool, input: WorkerDossierInput): Promise<void> {
  const hierarchyPath = workerDossierPath(input.zoneId, input.agentId);
  const summary =
    `最近一次任务：${input.taskTitle}`.slice(0, 200) + '\n' + input.replyText.trim().slice(0, 600);
  const title = `工人专长：${input.agentId}`.slice(0, 120);

  const existing = await pool.query<{ dossier_id: string }>(
    `SELECT dossier_id FROM archive_dossier_nodes
      WHERE hierarchy_path = $1 AND subject_ref_id = $2
      LIMIT 1`,
    [hierarchyPath, input.agentId],
  );

  const found = existing.rows[0];
  if (found) {
    await pool.query(
      `UPDATE archive_dossier_nodes
          SET executive_summary = $2, title = $3, updated_at = NOW()
        WHERE dossier_id = $1`,
      [found.dossier_id, summary, title],
    );
    return;
  }

  /*
   * The lookup above is still a read-then-write; the unique index from migration
   * 0004 plus ON CONFLICT makes the race safe instead of duplicating the volume.
   */
  await pool.query(
    `INSERT INTO archive_dossier_nodes
       (hierarchy_path, level_depth, dossier_type, subject_ref_id, title, executive_summary,
        linked_event_ids)
     VALUES ($1, 3, 'WORKER_SPECIALTY', $2, $3, $4, ARRAY[]::bigint[])
     ON CONFLICT (hierarchy_path) WHERE hierarchy_path IS NOT NULL
     DO UPDATE SET
       executive_summary = EXCLUDED.executive_summary,
       title = EXCLUDED.title,
       updated_at = NOW()`,
    [hierarchyPath, input.agentId, title, summary],
  );
}
