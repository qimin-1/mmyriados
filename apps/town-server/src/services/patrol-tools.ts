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
    /**
     * `taskId` is absent for a patrol: a wake is not a task.
     *
     * The tools that need one are excluded from the patrol manifest (see
     * `PATROL_UNSUPPORTED_TOOLS`), so an absent value never reaches a consumer.
     */
    agent: { agentId: string; role: never; zoneId: string; taskId?: string };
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
    /*
     * No task, and said so honestly.
     *
     * This passed `taskId: ''`, and `connectZoneTool` guards with `if (!agent.taskId)` — so the
     * empty string was indistinguishable from "no task" only by luck, and would have been
     * written into a UUID column by anything that did not guard. A patrol legitimately has no
     * task; the field is optional and stays undefined.
     */
    const result = await dispatcher.execute({
      toolName,
      args,
      // A patrol has no task. The tools that require one are not in its manifest, so the
      // absent id is never read; `execute` normalises it for the signatures that need a string.
      agent: { agentId, role, zoneId },
    });
    /*
     * `ok` is "the call worked", which is not the same question as `productive`.
     *
     * `productive` answers "did this step change the town" and drives the schedule's backoff.
     * Using it here labelled every read-only tool a failure — measured on the live mayor wake,
     * `browse_archive_tree: failed` and `list_my_schedules: failed` both had returned their
     * real rows. The dispatcher's own convention for a refused call is a leading `ERROR`.
     */
    const failed = /^ERROR\b/i.test(result.content.trimStart());
    return { ok: !failed, content: result.content };
  };
}
