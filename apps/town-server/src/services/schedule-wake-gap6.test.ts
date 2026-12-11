/**
 * Gap 6 (part 3) — a scheduled wake ran with amnesia.
 *
 * The patrol prompt was three literal sentences: no role prompt from `prompt_templates`,
 * no core memory blocks, no facts, no world digest. The executor assembles all four for a
 * normal hop; the wake path assembled none, so a pulse was the one moment the town's
 * agents woke up not knowing who they were or what had happened.
 *
 * The second assertion is about the tool-call replay. `reasoning_content` was dropped from
 * the echoed assistant turn, so a thinking model re-derived its reasoning every round.
 */
import { describe, expect, it, vi } from 'vitest';

import { runScheduledWake } from './schedule-wake.js';

/** A pool that answers the four context reads with recognisable content. */
function contextPool(overrides: { failFacts?: boolean } = {}) {
  const seen: string[] = [];
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const text = sql.replace(/\s+/g, ' ');
      seen.push(text);
      if (text.includes('FROM agents')) {
        return { rows: [{ role: 'ZONE_MANAGER' }], rowCount: 1 };
      }
      if (text.includes('FROM event_queue') || text.includes('FROM tasks')) {
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('FROM prompt_templates')) {
        return {
          rows: [{ active_prompt_text: 'ROLE_PROMPT_TEXT 你是 zone.foundry 的管理者。' }],
          rowCount: 1,
        };
      }
      if (text.includes('FROM agent_core_memory_blocks')) {
        return {
          rows: [{ block_label: 'identity', block_content: 'CORE_BLOCK_TEXT' }],
          rowCount: 1,
        };
      }
      if (text.includes('FROM memories')) {
        if (overrides.failFacts) throw new Error('memories unavailable');
        return { rows: [{ content: 'FACT_TEXT 上次修复用了 realpath 比较' }], rowCount: 1 };
      }
      if (text.includes('FROM archive_events')) {
        return { rows: [{ summary_text: 'DIGEST_TEXT 工单已批准' }], rowCount: 1 };
      }
      if (text.includes('INSERT INTO agent_activation_logs')) {
        return { rows: [], rowCount: 1 };
      }
      void params;
      return { rows: [], rowCount: 0 };
    }),
  };
  return { pool, seen };
}

function makeDeps(pool: unknown, prompts: string[]) {
  return {
    pool: pool as never,
    scrubber: { scrub: (s: string) => s },
    modelRouter: {
      chatCompletion: vi.fn(async (input: { messages: Array<{ content?: string }> }) => {
        prompts.push(input.messages.map((m) => String(m.content ?? '')).join('\n'));
        return { message: { content: '[NOOP]' }, usage: { totalTokens: 10 } };
      }),
    },
  } as never;
}

const INPUT = {
  agentId: 'foundry-architect',
  zoneId: 'zone.foundry',
  wakeReason: 'idle_patrol',
  tokenBudget: 2000,
  kind: 'PATROL',
} as never;

describe('the patrol prompt', () => {
  it('carries the role prompt, core blocks, facts and digest', async () => {
    const { pool } = contextPool();
    const prompts: string[] = [];
    await runScheduledWake(makeDeps(pool, prompts), INPUT);

    expect(prompts.length).toBeGreaterThan(0);
    const prompt = prompts[0]!;
    expect(prompt).toContain('ROLE_PROMPT_TEXT');
    expect(prompt).toContain('CORE_BLOCK_TEXT');
    expect(prompt).toContain('FACT_TEXT');
    expect(prompt).toContain('DIGEST_TEXT');
    // The base instruction survives: the context is additive.
    expect(prompt).toContain('例行巡镇');
  });

  it('reads the manager namespace for a zone manager, not the agent one', async () => {
    const { pool, seen } = contextPool();
    const prompts: string[] = [];
    await runScheduledWake(makeDeps(pool, prompts), INPUT);

    const factsQuery = seen.find((sql) => sql.includes('FROM memories'));
    expect(factsQuery).toBeDefined();
    // The namespace comes from the role, which is what the executor does too.
    expect(factsQuery).not.toContain('agent:foundry-architect');
  });

  it('still runs when the fact store is unreadable', async () => {
    const { pool } = contextPool({ failFacts: true });
    const prompts: string[] = [];
    const result = await runScheduledWake(makeDeps(pool, prompts), INPUT);

    // Degraded, not failed: the patrol still happened.
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts[0]).toContain('ROLE_PROMPT_TEXT');
    expect(result).toBeDefined();
  });
});

describe('the replayed assistant turn', () => {
  it('keeps reasoning_content so a thinking model does not re-derive it', async () => {
    const { pool } = contextPool();
    const messagesSeen: Array<Array<Record<string, unknown>>> = [];
    let round = 0;
    const deps = {
      pool: pool as never,
      scrubber: { scrub: (s: string) => s },
      wsHub: { publishVisual: () => undefined },
      patrolTools: [{ type: 'function', function: { name: 'peek_town_context' } }],
      runPatrolTool: async () => ({ ok: true, content: 'tool ok' }),
      modelRouter: {
        chatCompletion: vi.fn(async (input: { messages: Array<Record<string, unknown>> }) => {
          messagesSeen.push(input.messages.map((m) => ({ ...m })));
          round += 1;
          if (round === 1) {
            return {
              message: {
                content: '',
                reasoning_content: 'REASONING_TEXT 先看状态再决定',
                tool_calls: [
                  { id: 'c1', function: { name: 'peek_town_context', arguments: '{}' } },
                ],
              },
              usage: { totalTokens: 20 },
            };
          }
          return { message: { content: '[NOOP]' }, usage: { totalTokens: 5 } };
        }),
      },
    } as never;

    await runScheduledWake(deps, INPUT);

    // The second request must contain the echoed assistant turn with its reasoning.
    expect(messagesSeen.length).toBeGreaterThanOrEqual(2);
    const second = messagesSeen[1]!;
    const assistant = second.find((m) => m['role'] === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant!['reasoning_content']).toBe('REASONING_TEXT 先看状态再决定');
    expect(assistant!['tool_calls']).toBeDefined();
  });
});
