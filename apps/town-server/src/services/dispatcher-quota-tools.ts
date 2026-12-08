/**
 * Quota and parking tools, split out of the dispatcher.
 *
 * They live here because both are multi-statement sequences (check the ceiling,
 * draw from the pool, wake the suspended, then report) and the dispatcher has to
 * stay under the 800-line rail.
 */
import { getOwnerDateString } from '@ai-town/model-router';
import type { Pool } from 'pg';

import {
  claimReserveGrant,
  debitReservePool,
  parkTaskOnAsyncJob,
  resumeAgent,
  suspendedAgentIds,
  topupZoneQuota,
} from './tool-repo-quota.js';

export interface QuotaToolResult {
  content: string;
  productive: boolean;
  /** Same union the dispatcher's `OrbType` uses; kept literal so this module
   * does not have to import the dispatcher it is called from. */
  orbType?: 'TOOL_CALL' | 'INSPECTION' | 'PLAYBOOK' | 'DEPOT' | 'PERCEPTION';
  suspendTask?: boolean;
  parkedAsync?: boolean;
}

export interface QuotaToolDeps {
  readonly pool: Pool;
  /**
   * The owner's timezone, read per call.
   *
   * The quota day boundary is the owner's, not the server's: at 02:00 in
   * Shanghai the UTC date is still yesterday and the row for "today" would not
   * exist yet.
   */
  readonly getOwnerTimezone?: () => Promise<string>;
  /**
   * Seeds the mayor's reserve pool for the day and reports its size.
   *
   * Normally funded when the owner opens the quota board; calling it here means
   * a grant that arrives before that still finds a row to draw on.
   */
  readonly reservePool?: (ownerTimezone: string) => Promise<{ reserveLimitTokens: number }>;
}

/**
 * Tops up a zone from the mayor's reserve pool.
 *
 * The declared schema is `{scopeType, scopeId, topupTokens}` while the handler
 * only read `{zoneId, extraTokens}`, so a model calling it as documented was
 * always rejected. The two reserve grants a task may spend (spec §5.3) were
 * never counted either, which made the ceiling advisory.
 */
export async function grantReserveQuotaTool(
  deps: QuotaToolDeps,
  args: Record<string, unknown>,
  agent: { taskId: string },
): Promise<QuotaToolResult> {
  const scopeType = String(args['scopeType'] ?? 'ZONE').toUpperCase();
  const zoneId = String(args['scopeId'] ?? args['zoneId'] ?? '');
  const extraTokens = Number(args['topupTokens'] ?? args['extraTokens'] ?? 0);
  if (scopeType !== 'ZONE') {
    return {
      content: `ERROR: unsupported scopeType ${scopeType}; only ZONE can be topped up`,
      productive: false,
    };
  }
  if (!zoneId || extraTokens <= 0) {
    return { content: 'ERROR: scopeId and positive topupTokens are required', productive: false };
  }

  const granted = await claimReserveGrant(deps.pool, agent.taskId);
  if (!granted) {
    return { content: 'ERROR: reserve grants exhausted for this task (max 2)', productive: false };
  }

  const timezone = (await deps.getOwnerTimezone?.()) ?? 'Asia/Shanghai';
  const ledgerDate = getOwnerDateString(timezone);

  if (deps.reservePool) {
    await deps.reservePool(timezone).catch(() => undefined);
  }

  // The reserve pool is the source of the top-up, so it has to be debited or the
  // ceiling means nothing. The grant is refused rather than granted when the
  // pool cannot cover it.
  const draw = await debitReservePool(deps.pool, extraTokens, ledgerDate);
  if (!draw.ok) {
    return {
      content: `ERROR: ${draw.reason} (remaining ${draw.remaining} tokens); nothing was granted`,
      productive: false,
    };
  }

  await topupZoneQuota(deps.pool, zoneId, extraTokens, ledgerDate);

  // Wake anything the extra budget can now resume (chain #2).
  const suspended = await suspendedAgentIds(deps.pool);
  for (const agentId of suspended) {
    await resumeAgent(deps.pool, agentId);
  }

  return {
    content:
      `granted ${extraTokens} tokens to ${zoneId}; ` +
      `${suspended.length} suspended agent(s) resumed; reserve remaining ${draw.remaining}`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

/**
 * Parks the task behind a long-running background job (spec §2.3 / §10.4).
 *
 * `WAITING_ASYNC` releases the interaction slot without waiting for a person:
 * the job handle is recorded, the agent sleeps at zero token cost, and
 * `ZONE_JOB_FINISHED` wakes it. The tool was declared and routed but had no
 * handler, so the only way into that state was not reachable.
 */
export async function registerAsyncJobTool(
  deps: { readonly pool: Pool },
  args: Record<string, unknown>,
  agent: { agentId: string; taskId: string },
): Promise<QuotaToolResult> {
  const jobRef = String(args['jobRef'] ?? '').trim();
  if (!jobRef) {
    return { content: 'ERROR: jobRef is required', productive: false };
  }

  await parkTaskOnAsyncJob(deps.pool, agent.taskId, agent.agentId, jobRef);

  return {
    content: `task parked on background job ${jobRef}; ZONE_JOB_FINISHED will wake it`,
    orbType: 'TOOL_CALL',
    suspendTask: true,
    parkedAsync: true,
    productive: true,
  };
}