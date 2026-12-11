/**
 * Gap 7 — the activation report read `0ms / 0 tokens` for every row.
 *
 * Four separate writers inserted `agent_activation_logs` with only seven columns. The
 * duration and three token columns exist and are nullable, so the report was not reporting
 * missing data — it was being told zero.
 *
 * These tests pin two things: the row carries all four columns, and a provider's `usage`
 * block maps onto them without the total being written into the output count.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  metricsFromUsage,
  noModelMetrics,
  writeActivation,
  type ActivationMetrics,
} from './activation-log.js';

function capturePool() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      return { rows: [], rowCount: 1 };
    }),
  };
  return { pool: pool as never, calls };
}

describe('the activation row', () => {
  it('writes duration and all three token counts', async () => {
    const { pool, calls } = capturePool();
    const metrics: ActivationMetrics = {
      durationMs: 4321,
      promptTokens: 900,
      thinkingTokens: 250,
      outputTokens: 120,
    };

    await writeActivation(pool, {
      agentId: 'worker-1',
      agentRole: 'WORKER_NPC',
      wakeupSource: 'TASK_STEP',
      zoneId: 'zone.a',
      plane: 'ACTION',
      taskId: 't-1',
      summary: 'done',
      status: 'COMPLETED',
      metrics,
    });

    const insert = calls[0]!;
    for (const column of [
      'duration_ms',
      'prompt_tokens',
      'thinking_tokens',
      'output_tokens',
    ]) {
      expect(insert.sql, column).toContain(column);
    }
    // The four metrics are the last four parameters, in column order.
    expect(insert.params.slice(-4)).toEqual([4321, 900, 250, 120]);
  });

  it('writes zeros rather than omitting them for a path with no model', async () => {
    const { pool, calls } = capturePool();
    await writeActivation(pool, {
      agentId: 'curator',
      agentRole: 'CURATOR',
      wakeupSource: 'SKILL_INDEX_REFRESH',
      zoneId: 'zone.library',
      plane: 'ACTION',
      summary: 'indexed 3 skills',
      status: 'COMPLETED',
      metrics: noModelMetrics(),
    });

    expect(calls[0]!.params.slice(-4)).toEqual([0, 0, 0, 0]);
  });

  it('writes a null task id for a wake that is not on a task', async () => {
    const { pool, calls } = capturePool();
    await writeActivation(pool, {
      agentId: 'sentinel',
      agentRole: 'SENTINEL',
      wakeupSource: 'PERCEPTION_ALERT',
      zoneId: 'zone.perception',
      plane: 'ACTION',
      summary: 'alert triaged',
      status: 'COMPLETED',
      metrics: noModelMetrics(12),
    });
    // task_id is the sixth parameter; a wake has none and NULL is correct, not an empty string.
    expect(calls[0]!.params[5]).toBeNull();
    expect(calls[0]!.params[8]).toBe(12);
  });
});

describe('mapping a provider usage block', () => {
  it('reads the OpenAI field names', () => {
    const metrics = metricsFromUsage(
      { prompt_tokens: 800, completion_tokens: 200, total_tokens: 1000 },
      1500,
    );
    expect(metrics).toEqual({
      durationMs: 1500,
      promptTokens: 800,
      thinkingTokens: 0,
      outputTokens: 200,
    });
  });

  it('reads the camelCase and input/output variants', () => {
    expect(metricsFromUsage({ promptTokens: 10, completionTokens: 5 }, 1).outputTokens).toBe(5);
    expect(metricsFromUsage({ input_tokens: 7, output_tokens: 3 }, 1).promptTokens).toBe(7);
  });

  it('picks up reasoning tokens from the nested detail block', () => {
    const metrics = metricsFromUsage(
      {
        prompt_tokens: 100,
        completion_tokens: 90,
        completion_tokens_details: { reasoning_tokens: 70 },
      },
      10,
    );
    expect(metrics.thinkingTokens).toBe(70);
    expect(metrics.outputTokens).toBe(90);
  });

  it('splits a total-only report without putting the total in the output count', () => {
    // A provider that reports only a total must not have it duplicated into one column:
    // doing so makes the report claim the model generated its own input.
    const metrics = metricsFromUsage({ total_tokens: 1000 }, 5);
    expect(metrics.outputTokens).toBe(0);
    expect(metrics.promptTokens).toBe(1000);
  });

  it('is zero, not NaN, for a missing or malformed usage block', () => {
    for (const usage of [undefined, null, {}, { prompt_tokens: 'x' }, { total_tokens: -5 }]) {
      const metrics = metricsFromUsage(usage, 0);
      for (const value of Object.values(metrics)) {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('rounds fractional token counts and clamps a negative duration', () => {
    const metrics = metricsFromUsage({ prompt_tokens: 10.6, completion_tokens: 3.2 }, -100);
    expect(metrics.promptTokens).toBe(11);
    expect(metrics.outputTokens).toBe(3);
    expect(metrics.durationMs).toBe(0);
  });
});
