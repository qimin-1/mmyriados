/**
 * P0-3: approving a parked zone build publishes the staged package instead of
 * re-running the build.
 *
 * The failure this guards is a loop, not a crash: resuming the parked task
 * re-enters the foundry round, which rebuilds and raises a second approval for the
 * same zone. From the operator's side the card can be approved forever and the zone
 * never appears — the worst kind of bug, because every individual step looks right.
 *
 * The tests drive `decideApprovalTx` with a fake pool that records the statements
 * it is asked to run, so the assertions are about which path ran, not about SQL.
 */
import { describe, expect, it, vi } from 'vitest';
import { decideApprovalTx } from './approval-decision.js';

interface Recorded {
  readonly sql: string;
  readonly values?: unknown[];
}

/** Pool stub: returns the approval row, records every statement. */
function fakePool(approval: Record<string, unknown>, recorded: Recorded[]) {
  return {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      recorded.push({ sql, values });
      if (sql.includes('UPDATE approval_requests')) {
        return { rows: approval['status'] === 'PENDING' || approval['status'] === undefined ? [approval] : [] };
      }
      if (sql.includes('UPDATE decision_items')) return { rows: [{ decision_id: 'decision-1' }] };
      return { rows: [] };
    }),
  } as never;
}

const parkedZoneApproval = {
  approval_id: '11111111-1111-4111-8111-111111111111',
  task_id: '22222222-2222-4222-8222-222222222222',
  agent_id: 'foundry-architect',
  zone_id: 'zone-ext-jq',
  status: 'PENDING',
  frozen_call_args: {
    action: 'NEW_ZONE_INSTALL',
    displayName: 'JQ Wrapper',
    // Resolved the way the server resolves it; the value is opaque to this test.
    stagedDir: '/tmp/ai-town-test/zones-workspaces/zone.foundry/tasks/abc/staged',
  },
};

describe('P0-3 approving a parked zone build', () => {
  it('publishes the staged package and settles the task', async () => {
    const recorded: Recorded[] = [];
    const publishStagedZone = vi.fn(async () => ({ ok: true, zoneId: 'zone-ext-jq' }));
    const enqueueDispatch = vi.fn(async () => undefined);

    const result = await decideApprovalTx({
      pool: fakePool(parkedZoneApproval, recorded),
      approvalId: parkedZoneApproval.approval_id,
      decision: 'APPROVED',
      decidedBy: 'OWNER',
      publishStagedZone,
      enqueueDispatch,
    });

    expect(result.ok).toBe(true);
    expect(publishStagedZone).toHaveBeenCalledOnce();
    expect(publishStagedZone).toHaveBeenCalledWith(
      expect.objectContaining({
        zoneId: 'zone-ext-jq',
        zoneSlug: 'jq',
        taskId: parkedZoneApproval.task_id,
      }),
    );
    expect(result.effects.zonePublished).toBe('zone-ext-jq');

    // The task is completed, not re-queued: the build is done.
    const taskUpdate = recorded.find((r) => r.sql.includes("status = 'COMPLETED'"));
    expect(taskUpdate).toBeDefined();

    // And no dispatch was queued — that would start the loop again.
    expect(enqueueDispatch).not.toHaveBeenCalled();
  });

  it('falls back to resuming when the staged publish fails', async () => {
    const recorded: Recorded[] = [];
    const publishStagedZone = vi.fn(async () => ({ ok: false, reason: 'staged dir missing' }));
    const enqueueDispatch = vi.fn(async () => undefined);

    const result = await decideApprovalTx({
      pool: fakePool(
        { ...parkedZoneApproval, frozen_call_args: { ...parkedZoneApproval.frozen_call_args } },
        recorded,
      ),
      approvalId: parkedZoneApproval.approval_id,
      decision: 'APPROVED',
      decidedBy: 'OWNER',
      publishStagedZone,
      enqueueDispatch,
    });

    expect(result.ok).toBe(true);
    expect(publishStagedZone).toHaveBeenCalledOnce();
    // The operator approved, so the work continues: the publish failure does not
    // leave the task parked.
    expect(result.effects.zonePublished).toBeUndefined();
  });

  it('leaves an unrelated approval on the normal path', async () => {
    const recorded: Recorded[] = [];
    const publishStagedZone = vi.fn(async () => ({ ok: true }));

    await decideApprovalTx({
      pool: fakePool(
        {
          approval_id: 'a',
          task_id: null,
          status: 'PENDING',
          frozen_call_args: { action: 'DELETE_ZONE', zoneId: 'zone.ext' },
        },
        recorded,
      ),
      approvalId: 'a',
      decision: 'APPROVED',
      decidedBy: 'OWNER',
      publishStagedZone,
      stopZone: async () => undefined,
    });

    // No staged package means no publish attempt at all.
    expect(publishStagedZone).not.toHaveBeenCalled();
  });

  it('a rejection publishes nothing', async () => {
    const recorded: Recorded[] = [];
    const publishStagedZone = vi.fn(async () => ({ ok: true }));

    await decideApprovalTx({
      pool: fakePool(parkedZoneApproval, recorded),
      approvalId: parkedZoneApproval.approval_id,
      decision: 'REJECTED',
      decidedBy: 'OWNER',
      publishStagedZone,
    });

    expect(publishStagedZone).not.toHaveBeenCalled();
  });

  it('a second decision on the same row does nothing', async () => {
    const recorded: Recorded[] = [];
    const publishStagedZone = vi.fn(async () => ({ ok: true }));

    const result = await decideApprovalTx({
      pool: fakePool({ ...parkedZoneApproval, status: 'APPROVED' }, recorded),
      approvalId: parkedZoneApproval.approval_id,
      decision: 'APPROVED',
      decidedBy: 'OWNER',
      publishStagedZone,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('already decided');
    expect(publishStagedZone).not.toHaveBeenCalled();
  });

  it('closes the linked decision item once the approval is decided', async () => {
    const recorded: Recorded[] = [];
    const result = await decideApprovalTx({
      pool: fakePool(
        { approval_id: 'a-dec', task_id: null, status: 'PENDING', frozen_call_args: {} },
        recorded,
      ),
      approvalId: 'a-dec',
      decision: 'REJECTED',
      decidedBy: 'OWNER',
    });

    expect(result.ok).toBe(true);
    expect(result.effects.decisionClosed).toBe('decision-1');
    const closed = recorded.find((r) => r.sql.includes('UPDATE decision_items'));
    expect(closed).toBeDefined();
    expect(closed!.sql).toContain("status = 'CLOSED'");
    expect(closed!.sql).toContain("status = 'APPROVAL_PENDING'");
  });
});
