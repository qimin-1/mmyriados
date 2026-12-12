/**
 * A stop that cannot finish is a stop that never happened.
 *
 * Measured on x79: every restart ended in `stop-sigterm timed out. Killing.` and
 * `status=9/KILL`, with nothing in the log — the handler awaited nine subsystems in sequence
 * with no bound and no reporting. These tests pin the two properties that fix it: a wedged
 * step is reported and skipped rather than blocking the walk, and the walk always reaches an
 * exit.
 */
import { describe, expect, it } from 'vitest';

import { installShutdownHandlers, type ShutdownTargets } from './shutdown-hooks.js';

function targets(overrides: Partial<ShutdownTargets> = {}) {
  return {
    closeHttp: async () => undefined,
    stopLoops: () => undefined,
    stopEventQueue: async () => undefined,
    shutdownSupervisor: async () => undefined,
    endPool: async () => undefined,
    ...overrides,
  } satisfies ShutdownTargets;
}

function harness(options: { stepBudgetMs?: number; deadlineMs?: number } = {}) {
  const lines: string[] = [];
  const exits: number[] = [];
  const { shutdown } = installShutdownHandlers(targets(), {
    log: (line) => lines.push(line),
    exit: (code) => exits.push(code),
    ...options,
  });
  return { lines, exits, shutdown };
}

describe('shutdown walk', () => {
  it('reports every step and completes', async () => {
    const h = harness();
    await h.shutdown();
    const parsed = h.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed[0]?.['msg']).toBe('shutdown begin');
    expect(parsed.at(-1)?.['msg']).toBe('shutdown complete');
    const labels = parsed.filter((p) => p['msg'] === 'shutdown step ok').map((p) => p['label']);
    expect(labels).toEqual(['http', 'loops', 'eventQueue', 'supervisor', 'pool']);
  });

  it('skips a wedged step instead of blocking the walk', async () => {
    /*
     * This is the measured failure: one await that never resolves. Before the fix the whole
     * handler waited until systemd SIGKILLed the process.
     */
    const lines: string[] = [];
    const exits: number[] = [];
    const { shutdown } = installShutdownHandlers(
      targets({
        // Never resolves: the wedged subsystem.
        closeHttp: () => new Promise<void>(() => undefined),
      }),
      { stepBudgetMs: 30, log: (line) => lines.push(line), exit: (code) => exits.push(code) },
    );

    await shutdown();
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const httpFailed = parsed.find((p) => p['label'] === 'http');
    expect(httpFailed?.['msg']).toBe('shutdown step failed');
    expect(String(httpFailed?.['reason'])).toContain('30ms');
    // The walk continued: the later steps still ran.
    expect(parsed.some((p) => p['label'] === 'pool' && p['msg'] === 'shutdown step ok')).toBe(true);
    expect(parsed.at(-1)?.['msg']).toBe('shutdown complete');
  });

  it('is idempotent: a repeated signal does not restart the walk', async () => {
    let httpCalls = 0;
    const lines: string[] = [];
    const { shutdown } = installShutdownHandlers(
      targets({
        closeHttp: async () => {
          httpCalls += 1;
        },
      }),
      { log: (line) => lines.push(line), exit: () => undefined },
    );
    await Promise.all([shutdown(), shutdown()]);
    expect(httpCalls).toBe(1);
  });
});
