import { recordMaterialUsage } from './runtime-leases-service.js';
/**
 * Repository for memory, messaging and skill access used by the tool dispatcher.
 *
 * Statements are inline literals with positional placeholders; every value is
 * bound in the second argument to `query()`.
 */
import type { Pool } from 'pg';

export interface AgentMessageInput {
  readonly fromAgentId: string;
  readonly toAgentId: string;
  readonly content: string;
  readonly isUrgent: boolean;
}

export interface SkillRecord {
  readonly displayName: string;
  readonly markdown: string;
  readonly scanState: string;
}

/**
 * Delivers one agent-to-agent message.
 *
 * The table it wrote — `agent_messages` — is not in the schema, and spec §9 table 30
 * has no such table: every message lives in `agent_chat_messages`, keyed by the
 * *recipient's* `agent_id`. So `send_agent_message` failed 100% of the time with
 * `relation "agent_messages" does not exist`, and the log shows it: ten refusals on
 * the live database, every one "not-productive".
 *
 * Delivery is a row in the recipient's own transcript, written as an AGENT message
 * whose content names the sender. That is what "delivered" can mean here: the
 * recipient reads its transcript on the next turn, so the message is actually seen
 * rather than filed somewhere nothing reads.
 */
export async function insertAgentMessage(pool: Pool, input: AgentMessageInput): Promise<void> {
  await pool.query(
    `INSERT INTO agent_chat_messages (agent_id, sender_type, chat_mode, content)
     VALUES ($1, 'AGENT', $2, $3)`,
    [
      input.toAgentId,
      // SIDEBAND: an inter-agent note is context, not an owner directive, so it must
      // not look like one in the recipient's history.
      'SIDEBAND',
      // The urgency marker is carried in the text rather than a column: the schema
      // has no such column, and a silent drop would be worse than a prefix.
      `${input.isUrgent ? '[紧急] ' : ''}来自 ${input.fromAgentId}：${input.content}`,
    ],
  );
}

export async function appendCoreMemory(
  pool: Pool,
  agentId: string,
  blockLabel: string,
  text: string,
): Promise<void> {
  await pool.query(
    "INSERT INTO agent_core_memory_blocks (agent_id, block_label, block_content) VALUES ($1, $2, $3) ON CONFLICT (agent_id, block_label) DO UPDATE SET block_content = agent_core_memory_blocks.block_content || E'\\n' || EXCLUDED.block_content, updated_at = NOW()",
    [agentId, blockLabel, text],
  );
}

export async function replaceCoreMemory(
  pool: Pool,
  agentId: string,
  blockLabel: string,
  content: string,
): Promise<void> {
  await pool.query(
    'INSERT INTO agent_core_memory_blocks (agent_id, block_label, block_content) VALUES ($1, $2, $3) ON CONFLICT (agent_id, block_label) DO UPDATE SET block_content = EXCLUDED.block_content, updated_at = NOW()',
    [agentId, blockLabel, content],
  );
}

/**
 * Records which playbook cards the task was given (spec §3.4).
 *
 * Scoring has to happen against the cards the model actually read, so the ids
 * are written when the context is built rather than reconstructed at review
 * time — by then the card set may have changed.
 */
export async function recordInjectedPlaybooks(
  pool: Pool,
  taskId: string,
  idempotencyKey: string,
  playbookIds: readonly string[],
): Promise<void> {
  await pool.query(
    "INSERT INTO task_checkpoints (task_id, step_seq, last_step_idempotency, key_facts_json) VALUES ($1, 0, $2::uuid, jsonb_build_object('injected_playbook_ids', $3::jsonb)) ON CONFLICT (task_id) DO UPDATE SET key_facts_json = COALESCE(task_checkpoints.key_facts_json, '{}'::jsonb) || EXCLUDED.key_facts_json, updated_at = NOW()",
    [taskId, idempotencyKey, JSON.stringify([...playbookIds])],
  );
  // The spec names `tasks.injected_playbooks` as the task's record of what it was
  // taught. The checkpoint copy is what the ops routes read (it is the only place
  // that exists per step), so both are written from the same array rather than
  // letting the column stay permanently empty.
  await pool
    .query(
      `UPDATE tasks
          SET injected_playbooks = ARRAY(
            SELECT DISTINCT u FROM unnest(injected_playbooks || $2::uuid[]) AS u
          )
        WHERE task_id = $1`,
      [taskId, [...playbookIds]],
    )
    .catch(() => undefined);
  for (const pid of playbookIds) {
    await recordMaterialUsage(pool, { taskId, materialRef: `playbook:${pid}`, injected: true });
  }
}

/** Reads the playbook ids recorded for a task; empty when none were injected. */
export async function readInjectedPlaybooks(pool: Pool, taskId: string): Promise<string[]> {
  const res = await pool.query(
    "SELECT key_facts_json -> 'injected_playbook_ids' AS ids FROM task_checkpoints WHERE task_id = $1",
    [taskId],
  );
  const raw = res.rows[0]?.['ids'];
  return Array.isArray(raw) ? (raw as unknown[]).map(String) : [];
}

export interface StagedCoreMemOp {
  readonly op: 'REPLACE' | 'APPEND';
  readonly blockLabel: string;
  readonly oldText?: string;
  readonly newText?: string;
  readonly textToAppend?: string;
  readonly stagedAt: string;
}

/**
 * Stages a core memory edit instead of applying it (spec §3.3, rule 2).
 *
 * Slot 1 of the prompt carries the core memory blocks, and it sits at the front
 * of the prefix cache. Writing a block mid-step would change slot 1 and throw
 * away the cache for every remaining hop — on a long task that is hundreds of
 * thousands of tokens of re-billed prefix. So the edit is parked in
 * `task_checkpoints.pending_core_mem_ops` and flushed once the step loop ends.
 *
 * The checkpoint row may not exist yet (it is first written at settle), so this
 * upserts a skeleton row; the later settle upsert overwrites the other columns
 * and leaves these staged ops alone.
 */
export async function stageCoreMemoryOp(
  pool: Pool,
  taskId: string,
  idempotencyKey: string,
  op: StagedCoreMemOp,
): Promise<void> {
  await pool.query(
    "INSERT INTO task_checkpoints (task_id, step_seq, last_step_idempotency, pending_core_mem_ops) VALUES ($1, 0, $2::uuid, $3::jsonb) ON CONFLICT (task_id) DO UPDATE SET pending_core_mem_ops = COALESCE(task_checkpoints.pending_core_mem_ops, '[]'::jsonb) || EXCLUDED.pending_core_mem_ops, updated_at = NOW()",
    [taskId, idempotencyKey, JSON.stringify([op])],
  );
}

export async function findSkill(pool: Pool, skillId: string): Promise<SkillRecord | null> {
  const res = await pool.query(
    'SELECT display_name, full_skill_markdown, security_scan_state FROM skills_arsenal WHERE skill_id = $1',
    [skillId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    displayName: String(row['display_name']),
    markdown: String(row['full_skill_markdown']),
    scanState: String(row['security_scan_state']),
  };
}

export async function touchSkillBorrow(pool: Pool, skillId: string): Promise<void> {
  // `skills_arsenal` tracks a borrow count only; there is no last_borrowed_at
  // column (spec table 33), so asking for one failed the whole borrow.
  await pool.query(
    'UPDATE skills_arsenal SET borrowed_count = borrowed_count + 1 WHERE skill_id = $1',
    [skillId],
  );
}

/**
 * Records the borrow on the task's checkpoint, de-duplicated.
 *
 * This is what makes slot 2 a per-task allowance: the borrowed body is returned
 * to the caller once, and the id is remembered so a later hop (or a resumed
 * task) reloads exactly this skill instead of the whole verified shelf. The
 * `NOT ... @>` guard keeps repeated borrows from growing the array.
 */
export async function recordBorrowedSkill(
  pool: Pool,
  taskId: string,
  skillId: string,
): Promise<void> {
  await pool.query(
    "INSERT INTO task_checkpoints (task_id, step_seq, last_step_idempotency, borrowed_skill_ids) VALUES ($1, 0, gen_random_uuid(), jsonb_build_array($2)) ON CONFLICT (task_id) DO UPDATE SET borrowed_skill_ids = CASE WHEN task_checkpoints.borrowed_skill_ids @> jsonb_build_array($2) THEN task_checkpoints.borrowed_skill_ids ELSE task_checkpoints.borrowed_skill_ids || jsonb_build_array($2) END, updated_at = NOW()",
    [taskId, skillId],
  );
  await recordMaterialUsage(pool, { taskId, materialRef: `skill:${skillId}`, injected: true, applied: true });
}
