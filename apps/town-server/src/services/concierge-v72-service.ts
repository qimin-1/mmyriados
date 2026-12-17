/**
 * V7.2 D76 `life_occurrences` synchronization and real concierge item actions.
 */
import crypto from 'node:crypto';
import type { Pool } from 'pg';

export async function syncOccurrenceForItem(
  pool: Pool,
  item: {
    readonly item_id?: string;
    readonly itemId?: string;
    readonly next_due_at?: string | Date | null;
    readonly nextDueAt?: string | Date | null;
    readonly version?: number | string | null;
    readonly status?: string;
    readonly source_refs?: unknown;
    readonly linked_task_id?: string | null;
  },
): Promise<Record<string, unknown> | null> {
  if (typeof pool?.query !== 'function') return null;
  const itemId = item.item_id ?? item.itemId;
  if (!itemId) return null;
  const rawDue = item.next_due_at ?? item.nextDueAt;
  const due = rawDue ? new Date(rawDue) : new Date();
  const plannedDate = Number.isFinite(due.getTime()) ? due.toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
  const ver = Math.max(1, Number(item.version ?? 1));
  const state = item.status === 'DONE' ? 'DONE' : item.status === 'CANCELLED' ? 'CANCELLED' : 'OPEN';
  const res = await pool.query<Record<string, unknown>>(
    `INSERT INTO life_occurrences (item_id, planned_date, schedule_version, state, source_refs, task_id)
     VALUES ($1::uuid, $2::date, $3, $4, $5::jsonb, $6::uuid)
     ON CONFLICT (item_id, planned_date, schedule_version)
     DO UPDATE SET state = EXCLUDED.state,
                   task_id = COALESCE(EXCLUDED.task_id, life_occurrences.task_id)
     RETURNING *`,
    [itemId, plannedDate, ver, state, JSON.stringify(item.source_refs ?? []), item.linked_task_id ?? null],
  );
  return res.rows[0] ?? null;
}

export async function executeConciergeAction(
  pool: Pool,
  id: string,
  action: 'merge' | 'split' | 'snooze' | 'done' | 'restore' | 'stop-series' | 'dismiss' | 'delegate',
  body: Record<string, unknown>,
  options: {
    readonly enqueueDispatch?: (input: {
      readonly taskId: string;
      readonly agentId: string;
      readonly itemId: string;
    }) => Promise<unknown>;
  } = {},
): Promise<{ statusCode: number; payload: Record<string, unknown> }> {
  const existing = await pool.query<Record<string, unknown>>(
    `SELECT * FROM life_concierge_items WHERE item_id = $1::uuid LIMIT 1`,
    [id],
  );
  const item = existing.rows[0];
  if (!item) return { statusCode: 404, payload: { error: 'NOT_FOUND' } };

  if (action === 'merge') {
    const targetRef = typeof body['targetRef'] === 'string' ? body['targetRef'].trim() : '';
    if (!targetRef) return { statusCode: 400, payload: { error: 'TARGET_REQUIRED' } };
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE life_concierge_items
          SET status = 'ARCHIVED',
              notes_json = COALESCE(notes_json, '{}'::jsonb) || $2::jsonb,
              version = COALESCE(version, 1) + 1,
              updated_at = NOW()
        WHERE item_id = $1::uuid RETURNING *`,
      [id, JSON.stringify({ mergedInto: targetRef, reason: body['reason'] ?? 'manual_merge' })],
    );
    await pool.query(`UPDATE life_occurrences SET state = 'MERGED' WHERE item_id = $1::uuid AND state = 'OPEN'`, [id]).catch(() => undefined);
    return { statusCode: 200, payload: { item: upd.rows[0], action } };
  }

  if (action === 'split') {
    const splitTitle = typeof body['title'] === 'string' && body['title'].trim()
      ? body['title'].trim()
      : `${String(item['title'])} · 拆分项`;
    const newId = crypto.randomUUID();
    const fp = `split:${id}:${newId.slice(0, 8)}`;
    const ins = await pool.query<Record<string, unknown>>(
      `INSERT INTO life_concierge_items
         (item_id, category, dedup_fingerprint, title, calendar_type, next_due_at, status, notes_json)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, 'OPEN', $7::jsonb)
       RETURNING *`,
      [
        newId,
        String(item['category'] ?? 'ERRAND'),
        fp,
        splitTitle,
        String(item['calendar_type'] ?? 'GREGORIAN'),
        item['next_due_at'] ?? new Date(Date.now() + 86_400_000).toISOString(),
        JSON.stringify({ splitFrom: id }),
      ],
    );
    const created = ins.rows[0]!;
    await syncOccurrenceForItem(pool, created as never).catch(() => undefined);
    return { statusCode: 201, payload: { item: created, parentId: id, action } };
  }

  if (action === 'snooze') {
    const runAt = typeof body['runAt'] === 'string' && body['runAt'].trim()
      ? new Date(body['runAt']).toISOString()
      : new Date(Date.now() + 86_400_000).toISOString();
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE life_concierge_items
          SET next_due_at = $2::timestamptz,
              last_reminded_at = NOW(),
              version = COALESCE(version, 1) + 1,
              updated_at = NOW()
        WHERE item_id = $1::uuid RETURNING *`,
      [id, runAt],
    );
    await syncOccurrenceForItem(pool, upd.rows[0] as never).catch(() => undefined);
    return { statusCode: 200, payload: { item: upd.rows[0], action, snoozedTo: runAt } };
  }

  if (action === 'delegate') {
    const agentId = typeof body['agentId'] === 'string' && body['agentId'].trim() ? body['agentId'].trim() : 'mayor';
    const taskId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO tasks (task_id, target_zone_id, assigned_agent_id, title, objective_spec, priority, status)
       VALUES ($1::uuid, 'zone.citadel', $2, $3, $4::jsonb, 60, 'QUEUED')`,
      [
        taskId,
        agentId,
        `礼宾委派：${String(item['title'])}`,
        JSON.stringify({
          kind: 'CONCIERGE_DELEGATE',
          objective: `完成礼宾事项：${String(item['title'])}`,
          conciergeItemId: id,
        }),
      ],
    );
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE life_concierge_items
          SET linked_task_id = $2::uuid,
              status = 'DELEGATED',
              version = COALESCE(version, 1) + 1,
              updated_at = NOW()
        WHERE item_id = $1::uuid RETURNING *`,
      [id, taskId],
    );
    await syncOccurrenceForItem(pool, upd.rows[0] as never).catch(() => undefined);
    /*
     * A row in QUEUED is inert: the executor only runs tasks whose TASK_DISPATCH
     * event exists. Without this enqueue the delegated errand sat until the
     * 2-minute QUEUED sweep noticed it (or forever, before that sweep existed).
     */
    await options.enqueueDispatch?.({ taskId, agentId, itemId: id }).catch(() => undefined);
    return { statusCode: 200, payload: { item: upd.rows[0], taskId, agentId, action } };
  }

  const nextStatus =
    action === 'done'
      ? 'DONE'
      : action === 'restore'
        ? 'OPEN'
        : action === 'stop-series'
          ? 'SERIES_STOPPED'
          : 'DISMISSED';
  const upd = await pool.query<Record<string, unknown>>(
    `UPDATE life_concierge_items
        SET status = $2,
            recurrence_rule = CASE WHEN $3::text = 'stop-series' THEN 'ONCE' ELSE recurrence_rule END,
            version = COALESCE(version, 1) + 1,
            updated_at = NOW()
      WHERE item_id = $1::uuid RETURNING *`,
    [id, nextStatus, action],
  );
  await pool
    .query(
      `UPDATE life_occurrences
          SET state = $2,
              finished_at = CASE WHEN $2 IN ('DONE', 'CANCELLED') THEN NOW() ELSE NULL END
        WHERE item_id = $1::uuid AND state = 'OPEN'`,
      [id, nextStatus === 'DONE' ? 'DONE' : nextStatus === 'OPEN' ? 'OPEN' : 'CANCELLED'],
    )
    .catch(() => undefined);
  return { statusCode: 200, payload: { item: upd.rows[0], action } };
}
