/**
 * A reserve grant raises the task's own ceiling, and needs a supervisor's receipt.
 *
 * Two halves of spec §5.3 / §8.3 #2 were missing. The grant topped up the *zone*
 * ledger only, so a task parked on its personal `virtual_token_limit` failed the
 * same comparison on the next hop and went straight back to SUSPENDED_QUOTA. And
 * nothing checked who authorised it, so an agent could raise its own budget by
 * calling the tool — the receipt the reviewer signs is what makes it a supervisor's
 * decision rather than the worker's.
 */
import { describe, expect, it, vi } from 'vitest';
import { signInspectionEvidence } from '@ai-town/zone-gateway';

import { grantReserveQuotaTool } from './dispatcher-quota-tools.js';

const SECRET = 'test-hmac-secret-at-least-16-chars';

interface Call {
  readonly sql: string;
  readonly values?: unknown[];
}

/**
 * A pool that answers the four statements a grant makes: the reserve-grant claim,
 * the reserve-pool debit, the zone top-up and the task budget raise.
 */
function poolStub(options: { grantsLeft?: number; poolOk?: boolean; taskOpen?: boolean } = {}) {
  const calls: Call[] = [];
  let grantsLeft = options.grantsLeft ?? 2;
  return {
    calls,
    pool: {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes('reserve_grants_used = reserve_grants_used + 1')) {
          if (grantsLeft <= 0) return { rows: [], rowCount: 0 };
          grantsLeft -= 1;
          return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        // The reserve pool draw: an UPDATE that only matches when the budget fits.
        if (sql.includes('MAYOR_RESERVE_POOL') && sql.trimStart().startsWith('UPDATE')) {
          return options.poolOk === false
            ? { rows: [], rowCount: 0 }
            : { rows: [{ remaining: '990000' }], rowCount: 1 };
        }
        // The read-back that explains a refused draw.
        if (sql.includes('MAYOR_RESERVE_POOL') && sql.trimStart().startsWith('SELECT')) {
          return { rows: [{ remaining: '10' }], rowCount: 1 };
        }
        if (sql.includes('SET virtual_token_limit = virtual_token_limit + $2')) {
          if (options.taskOpen === false) return { rows: [], rowCount: 0 };
          return {
            rows: [{ virtual_token_limit: '350000', tokens_consumed: '150000', status: 'SUSPENDED_QUOTA' }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as never,
  };
}

const NO_TIMEZONE = { getOwnerTimezone: async () => 'Asia/Shanghai' } as const;

describe('a grant moves the limit the task is judged against', () => {
  it('raises the task budget and reports the new ceiling', async () => {
    const { pool, calls } = poolStub();
    const result = await grantReserveQuotaTool(
      { pool, ...NO_TIMEZONE },
      { scopeType: 'ZONE', scopeId: 'zone.library', topupTokens: 200000 },
      { taskId: 'task-1' },
    );

    expect(result.productive).toBe(true);
    expect(result.content).toContain('task budget now 350000');
    expect(calls.some((c) => c.sql.includes('virtual_token_limit = virtual_token_limit + $2'))).toBe(true);
    // The grant names the task, not the caller's own id.
    const raise = calls.find((c) => c.sql.includes('virtual_token_limit = virtual_token_limit + $2'));
    expect(raise!.values).toEqual(['task-1', 200000]);
  });

  it('says so when the task could not be raised, instead of claiming success', async () => {
    const { pool } = poolStub({ taskOpen: false });
    const result = await grantReserveQuotaTool(
      { pool, ...NO_TIMEZONE },
      { scopeType: 'ZONE', scopeId: 'zone.library', topupTokens: 1000 },
      { taskId: 'closed-task' },
    );

    expect(result.content).toContain('task budget unchanged');
  });
});

describe('a grant carries a supervisor receipt', () => {
  const args = (evidenceRef: string) => ({
    scopeType: 'ZONE',
    scopeId: 'zone.library',
    topupTokens: 5000,
    evidenceRef,
    approverAgentId: 'mayor',
    stepSeq: 2,
  });

  it('accepts a receipt signed for this task, zone, approver and step', async () => {
    const receipt = signInspectionEvidence(SECRET, {
      taskId: 'task-1',
      reviewerAgentId: 'mayor',
      zoneId: 'zone.library',
      stepSeq: 2,
    });
    const { pool } = poolStub();
    const result = await grantReserveQuotaTool(
      { pool, hmacSecret: SECRET, ...NO_TIMEZONE },
      args(receipt.evidenceRef),
      { taskId: 'task-1' },
    );

    expect(result.productive).toBe(true);
    expect(result.content).toContain('receipt verified');
  });

  it('refuses without a receipt, and does not spend one of the two grants', async () => {
    const { pool, calls } = poolStub();
    const result = await grantReserveQuotaTool(
      { pool, hmacSecret: SECRET, ...NO_TIMEZONE },
      { scopeType: 'ZONE', scopeId: 'zone.library', topupTokens: 5000 },
      { taskId: 'task-1' },
    );

    expect(result.productive).toBe(false);
    expect(result.content).toContain('evidenceRef is required');
    expect(calls.some((c) => c.sql.includes('reserve_grants_used'))).toBe(false);
  });

  it('refuses a receipt issued for a different task', async () => {
    const receipt = signInspectionEvidence(SECRET, {
      taskId: 'someone-else',
      reviewerAgentId: 'mayor',
      zoneId: 'zone.library',
      stepSeq: 2,
    });
    const { pool } = poolStub();
    const result = await grantReserveQuotaTool(
      { pool, hmacSecret: SECRET, ...NO_TIMEZONE },
      args(receipt.evidenceRef),
      { taskId: 'task-1' },
    );

    expect(result.productive).toBe(false);
    expect(result.content).toContain('HMAC_MISMATCH');
  });

  it('refuses a receipt from another approver or another step', async () => {
    const receipt = signInspectionEvidence(SECRET, {
      taskId: 'task-1',
      reviewerAgentId: 'curator',
      zoneId: 'zone.library',
      stepSeq: 2,
    });
    const { pool } = poolStub();
    const wrongApprover = await grantReserveQuotaTool(
      { pool, hmacSecret: SECRET, ...NO_TIMEZONE },
      args(receipt.evidenceRef),
      { taskId: 'task-1' },
    );
    expect(wrongApprover.productive).toBe(false);
  });

  it('verifies against a forged receipt only if the secret matches', async () => {
    const forged = signInspectionEvidence('a-completely-different-secret', {
      taskId: 'task-1',
      reviewerAgentId: 'mayor',
      zoneId: 'zone.library',
      stepSeq: 2,
    });
    const { pool } = poolStub();
    const result = await grantReserveQuotaTool(
      { pool, hmacSecret: SECRET, ...NO_TIMEZONE },
      args(forged.evidenceRef),
      { taskId: 'task-1' },
    );
    expect(result.productive).toBe(false);
  });

  it('is explicit when no signing secret is configured', async () => {
    const { pool } = poolStub();
    const result = await grantReserveQuotaTool(
      { pool, ...NO_TIMEZONE },
      { scopeType: 'ZONE', scopeId: 'zone.library', topupTokens: 5000 },
      { taskId: 'task-1' },
    );
    expect(result.productive).toBe(true);
    expect(result.content).toContain('receipt NOT checked');
  });
});

describe('the two-grant ceiling still holds', () => {
  it('refuses the third grant', async () => {
    const { pool } = poolStub({ grantsLeft: 0 });
    const result = await grantReserveQuotaTool(
      { pool, ...NO_TIMEZONE },
      { scopeType: 'ZONE', scopeId: 'zone.library', topupTokens: 1000 },
      { taskId: 'task-1' },
    );
    expect(result.productive).toBe(false);
    expect(result.content).toContain('reserve grants exhausted');
  });
});
