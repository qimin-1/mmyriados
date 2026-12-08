import type {
  ModelKind,
  ProtocolType,
  ThinkingCapability,
  ThinkingGear,
} from '@ai-town/shared-types';
import type { Pool } from 'pg';
import type {
  ChatMessage,
  EndpointCreateInput,
  EndpointRecord,
  EndpointUpdateInput,
  ModelCreateInput,
  ModelRecord,
  ModelUpdateInput,
  UpstreamModelInfo,
} from './types.js';
import { normalizeEndpointBaseUrl } from './normalize-base-url.js';

export function mapEndpointRow(row: Record<string, unknown>): EndpointRecord {
  return {
    endpoint_id: String(row.endpoint_id),
    display_name: String(row.display_name),
    protocol_type: String(row.protocol_type) as ProtocolType,
    base_url: String(row.base_url),
    api_key_vault_ref: String(row.api_key_vault_ref),
    available_models_cache: Array.isArray(row.available_models_cache)
      ? (row.available_models_cache as UpstreamModelInfo[])
      : [],
    max_concurrency: Number(row.max_concurrency),
    stagger_jitter_ms: Number(row.stagger_jitter_ms),
    daily_virtual_quota: Number(row.daily_virtual_quota),
    cooldown_until: row.cooldown_until ? new Date(String(row.cooldown_until)) : null,
    enabled: Boolean(row.enabled),
    config_version: Number(row.config_version),
    updated_at:
      row.updated_at instanceof Date ? row.updated_at : new Date(String(row.updated_at)),
  };
}

export function mapModelRow(row: Record<string, unknown>): ModelRecord {
  return {
    model_id: String(row.model_id),
    endpoint_id: String(row.endpoint_id),
    model_name: String(row.model_name),
    model_kind: String(row.model_kind) as ModelKind,
    embedding_dim: row.embedding_dim != null ? Number(row.embedding_dim) : null,
    routing_tags: Array.isArray(row.routing_tags) ? (row.routing_tags as string[]) : [],
    priority_weight: Number(row.priority_weight),
    thinking_capability: String(row.thinking_capability) as ThinkingCapability,
    supported_thinking_gears: Array.isArray(row.supported_thinking_gears)
      ? (row.supported_thinking_gears as ThinkingGear[])
      : ['off', 'low', 'medium', 'high', 'max'],
    preserve_reasoning_field: Boolean(row.preserve_reasoning_field),
    supports_tool_calling: Boolean(row.supports_tool_calling),
    physical_context_limit: Number(row.physical_context_limit),
    override_thinking_level:
      row.override_thinking_level != null
        ? (String(row.override_thinking_level) as ThinkingGear)
        : null,
    override_context_window:
      row.override_context_window != null ? Number(row.override_context_window) : null,
    last_latency_ms: row.last_latency_ms != null ? Number(row.last_latency_ms) : null,
    last_tokens_per_sec:
      row.last_tokens_per_sec != null ? Number(row.last_tokens_per_sec) : null,
    enabled: Boolean(row.enabled),
    updated_at:
      row.updated_at instanceof Date ? row.updated_at : new Date(String(row.updated_at)),
  };
}

export class ModelRouterStore {
  constructor(private readonly pool: Pool) {}

  async createEndpoint(input: EndpointCreateInput): Promise<EndpointRecord> {
    const res = await this.pool.query(
      `INSERT INTO api_endpoints (
         endpoint_id, display_name, protocol_type, base_url, api_key_vault_ref,
         max_concurrency, stagger_jitter_ms, daily_virtual_quota, enabled
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        input.endpoint_id,
        input.display_name,
        input.protocol_type,
        normalizeEndpointBaseUrl(input.base_url),
        input.api_key_vault_ref,
        input.max_concurrency ?? 5,
        input.stagger_jitter_ms ?? 1000,
        input.daily_virtual_quota ?? 5_000_000,
        input.enabled ?? true,
      ],
    );
    return mapEndpointRow(res.rows[0] as Record<string, unknown>);
  }

  async getEndpoint(endpointId: string): Promise<EndpointRecord | null> {
    const res = await this.pool.query(`SELECT * FROM api_endpoints WHERE endpoint_id = $1`, [
      endpointId,
    ]);
    return res.rows[0] ? mapEndpointRow(res.rows[0] as Record<string, unknown>) : null;
  }

  async listEndpoints(onlyEnabled = false): Promise<EndpointRecord[]> {
    const sql = onlyEnabled
      ? `SELECT * FROM api_endpoints WHERE enabled = TRUE ORDER BY endpoint_id ASC`
      : `SELECT * FROM api_endpoints ORDER BY endpoint_id ASC`;
    const res = await this.pool.query(sql);
    return res.rows.map((r) => mapEndpointRow(r as Record<string, unknown>));
  }

  async updateEndpoint(
    endpointId: string,
    patch: EndpointUpdateInput,
  ): Promise<EndpointRecord | null> {
    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (col: string, val: unknown) => {
      values.push(val);
      sets.push(`${col} = $${values.length}`);
    };
    if (patch.display_name !== undefined) push('display_name', patch.display_name);
    if (patch.protocol_type !== undefined) push('protocol_type', patch.protocol_type);
    if (patch.base_url !== undefined) push('base_url', normalizeEndpointBaseUrl(patch.base_url));
    if (patch.api_key_vault_ref !== undefined) push('api_key_vault_ref', patch.api_key_vault_ref);
    if (patch.max_concurrency !== undefined) push('max_concurrency', patch.max_concurrency);
    if (patch.stagger_jitter_ms !== undefined) push('stagger_jitter_ms', patch.stagger_jitter_ms);
    if (patch.daily_virtual_quota !== undefined) push('daily_virtual_quota', patch.daily_virtual_quota);
    if (patch.cooldown_until !== undefined) push('cooldown_until', patch.cooldown_until);
    if (patch.enabled !== undefined) push('enabled', patch.enabled);
    if (sets.length === 0) return this.getEndpoint(endpointId);

    sets.push(`config_version = config_version + 1`, `updated_at = NOW()`);
    values.push(endpointId);
    const res = await this.pool.query(
      `UPDATE api_endpoints SET ${sets.join(', ')} WHERE endpoint_id = $${values.length} RETURNING *`,
      values,
    );
    return res.rows[0] ? mapEndpointRow(res.rows[0] as Record<string, unknown>) : null;
  }

  async deleteEndpoint(endpointId: string): Promise<boolean> {
    const res = await this.pool.query(`DELETE FROM api_endpoints WHERE endpoint_id = $1`, [
      endpointId,
    ]);
    return (res.rowCount ?? 0) > 0;
  }

  async updateModelsCache(
    endpointId: string,
    models: readonly UpstreamModelInfo[],
  ): Promise<void> {
    await this.pool.query(
      `UPDATE api_endpoints
       SET available_models_cache = $1::jsonb, updated_at = NOW()
       WHERE endpoint_id = $2`,
      [JSON.stringify(models), endpointId],
    );
  }

  async setEndpointCooldown(endpointId: string, cooldownUntil: Date | null): Promise<void> {
    await this.pool.query(
      `UPDATE api_endpoints SET cooldown_until = $1, updated_at = NOW() WHERE endpoint_id = $2`,
      [cooldownUntil, endpointId],
    );
  }

  async createModel(input: ModelCreateInput): Promise<ModelRecord> {
    const res = await this.pool.query(
      `INSERT INTO api_models (
         model_id, endpoint_id, model_name, model_kind, embedding_dim,
         routing_tags, priority_weight, thinking_capability, supported_thinking_gears,
         preserve_reasoning_field, supports_tool_calling, physical_context_limit,
         override_thinking_level, override_context_window, enabled
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING *`,
      [
        input.model_id,
        input.endpoint_id,
        input.model_name,
        input.model_kind ?? 'CHAT',
        input.embedding_dim ?? null,
        input.routing_tags ?? ['tier:workhorse'],
        input.priority_weight ?? 100,
        input.thinking_capability ?? 'AUTO_DETECT',
        input.supported_thinking_gears ?? ['off', 'low', 'medium', 'high', 'max'],
        input.preserve_reasoning_field ?? true,
        input.supports_tool_calling ?? true,
        input.physical_context_limit ?? 128_000,
        input.override_thinking_level ?? null,
        input.override_context_window ?? null,
        input.enabled ?? true,
      ],
    );
    return mapModelRow(res.rows[0] as Record<string, unknown>);
  }

  async getModel(modelId: string): Promise<ModelRecord | null> {
    const res = await this.pool.query(`SELECT * FROM api_models WHERE model_id = $1`, [modelId]);
    return res.rows[0] ? mapModelRow(res.rows[0] as Record<string, unknown>) : null;
  }

  async listModels(filter?: {
    endpointId?: string;
    modelKind?: ModelKind;
    routingTag?: string;
    onlyEnabled?: boolean;
  }): Promise<ModelRecord[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filter?.endpointId) {
      values.push(filter.endpointId);
      where.push(`endpoint_id = $${values.length}`);
    }
    if (filter?.modelKind) {
      values.push(filter.modelKind);
      where.push(`model_kind = $${values.length}`);
    }
    if (filter?.routingTag) {
      values.push(filter.routingTag);
      where.push(`$${values.length} = ANY(routing_tags)`);
    }
    if (filter?.onlyEnabled) {
      where.push(`enabled = TRUE`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM api_models ${whereSql} ORDER BY priority_weight DESC, last_latency_ms ASC NULLS LAST, model_id ASC`,
      values,
    );
    return res.rows.map((r) => mapModelRow(r as Record<string, unknown>));
  }

  async updateModel(modelId: string, patch: ModelUpdateInput): Promise<ModelRecord | null> {
    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (col: string, val: unknown) => {
      values.push(val);
      sets.push(`${col} = $${values.length}`);
    };
    if (patch.model_name !== undefined) push('model_name', patch.model_name);
    if (patch.model_kind !== undefined) push('model_kind', patch.model_kind);
    if (patch.embedding_dim !== undefined) push('embedding_dim', patch.embedding_dim);
    if (patch.routing_tags !== undefined) push('routing_tags', patch.routing_tags);
    if (patch.priority_weight !== undefined) push('priority_weight', patch.priority_weight);
    if (patch.thinking_capability !== undefined) push('thinking_capability', patch.thinking_capability);
    if (patch.supported_thinking_gears !== undefined) {
      push('supported_thinking_gears', patch.supported_thinking_gears);
    }
    if (patch.preserve_reasoning_field !== undefined) {
      push('preserve_reasoning_field', patch.preserve_reasoning_field);
    }
    if (patch.supports_tool_calling !== undefined) {
      push('supports_tool_calling', patch.supports_tool_calling);
    }
    if (patch.physical_context_limit !== undefined) {
      push('physical_context_limit', patch.physical_context_limit);
    }
    if (patch.override_thinking_level !== undefined) {
      push('override_thinking_level', patch.override_thinking_level);
    }
    if (patch.override_context_window !== undefined) {
      push('override_context_window', patch.override_context_window);
    }
    if (patch.enabled !== undefined) push('enabled', patch.enabled);
    if (sets.length === 0) return this.getModel(modelId);
    sets.push(`updated_at = NOW()`);
    values.push(modelId);
    const res = await this.pool.query(
      `UPDATE api_models SET ${sets.join(', ')} WHERE model_id = $${values.length} RETURNING *`,
      values,
    );
    return res.rows[0] ? mapModelRow(res.rows[0] as Record<string, unknown>) : null;
  }

  async deleteModel(modelId: string): Promise<boolean> {
    const res = await this.pool.query(`DELETE FROM api_models WHERE model_id = $1`, [modelId]);
    return (res.rowCount ?? 0) > 0;
  }

  async recordProbeMetrics(params: {
    modelId: string;
    latencyMs: number;
    tokensPerSec: number | null;
    supportsToolCalling?: boolean;
  }): Promise<void> {
    // The columns bound what may be written: last_tokens_per_sec is NUMERIC(6,2)
    // (max 9999.99) and last_latency_ms is INT. A very fast, very short reply
    // produces a throughput no schema can hold, so clamp instead of throwing.
    const latency = Number.isFinite(params.latencyMs)
      ? Math.min(2_147_483_647, Math.max(0, Math.round(params.latencyMs)))
      : null;
    const tokensPerSec =
      params.tokensPerSec === null || !Number.isFinite(params.tokensPerSec)
        ? null
        : Math.min(9999.99, Math.max(0, Math.round(params.tokensPerSec * 100) / 100));

    if (params.supportsToolCalling !== undefined) {
      await this.pool.query(
        `UPDATE api_models
         SET last_latency_ms = $1, last_tokens_per_sec = $2, supports_tool_calling = $3, updated_at = NOW()
         WHERE model_id = $4`,
        [latency, tokensPerSec, params.supportsToolCalling, params.modelId],
      );
      return;
    }
    await this.pool.query(
      `UPDATE api_models
       SET last_latency_ms = $1, last_tokens_per_sec = $2, updated_at = NOW()
       WHERE model_id = $3`,
      [latency, tokensPerSec, params.modelId],
    );
  }
}

export function estimateMessageTokens(msg: ChatMessage): number {
  const textLen = (msg.content?.length ?? 0) + (msg.reasoning_content?.length ?? 0);
  const toolLen = msg.tool_calls ? JSON.stringify(msg.tool_calls).length : 0;
  return Math.ceil((textLen + toolLen) / 3.5) + 8;
}

/**
 * Clamps outgoing messages and maxTokens to the model's physical_context_limit.
 */
export function clampToPhysicalContextWindow(params: {
  messages: readonly ChatMessage[];
  physicalContextLimit: number;
  overrideContextWindow: number | null;
  requestedContextWindow?: number;
  requestedMaxTokens?: number;
}): { messages: ChatMessage[]; maxTokens?: number; effectiveLimit: number } {
  const effectiveLimit = Math.max(
    256,
    Math.min(
      params.physicalContextLimit,
      params.overrideContextWindow ?? params.requestedContextWindow ?? params.physicalContextLimit,
    ),
  );
  const maxTokens =
    params.requestedMaxTokens !== undefined
      ? Math.min(params.requestedMaxTokens, Math.max(64, Math.floor(effectiveLimit * 0.5)))
      : undefined;
  const budgetForMessages = Math.max(128, effectiveLimit - (maxTokens ?? 0));

  const systemMessages = params.messages.filter((m) => m.role === 'system');
  const otherMessages = params.messages.filter((m) => m.role !== 'system');

  let usedTokens = systemMessages.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
  const keptReversed: ChatMessage[] = [];
  for (let i = otherMessages.length - 1; i >= 0; i--) {
    const msg = otherMessages[i]!;
    const cost = estimateMessageTokens(msg);
    if (keptReversed.length === 0 || usedTokens + cost <= budgetForMessages) {
      if (keptReversed.length === 0 && usedTokens + cost > budgetForMessages && msg.content) {
        const allowedChars = Math.max(64, Math.floor((budgetForMessages - usedTokens - 8) * 3));
        keptReversed.push({ ...msg, content: msg.content.slice(-allowedChars) });
      } else {
        keptReversed.push(msg);
      }
      usedTokens += cost;
    } else {
      break;
    }
  }

  return {
    messages: [...systemMessages, ...keptReversed.reverse()],
    maxTokens,
    effectiveLimit,
  };
}