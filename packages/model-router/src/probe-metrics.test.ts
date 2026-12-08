/**
 * Regression: probe metrics must fit the columns that store them.
 *
 * `last_tokens_per_sec` is NUMERIC(6,2) — maximum 9999.99 — and
 * `last_latency_ms` is INT. A probe with a tiny prompt and a fast answer yields a
 * throughput no column can hold, and the write threw `numeric field overflow`.
 * That surfaced as an intermittent test failure once the shared database had
 * accumulated probe rows, but the same write runs on every real probe.
 */
import { describe, expect, it, vi } from 'vitest';

import { ModelRouterStore } from './router-store.js';

function capturePool() {
  const writes: unknown[][] = [];
  return {
    writes,
    pool: {
      query: vi.fn(async (_sql: string, params?: unknown[]) => {
        writes.push(params ?? []);
        return { rows: [], rowCount: 1 };
      }),
    } as never,
  };
}

describe('recordProbeMetrics clamping', () => {
  it('clamps throughput to the NUMERIC(6,2) ceiling', async () => {
    const { pool, writes } = capturePool();
    const store = new ModelRouterStore(pool);

    await store.recordProbeMetrics({
      modelId: 'm1',
      latencyMs: 0.4,
      tokensPerSec: 20_000,
      supportsToolCalling: true,
    });

    const [, tokensPerSec] = writes[0]!;
    expect(tokensPerSec).toBe(9999.99);
    // Latency must land in an INT.
    expect(Number.isInteger(writes[0]![0])).toBe(true);
    expect(writes[0]![0]).toBe(0);
  });

  it('rounds to two decimals and integer milliseconds', async () => {
    const { pool, writes } = capturePool();
    const store = new ModelRouterStore(pool);

    await store.recordProbeMetrics({
      modelId: 'm1',
      latencyMs: 12_345.7,
      tokensPerSec: 12.345,
    });

    expect(writes[0]![0]).toBe(12346);
    expect(writes[0]![1]).toBe(12.35);
  });

  it('writes NULL rather than a non-finite number', async () => {
    const { pool, writes } = capturePool();
    const store = new ModelRouterStore(pool);

    await store.recordProbeMetrics({
      modelId: 'm1',
      latencyMs: Number.NaN,
      tokensPerSec: Number.POSITIVE_INFINITY,
    });

    expect(writes[0]![0]).toBeNull();
    expect(writes[0]![1]).toBeNull();
  });

  it('keeps a normal reading untouched', async () => {
    const { pool, writes } = capturePool();
    const store = new ModelRouterStore(pool);

    await store.recordProbeMetrics({
      modelId: 'm1',
      latencyMs: 421,
      tokensPerSec: 53.41,
      supportsToolCalling: true,
    });

    expect(writes[0]![0]).toBe(421);
    expect(writes[0]![1]).toBe(53.41);
  });

  it('treats an explicit null throughput as null', async () => {
    const { pool, writes } = capturePool();
    const store = new ModelRouterStore(pool);

    await store.recordProbeMetrics({ modelId: 'm1', latencyMs: 100, tokensPerSec: null });

    expect(writes[0]![1]).toBeNull();
  });
});
