/**
 * The tool bridge a patrol wake uses.
 *
 * A scheduled pulse is not a task: it has no checkpoint and no workspace, but it
 * does need to act — roll the horizons, set a follow-up alarm, dispatch what it
 * found. Rather than give the wake its own tool path, it calls the same
 * `AgentToolDispatcher` every executor step uses, so RBAC, workspace rules and
 * secret injection all apply unchanged.
 *
 * Lives outside index.ts (at the 800-line rail) and behind one function so the
 * boot line stays a call.
 */
import type { Pool } from 'pg';

/** The dispatcher slice this bridge needs. */
export interface PatrolDispatcher {
  execute(input: {
    toolName: string;
    args: Record<string, unknown>;
    agent: { agentId: string; role: never; zoneId: string; taskId: string };
  }): Promise<{ productive: boolean; content: string }>;
}

/**
 * Builds the callback `runScheduledWake` calls for each tool the patrol asks for.
 *
 * The role is looked up per call rather than captured: a wake carries only an agent
 * id, and reading the row keeps the roster the single source of truth. The
 * dispatcher still decides what that role may call — this only fills the field it
 * checks.
 */
export function createPatrolToolRunner(
  pool: Pool,
  dispatcher: PatrolDispatcher,
): (input: {
  readonly agentId: string;
  readonly zoneId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}) => Promise<{ ok: boolean; content: string }> {
  return async ({ agentId, zoneId, toolName, args }) => {
    const roleRow = await pool.query<{ role: string }>(
      'SELECT role FROM agents WHERE agent_id = $1',
      [agentId],
    );
    const role = (roleRow.rows[0]?.role ?? 'MAYOR') as never;
    const result = await dispatcher.execute({
      toolName,
      args,
      agent: { agentId, role, zoneId, taskId: '' },
    });
    return { ok: result.productive, content: result.content };
  };
}
