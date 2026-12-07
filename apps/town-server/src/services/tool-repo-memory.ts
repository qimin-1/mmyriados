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

export async function insertAgentMessage(pool: Pool, input: AgentMessageInput): Promise<void> {
  await pool.query(
    'INSERT INTO agent_messages (from_agent_id, to_agent_id, content, is_urgent) VALUES ($1, $2, $3, $4)',
    [input.fromAgentId, input.toAgentId, input.content, input.isUrgent],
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
  await pool.query(
    'UPDATE skills_arsenal SET borrowed_count = borrowed_count + 1, last_borrowed_at = NOW() WHERE skill_id = $1',
    [skillId],
  );
}
