/**
 * Chain #4: un-binding agents from a model that is being disabled or deleted.
 *
 * Deleting a model row already nulls `preferred_model_id` through the foreign key,
 * but nothing told anyone it happened, and *disabling* a model (a plain UPDATE of
 * `enabled`) left every bound agent pointing at a model the router will not pick.
 * The agent then failed on its next wake instead of falling back to its routing
 * tag, which is exactly the silent failure this fixes.
 *
 * On top of clearing the bindings, an alert is broadcast naming each affected
 * agent and the routing tag it now falls back to.
 */
import type { Pool } from 'pg';

export interface FallbackHub {
  publishAlert(kind: string, frame: Record<string, unknown>): void;
}

export interface ModelBinding {
  readonly agentId: string;
  readonly routingTag: string;
}

export interface FallbackOutcome {
  readonly modelId: string;
  readonly clearedBindings: readonly ModelBinding[];
  /** Routing tags the affected agents now resolve through. */
  readonly fallbackTags: readonly string[];
}

/**
 * Lists the agents currently bound to one model, with their routing tags.
 */
export async function listModelBindings(pool: Pool, modelId: string): Promise<ModelBinding[]> {
  const res = await pool.query<{ agent_id: string; routing_tag: string }>(
    `SELECT agent_id, routing_tag FROM agents
      WHERE preferred_model_id = $1
      ORDER BY agent_id ASC`,
    [modelId],
  );
  return res.rows.map((row) => ({ agentId: row.agent_id, routingTag: row.routing_tag }));
}

/**
 * Clears every binding to a model and reports who fell back where.
 *
 * Must be called *before* the model is disabled or deleted, so the alert carries
 * a real list rather than an empty one. The UPDATE is deliberately scoped to the
 * one model: a broader statement would clear unrelated bindings.
 */
export async function clearModelBindings(
  pool: Pool,
  hub: FallbackHub,
  modelId: string,
  reason: 'MODEL_DISABLED' | 'MODEL_DELETED',
): Promise<FallbackOutcome> {
  const bindings = await listModelBindings(pool, modelId);
  if (bindings.length === 0) {
    return { modelId, clearedBindings: [], fallbackTags: [] };
  }

  await pool.query(
    `UPDATE agents SET preferred_model_id = NULL WHERE preferred_model_id = $1`,
    [modelId],
  );

  const fallbackTags = [...new Set(bindings.map((binding) => binding.routingTag))];
  hub.publishAlert('MODEL_FALLBACK_WARNING', {
    modelId,
    reason,
    affectedAgents: bindings.map((binding) => binding.agentId),
    fallbackTags,
    message:
      '模型 ' + modelId + ' 已' + (reason === 'MODEL_DELETED' ? '删除' : '停用') +
      '，' + bindings.length + ' 名员工已回退至默认路由池 ' + fallbackTags.join(', '),
  });

  return { modelId, clearedBindings: bindings, fallbackTags };
}
