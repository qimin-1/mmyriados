/**
 * A guarded Home Assistant service call parks on an approval. Approving it must
 * actually perform the call; before this guard the verdict only flipped the row
 * and the appliance never heard anything.
 */
import { describe, expect, it, vi } from 'vitest';
import { decideApprovalTx } from './approval-decision.js';

function fakePool(approval: Record<string, unknown>) {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('UPDATE approval_requests')) {
        return { rows: approval['status'] === 'PENDING' ? [approval] : [] };
      }
      if (sql.includes('UPDATE decision_items')) return { rows: [] };
      return { rows: [] };
    }),
  } as never;
}

const haApproval = {
  approval_id: '33333333-3333-4333-8333-333333333333',
  task_id: null,
  status: 'PENDING',
  frozen_call_args: {
    action: 'HA_SERVICE_CALL',
    domain: 'switch',
    service: 'toggle',
    entityId: 'switch.kitchen',
  },
};

describe('HA_SERVICE_CALL approval execution', () => {
  it('performs the service call when approved', async () => {
    const executeHaServiceCall = vi.fn(async () => ({ ok: true, response: '[]' }));

    const result = await decideApprovalTx({
      pool: fakePool(haApproval),
      approvalId: haApproval.approval_id,
      decision: 'APPROVED',
      decidedBy: 'OWNER',
      executeHaServiceCall,
    });

    expect(result.ok).toBe(true);
    expect(executeHaServiceCall).toHaveBeenCalledWith({
      domain: 'switch',
      service: 'toggle',
      entityId: 'switch.kitchen',
    });
    expect(result.effects.haServiceCalled).toBe('switch.toggle:switch.kitchen');
    expect(result.effects.haServiceCallError).toBeUndefined();
  });

  it('records the failure instead of claiming the call succeeded', async () => {
    const executeHaServiceCall = vi.fn(async () => ({
      ok: false,
      error: 'HA_REJECTED',
      message: 'unauthorized',
    }));

    const result = await decideApprovalTx({
      pool: fakePool(haApproval),
      approvalId: haApproval.approval_id,
      decision: 'APPROVED',
      decidedBy: 'OWNER',
      executeHaServiceCall,
    });

    expect(result.ok).toBe(true);
    expect(result.effects.haServiceCalled).toBeUndefined();
    expect(result.effects.haServiceCallError).toContain('HA_REJECTED');
  });

  it('turns a thrown call into an error effect', async () => {
    const executeHaServiceCall = vi.fn(async () => {
      throw new Error('socket hang up');
    });

    const result = await decideApprovalTx({
      pool: fakePool(haApproval),
      approvalId: haApproval.approval_id,
      decision: 'APPROVED',
      decidedBy: 'OWNER',
      executeHaServiceCall,
    });

    expect(result.effects.haServiceCalled).toBeUndefined();
    expect(result.effects.haServiceCallError).toContain('HA_CALL_EXCEPTION');
  });

  it('does nothing on rejection', async () => {
    const executeHaServiceCall = vi.fn(async () => ({ ok: true }));

    await decideApprovalTx({
      pool: fakePool(haApproval),
      approvalId: haApproval.approval_id,
      decision: 'REJECTED',
      decidedBy: 'OWNER',
      executeHaServiceCall,
    });

    expect(executeHaServiceCall).not.toHaveBeenCalled();
  });
});
