/**
 * Two tools that move a running task rather than reading about it.
 *
 * `connect_zone` / `disconnect_zone` were stubs: both returned "the executor already
 * holds the slot", so a model that asked to move a task was told no and carried on in
 * the wrong zone. Spec 2.2.3 makes the hop part of the tool surface.
 *
 * `read_log_slice` is the companion to the 256KB guard: a result too large to inline
 * is written to the depot, and this pages through the part the model did not receive.
 * Its gateway method and its RBAC entry both existed; only the dispatcher case was
 * missing, so the tool answered "unknown tool" every time.
 *
 * Kept out of the dispatcher body because that file is at the 800-line rail.
 */
import type { Pool } from 'pg';

export interface ZoneHopGateway {
  connectZone?(input: {
    agentId: string;
    zoneId: string;
    plane: 'ACTION' | 'INSPECTION';
    taskId?: string;
  }): Promise<{
    connected: boolean;
    queued?: boolean;
    leaseId?: string;
    waitingForZoneId?: string;
  }>;
  disconnectZone?(input: {
    leaseId: string;
    agentId: string;
    zoneId: string;
  }): Promise<{ released: boolean; wokenAgentId: string | null }>;
  readLogSlice?(input: {
    callId: string;
    keyword?: string;
    page?: number;
    pageSize?: number;
  }): Promise<unknown>;
}

export interface ToolOutcome {
  readonly content: string;
  readonly orbType?: 'TOOL_CALL';
  readonly productive: boolean;
}

export interface HopContext {
  readonly pool: Pool;
  readonly gateway: ZoneHopGateway;
  readonly scrubber: { scrub(value: string): string };
}

/**
 * The agent's live ACTION lease, if any.
 *
 * A single indexed read rather than a new gateway method: the gateway already
 * enforces one active lease per agent, so this only finds it.
 */
async function activeLeaseOf(
  pool: Pool,
  agentId: string,
): Promise<{ leaseId: string; zoneId: string } | null> {
  const res = await pool.query<{ lease_id: string; zone_id: string }>(
    `SELECT lease_id, zone_id FROM zone_leases
      WHERE agent_id = $1 AND plane = 'ACTION'
        AND lease_mode = 'ACTIVE_INTERACTIVE'
        AND released_at IS NULL AND expires_at > NOW()
      ORDER BY acquired_at DESC LIMIT 1`,
    [agentId],
  );
  const row = res.rows[0];
  return row ? { leaseId: String(row.lease_id), zoneId: String(row.zone_id) } : null;
}

/** Moves the task to another zone, releasing the current lease first. */
export async function connectZoneTool(
  ctx: HopContext,
  args: Record<string, unknown>,
  agent: { agentId: string; zoneId: string; taskId: string },
): Promise<ToolOutcome> {
  const targetZoneId = String(args['zoneId'] ?? args['targetZoneId'] ?? '');
  if (!targetZoneId) return { content: 'ERROR: zoneId is required', productive: false };
  if (!agent.taskId) {
    return { content: 'ERROR: connect_zone needs a task in flight', productive: false };
  }
  if (!ctx.gateway.connectZone) {
    return { content: 'ERROR: zone gateway is not mounted', productive: false };
  }

  try {
    /*
     * Release first: holding two ACTION leases at once is what the gateway's
     * single-lease rule forbids, so the new connect would be rejected.
     */
    if (agent.zoneId && agent.zoneId !== targetZoneId && ctx.gateway.disconnectZone) {
      const current = await activeLeaseOf(ctx.pool, agent.agentId);
      if (current?.leaseId) {
        await ctx.gateway.disconnectZone({
          leaseId: current.leaseId,
          agentId: agent.agentId,
          zoneId: agent.zoneId,
        });
      }
    }

    const connected = await ctx.gateway.connectZone({
      agentId: agent.agentId,
      zoneId: targetZoneId,
      plane: 'ACTION',
      taskId: agent.taskId,
    });

    if (!connected.connected) {
      return {
        content: `zone ${targetZoneId} is full; queued at the door (${connected.waitingForZoneId ?? targetZoneId})`,
        orbType: 'TOOL_CALL',
        productive: false,
      };
    }
    return {
      content: `connected to ${targetZoneId} (lease ${connected.leaseId ?? 'n/a'})`,
      orbType: 'TOOL_CALL',
      productive: true,
    };
  } catch (err) {
    return {
      content: `ERROR: connect_zone failed: ${describe(err)}`,
      productive: false,
    };
  }
}

/** Releases the current lease without leaving the task. */
export async function disconnectZoneTool(
  ctx: HopContext,
  agent: { agentId: string; zoneId: string },
): Promise<ToolOutcome> {
  try {
    /*
     * The lease is checked before the gateway: "you hold nothing" is the useful
     * answer whether or not the gateway happens to be mounted, and answering "not
     * mounted" first hides the more specific fact.
     */
    const current = await activeLeaseOf(ctx.pool, agent.agentId);
    if (!current?.leaseId) return { content: 'no active lease to release', productive: false };
    if (!ctx.gateway.disconnectZone) {
      return { content: 'ERROR: zone gateway is not mounted', productive: false };
    }

    const released = await ctx.gateway.disconnectZone({
      leaseId: current.leaseId,
      agentId: agent.agentId,
      zoneId: agent.zoneId,
    });
    return {
      content: released.released
        ? `released ${agent.zoneId}${released.wokenAgentId ? `; woke ${released.wokenAgentId}` : ''}`
        : 'lease was already released',
      orbType: 'TOOL_CALL',
      productive: released.released,
    };
  } catch (err) {
    return { content: `ERROR: disconnect_zone failed: ${describe(err)}`, productive: false };
  }
}

/** Pages through an output that overflowed to the depot. */
export async function readLogSliceTool(
  ctx: HopContext,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  const callId = String(args['callId'] ?? '');
  if (!callId) return { content: 'ERROR: callId is required', productive: false };
  if (!ctx.gateway.readLogSlice) {
    return { content: 'ERROR: depot overflow is not mounted', productive: false };
  }
  const keyword = args['keyword'] === undefined ? undefined : String(args['keyword']);
  const rawPage = Number(args['page'] ?? args['offset'] ?? 0);
  try {
    const slice = await ctx.gateway.readLogSlice({
      callId,
      ...(keyword ? { keyword } : {}),
      page: Number.isFinite(rawPage) ? rawPage : 0,
    });
    return {
      content: ctx.scrubber.scrub(JSON.stringify(slice)),
      orbType: 'TOOL_CALL',
      productive: true,
    };
  } catch (err) {
    return { content: `ERROR: read_log_slice failed: ${describe(err)}`, productive: false };
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
