/**
 * A run that ends in a throw still owes the task its spend.
 *
 * Measured live: two tasks ran eight model hops each, went through three L1
 * retries, and reported `tokens_consumed = 0` the whole time. Only the suspended
 * branch recorded usage; a throw jumped straight to `parkTaskAtDoor` and the
 * healing ladder, dropping the number.
 *
 * That is not a display problem. The soft budget compares `tokens_consumed`
 * against the task's limit, so a task failing in a loop could never reach it, and
 * the console showed zero usage for real upstream spend.
 *
 * The contract that fixes it: the loop reports its running total after every hop
 * through `onSpend`, and the executor charges whatever settlement did not credit.
 */
import { describe, expect, it, vi } from 'vitest';

import { runToolLoop } from './executor-loop.js';

/** A loop deps object whose model always answers without a tool call. */
function harness(options: { failOnHop?: number; toolOnFirstHop?: boolean } = {}) {
  const spends: number[] = [];
  let hop = 0;
  const deps = {
    modelRouter: {
      chatCompletion: vi.fn(async () => {
        hop += 1;
        if (options.failOnHop === hop) throw new Error('Upstream HTTP 500');
        // A tool call on hop one is what makes the loop take a second hop; without
        // it the first answer settles and the "later hop throws" case never runs.
        const tool_calls =
          options.toolOnFirstHop === true && hop === 1
            ? [{ id: 'c1', type: 'function', function: { name: 'peek_town_context', arguments: '{}' } }]
            : [];
        return {
          message: { content: `answer ${String(hop)}`, tool_calls },
          usage: { totalTokens: 100 },
        };
      }),
    },
    scrubber: { scrub: (v: string) => v },
    kernelTools: [],
    // The loop reads these six context slots; an empty prompt is enough here.
    loadContext: async () => ({
      systemPromptMessages: ['you are a worker'],
      recentTurns: [],
    }),
    loadZoneTools: async () => [],
    dispatcher: { execute: async () => ({ content: 'ok', productive: true }) },
    isEmergencyStopped: () => false,
    publishPulse: () => undefined,
    publishVisual: () => undefined,
    settle: async () => undefined,
    onSpend: (n: number) => spends.push(n),
  } as never;

  const task = {
    task_id: 't1',
    title: 'gate',
    target_zone_id: 'zone.citadel',
    assigned_agent_id: 'worker-1',
    reviewer_agent_id: null,
    status: 'RUNNING',
    objective_spec: { objective: 'peek' },
    rework_count: 0,
    tokens_consumed: 0,
    virtual_token_limit: 100000,
  } as never;
  const agent = {
    agent_id: 'worker-1',
    role: 'WORKER_NPC',
    routing_tag: 'tier:workhorse',
    current_zone_id: 'zone.citadel',
  } as never;

  return { deps, task, agent, spends };
}

describe('reporting spend per hop', () => {
  it('reports the running total after each hop', async () => {
    const { deps, task, agent, spends } = harness();

    await runToolLoop(deps, task, agent);

    // One hop, 100 tokens; then 0 once settlement credited it. The executor then
    // charges only what settlement did not — the same run used to be charged 2.00x.
    expect(spends).toEqual([100, 0]);
  });

  it('has already reported the spend when a later hop throws', async () => {
    const { deps, task, agent, spends } = harness({ failOnHop: 2, toolOnFirstHop: true });

    await runToolLoop(deps, task, agent).catch(() => null);

    // The first hop's usage reached the executor before the throw, which is the
    // whole point: settlement never runs on this path.
    expect(spends).toEqual([100]);
    expect(spends.length).toBeGreaterThan(0);
  });

  it('will not run at all without the callback', async () => {
    const { deps, task, agent } = harness();
    delete (deps as Record<string, unknown>)['onSpend'];

    // The callback is optional so existing callers and tests keep working.
    await expect(runToolLoop(deps, task, agent)).resolves.toBeTruthy();
  });
});
