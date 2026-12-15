/**
 * Chat action modes (TASK / GOAL / CONFIG) for the V7.2 console.
 *
 * Each mode writes the turn, performs the one action it names and answers with
 * a deterministic reply naming the row it created. They never touch
 * permissions on their own: GOAL starts as a DRAFT campaign and the CONFIG
 * proposal waits as a decision item for the owner.
 */
import type { Pool } from 'pg';
import { insertTask } from './tool-repo-tasks.js';
import { createCampaign } from './campaign-service.js';
import { createDecisionItem } from './decision-service.js';

export interface ChatActionModeInput {
  readonly pool: Pool;
  readonly enqueueTaskDispatch: (taskId: string, agentId: string) => Promise<unknown>;
  readonly agentId: string;
  readonly agentRow: Record<string, unknown>;
  readonly mode: 'TASK' | 'GOAL' | 'CONFIG';
  readonly text: string;
  readonly conversationId: string | null;
  readonly clientMsgId: string | null;
  readonly attachments: unknown[];
}

export interface ChatActionModeResult {
  readonly userMessage: Record<string, unknown>;
  readonly replyMessage: Record<string, unknown>;
  readonly ref: Record<string, unknown>;
}

export async function runChatActionMode(input: ChatActionModeInput): Promise<ChatActionModeResult> {
  const { pool, agentId: id, agentRow: agent, mode, text, conversationId } = input;
  const userMsgRes = await pool.query<Record<string, unknown>>(
    `INSERT INTO agent_chat_messages
       (agent_id, sender_type, chat_mode, content, attachments_json, conversation_id, client_msg_id, status)
     VALUES ($1, 'USER', $2, $3, $4::jsonb, $5, $6, 'DONE')
     RETURNING *`,
    [id, mode, text, JSON.stringify(input.attachments), conversationId, input.clientMsgId],
  );
  const userMessage = userMsgRes.rows[0]!;
  let replyText = '';
  let ref: Record<string, unknown> = {};
  try {
    if (mode === 'TASK') {
      const zoneId = String(agent['current_zone_id'] ?? 'zone.citadel');
      const taskId = await insertTask(pool, {
        title: text.slice(0, 120),
        targetZoneId: zoneId,
        assignedAgentId: id,
        priority: 60,
        objectiveSpec: {
          objective: text,
          fromMessageSeq: Number(userMessage['message_seq']),
          from: 'chat',
        },
      });
      await input.enqueueTaskDispatch(taskId, id);
      replyText = `已创建工单 ${taskId}，已派给 ${String(agent['display_name'] ?? id)}，可在任务列表查看进度。`;
      ref = { taskId };
    } else if (mode === 'GOAL') {
      const campaign = await createCampaign(pool, {
        title: text.slice(0, 80),
        userRawGoal: text,
        ownerAgentId: id,
      });
      replyText = `已创建长期目标「${campaign.title}」（${campaign.campaign_id}），当前为草案，请在长期目标页补全计划后发布。`;
      ref = { campaignId: campaign.campaign_id };
    } else {
      const decision = await createDecisionItem(pool, {
        sourceKey: `chat-config:${String(userMessage['message_seq'])}`,
        purpose: 'CONFIG_CHANGE_PROPOSAL',
        subjectRef: { agentId: id, conversationId },
        sourceRef: { messageSeq: Number(userMessage['message_seq']) },
        responsibleRef: id,
        proposedAction: { agentId: id, actionSummary: text.slice(0, 500) },
      });
      replyText = `已登记为配置变更提案（待决定 ${decision.decision.decision_id}），需要在待办中确认后才会生效。`;
      ref = { decisionId: decision.decision.decision_id };
    }
  } catch (err) {
    replyText = `没有办成：${err instanceof Error ? err.message.slice(0, 200) : '未知错误'}`;
    ref = { failed: true };
  }
  const replyRes = await pool.query<Record<string, unknown>>(
    `INSERT INTO agent_chat_messages
       (agent_id, sender_type, chat_mode, content, tokens_used, conversation_id, reply_to)
     VALUES ($1, 'AGENT', $2, $3, 0, $4, $5)
     RETURNING *`,
    [id, mode, replyText, conversationId, userMessage['message_seq']],
  );
  await pool.query(`UPDATE conversations SET updated_at = NOW() WHERE conversation_id = $1`, [conversationId]);
  return { userMessage, replyMessage: replyRes.rows[0]!, ref };
}
