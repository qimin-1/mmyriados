/**
 * Records a human-assist request and pushes it to the paired phones.
 *
 * One call, one transaction boundary: the approval row and the device push belong
 * together, and a captcha usually appears when nobody is at a desk (spec §8.3 #8).
 */
import type { Pool } from 'pg';

import { approvalExpiresAt } from './approval-ttl.js';

export interface HumanAssistNotifier {
  (input: { taskId: string; agentId: string; zoneId: string; reason: string }): Promise<void>;
}

export function createHumanAssistNotifier(deps: {
  pool: Pool;
  pushApprovalToEdgeDevices: (input: Record<string, unknown>) => void;
}): HumanAssistNotifier {
  return async ({ taskId, agentId, zoneId, reason }) => {
    await deps.pool.query(
      "INSERT INTO approval_requests (task_id, agent_id, zone_id, risk_category, action_summary, frozen_call_args, status, expires_at) VALUES ($1, $2, $3, 'HUMAN_SCREEN_ASSIST', $4, $5::jsonb, 'PENDING', $6)",
      [taskId, agentId, zoneId, reason, JSON.stringify({ action: 'HUMAN_SCREEN_ASSIST', taskId, zoneId }), approvalExpiresAt()],
    );
    deps.pushApprovalToEdgeDevices({ taskId, agentId, zoneId, reason });
  };
}
