/**
 * Confirms an assignee can take work.
 *
 * Retirement is a soft delete: `RETIRE` sets `archived_at` and keeps the row. Every
 * place that offers or accepts an agent id therefore has to exclude archived ones, and
 * three places did not — `peek_town_context` listed them, `dispatch_task` accepted
 * them, and the spawn ceiling counted them. Measured live: `worker-1__clone_a4964974`
 * was archived at 10:35 and still assigned task `2ee971ad` at 11:47.
 *
 * The second check arrived later: an ACTION task assigned to a role that cannot execute
 * runs, fails, and escalates. Live evidence — twenty `FAILED_ESCALATED` tasks assigned to
 * `foundry-architect` (a ZONE_MANAGER) and two to `sentinel` (a SENTINEL) in one day.
 */
import type { AgentRole } from '@ai-town/shared-types';
import type { Pool } from 'pg';

export type AssigneeCheck = { ok: true } | { ok: false; content: string };

/**
 * Roles an ACTION task may be assigned to.
 *
 * `WORKER_NPC` and nothing else. The mayor was included in the first pass on the reasoning
 * that it executes direct orders, which the exec order rejects and the data contradicts:
 * three tasks in the live database were assigned to `mayor`, and the historical `6e334974` /
 * `0183d470` both ended FAILED_ESCALATED. The mayor coordinates, approves and dispatches; it
 * does not take a zone slot to run work.
 */
const EXECUTABLE_ROLES: ReadonlySet<AgentRole> = new Set<AgentRole>(['WORKER_NPC']);

/** What a refusal should tell the caller to use instead. */
const SUGGESTED_ROLE: Partial<Record<AgentRole, string>> = {
  MAYOR: 'a WORKER_NPC in the target zone — the mayor coordinates and approves rather than occupying a slot',
  SENTINEL: 'a WORKER_NPC in the target zone',
  ZONE_MANAGER: 'a WORKER_NPC in that zone, or send the manager a message instead',
  CURATOR: 'a WORKER_NPC; the curator reviews rather than executes',
  AUDITOR_MECHANIC: 'a WORKER_NPC; the auditor inspects rather than executes',
  NEXUS_CONDUCTOR: 'a WORKER_NPC; the conductor routes rather than executes',
  SKILL_HUNTER: 'a WORKER_NPC; the hunter indexes skills rather than executing tasks',
  MINISTRY_DIRECTOR: 'a WORKER_NPC in the target zone',
};

/**
 * Returns ok when `agentId` names an agent that exists, is not retired, and can execute.
 *
 * Each refusal names the remedy rather than only the fault: a caller that picked a
 * retired clone needs to know the parent template is the right target, and a caller that
 * picked the sentinel needs to know which role can take the work — otherwise a model
 * retries the same assignment with the same id.
 */
export async function requireLiveAssignee(pool: Pool, agentId: string): Promise<AssigneeCheck> {
  const res = await pool.query<{ archived_at: string | null; role: AgentRole }>(
    'SELECT archived_at, role FROM agents WHERE agent_id = $1',
    [agentId],
  );
  const row = res.rows[0];
  if (!row) return { ok: false, content: `ERROR: agent ${agentId} does not exist` };
  if (row.archived_at !== null) {
    return {
      ok: false,
      content:
        `ERROR: agent ${agentId} has been retired and cannot take work; ` +
        'assign the task to its parent template agent instead',
    };
  }
  if (!EXECUTABLE_ROLES.has(row.role)) {
    return {
      ok: false,
      content:
        `ERROR: agent ${agentId} is a ${row.role} and cannot execute an ACTION task; ` +
        `assign it to ${SUGGESTED_ROLE[row.role] ?? 'an executable worker'}`,
    };
  }
  return { ok: true };
}
