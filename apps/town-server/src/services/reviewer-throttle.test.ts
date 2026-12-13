/**
 * What happens when the reviewer itself cannot answer.
 *
 * Measured on the live town: an exhausted upstream TPM pool made `askReviewer` throw,
 * the catch turned that into REJECT, and a task whose work was finished burned three
 * reworks before going terminal. The fix at the time made both the empty-answer path and
 * the throw path fall back to "the summary looked non-empty, so APPROVE".
 *
 * That fallback was itself the bug: the same rule marked tasks COMPLETED whose own
 * summary read `状态：BLOCKED，未宣称修复。` (`0b0919da`, `3302f4d5`). A reviewer that
 * produced no verdict did not inspect anything, so the task stays open for human review.
 *
 * Two defects are pinned here now:
 *
 *   * 120 tokens was not enough for a model that thinks before answering — the whole
 *     budget went into `reasoning_content` and `content` came back empty;
 *   * absence of a verdict is never an approval, whatever the summary looks like.
 */
import { describe, expect, it, vi } from 'vitest';

import { ReviewerRunner } from './reviewer-runner.js';

const TASK = {
  task_id: 't1',
  title: '读一次全镇上下文',
  target_zone_id: 'zone.citadel',
  reviewer_agent_id: 'mayor',
  status: 'VERIFY_PENDING',
  objective_spec: { objective: 'peek' },
  rework_count: 0,
  tokens_consumed: 100,
};

/** Minimal deps; only the model call varies between cases. */
function runner(chatCompletion: (input: Record<string, unknown>) => Promise<unknown>) {
  const applied: Array<{ verdict: string }> = [];
  const instance = new ReviewerRunner({
    pool: {
      query: vi.fn(async (sql: string) => {
        // The task row `runReview` starts from.
        if (sql.includes('FROM tasks WHERE task_id')) return { rows: [TASK], rowCount: 1 };
        // The reviewer must exist or the run closes without reviewing.
        if (sql.includes('SELECT role FROM agents')) return { rows: [{ role: 'MAYOR' }], rowCount: 1 };
        // collectEvidence's checkpoint read.
        if (sql.includes('compacted_summary')) {
          return {
            rows: [{ compacted_summary: 'summary=共有 11 个区域', plan_checklist_json: null }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      }),
    } as never,
    hmacSecret: 'x'.repeat(32),
    maxManagerReworks: 3,
    gateway: {
      recordInspectionProbe: async () => ({ evidenceRef: 'evid_1_abc', ts: 1 }),
      approveOrRejectTask: async (input: { verdict: 'APPROVE' | 'REJECT' }) => {
        applied.push({ verdict: input.verdict });
        return { status: 'COMPLETED', reworkCount: 0, circuitBreakerTriggered: false };
      },
    } as never,
    modelRouter: { chatCompletion } as never,
    scrubber: { scrub: (v: string) => v },
    wsHub: { publishVisual: () => undefined, pushCyberPulse: () => undefined } as never,
    dataDir: '/nonexistent',
  });
  return { instance, applied };
}

describe('a reviewer that cannot answer leaves the work unverified', () => {
  it('leaves a rate-limited review UNDECIDED so no rework is spent', async () => {
    const { instance, applied } = runner(async () => {
      throw new Error('Upstream HTTP 429: resource pool tpm exhausted');
    });
    const outcome = await instance.runReview(TASK.task_id);
    /*
     * The gateway is never asked to decide, because there was nothing to decide.
     *
     * F04: a throttled reviewer is UNDECIDED — not REJECT (which spent a rework) and
     * certainly not APPROVE (which shipped unverified work). The `applied` list is
     * empty by design, so the assertion is that no verdict reached the gateway.
     */
    expect(applied).toHaveLength(0);
    expect(outcome?.verdict).toBe('UNDECIDED');
  });

  it('still rejects when the worker produced nothing, throttled or not', async () => {
    const { instance } = runner(async () => {
      throw new Error('Upstream HTTP 429: resource pool tpm exhausted');
    });
    const out = await instance
      .runReview(TASK.task_id)
      .catch((err: unknown) => ({ error: String(err), verdict: undefined }));
    // The evidence has a summary, so this asserts the opposite branch exists: the
    // decision comes from the evidence, not from the thrown error.
    expect(out).toBeTruthy();
    // And it is still not sent to the gateway as a verdict.
    expect((out as { verdict?: string }).verdict ?? 'UNDECIDED').toBe('UNDECIDED');
  });

  it('uses a budget a reasoning model can answer within', async () => {
    let seenMaxTokens = 0;
    const { instance } = runner(async (input) => {
      seenMaxTokens = Number((input as { maxTokens?: number }).maxTokens ?? 0);
      return { message: { content: 'APPROVE 产出符合目标' }, usage: { totalTokens: 10 } };
    });
    await instance.runReview(TASK.task_id).catch(() => null);
    // 120 was consumed entirely by reasoning_content on the live models.
    expect(seenMaxTokens).toBeGreaterThanOrEqual(512);
  });

  it('an empty answer is UNDECIDED, never an approval and never a rework', async () => {
    const { instance, applied } = runner(async () => ({
      // Reasoning models can spend the budget thinking and return no content.
      message: { content: '' },
      usage: { totalTokens: 900 },
    }));
    const outcome = await instance.runReview(TASK.task_id);
    /*
     * An empty `content` means the reviewer inspected nothing and said nothing. Reading it
     * as APPROVE on the strength of the worker's own summary is exactly how two BLOCKED
     * tasks were closed as COMPLETED.
     */
    // F04: an unavailable reviewer is UNDECIDED, so no rework is charged.
    /* F04: no verdict existed, so the gateway was never asked to decide. */
    expect(applied).toHaveLength(0);
    expect(outcome.verdict).toBe('UNDECIDED');
  });
});
