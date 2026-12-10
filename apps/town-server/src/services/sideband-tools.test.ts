/**
 * "对话即设置": an idle manager acts on the town from the chat window.
 *
 * SIDEBAND had no tools at all, so "把默认预算调到 20 万" was acknowledged and never
 * applied — the owner had to file a DIRECTIVE, which creates a task, which is what an
 * idle conversation is not. The gate is the safety argument: an agent with work in
 * flight stays read-only, because a side conversation must never touch a running
 * task's context.
 */
import { describe, expect, it, vi } from 'vitest';

import { canRunChatTools, parseToolArgs, runChatTools } from './chat-tools.js';
import { MAX_SIDEBAND_TURNS, runSidebandToolLoop, sidebandToolsForRole } from './sideband-tools.js';
import type { ToolDefinition } from '@ai-town/model-router';

function tool(name: string): ToolDefinition {
  return { type: 'function', function: { name, description: name, parameters: {} } };
}

describe('the gate that keeps a busy agent read-only', () => {
  const base = { hasSurface: true, toolCount: 3, lifecycleState: 'IDLE', activeTaskId: null };

  it('opens only for an idle agent with no task in flight', () => {
    expect(canRunChatTools(base)).toBe(true);
  });

  it.each([
    ['a task in flight', { ...base, activeTaskId: 'task-1' }],
    ['an agent mid-step', { ...base, lifecycleState: 'ACTIVE_STEP' }],
    ['a dispatched agent', { ...base, lifecycleState: 'DISPATCHED' }],
    ['no tool surface', { ...base, hasSurface: false }],
    ['an empty surface', { ...base, toolCount: 0 }],
  ])('stays closed for %s', (_label, input) => {
    expect(canRunChatTools(input)).toBe(false);
  });
});

describe('tool arguments', () => {
  it('parses an object and refuses anything else without throwing', () => {
    expect(parseToolArgs('{"a":1}')).toEqual({ a: 1 });
    // A provider that emits malformed arguments must not kill the turn: the tool
    // then reports its own validation error and the model can correct itself.
    expect(parseToolArgs('not json')).toEqual({});
    expect(parseToolArgs('[1,2]')).toEqual({});
    expect(parseToolArgs('')).toEqual({});
    expect(parseToolArgs(undefined)).toEqual({});
  });
});

describe('the loop', () => {
  it('runs a tool and returns the sentence the model ends with', async () => {
    const calls: string[] = [];
    const result = await runSidebandToolLoop(
      {
        callModel: vi
          .fn()
          .mockResolvedValueOnce({
            content: '',
            toolCalls: [{ id: 'c1', name: 'update_town_config', args: { key: 'x' } }],
          })
          .mockResolvedValueOnce({ content: '已把预算调到 20 万。', toolCalls: [] }),
        runTool: async (call) => {
          calls.push(call.name);
          return { content: 'ok' };
        },
      },
      { messages: [{ role: 'user', content: '把预算调到 20 万' }], tools: [tool('update_town_config')] },
    );

    expect(calls).toEqual(['update_town_config']);
    expect(result.text).toBe('已把预算调到 20 万。');
    expect(result.toolsUsed).toEqual(['update_town_config']);
    expect(result.capped).toBe(false);
  });

  it('reports a throwing tool to the model instead of failing the turn', async () => {
    const seen: string[] = [];
    const callModel = vi
      .fn()
      .mockImplementationOnce(async () => ({
        content: '',
        toolCalls: [{ id: 'c1', name: 'boom', args: {} }],
      }))
      .mockImplementationOnce(async (input: { messages: ReadonlyArray<{ role: string; content: string }> }) => {
        // The error must arrive as a tool message, not as an exception.
        const last = input.messages[input.messages.length - 1]!;
        seen.push(last.content);
        return { content: '换个办法', toolCalls: [] };
      });

    const result = await runSidebandToolLoop(
      {
        callModel,
        runTool: async () => {
          throw new Error('database refused');
        },
      },
      { messages: [{ role: 'user', content: 'try' }], tools: [tool('boom')] },
    );

    expect(seen[0]).toContain('ERROR');
    expect(seen[0]).toContain('database refused');
    expect(result.text).toBe('换个办法');
  });

  it('the final turn is called without tools so a reply is always produced', async () => {
    const offered: number[] = [];
    const result = await runSidebandToolLoop(
      {
        callModel: async (input) => {
          offered.push(input.tools.length);
          // Always asks for another tool; the loop must still end with a reply.
          return {
            content: `第${String(offered.length)}轮`,
            toolCalls: [{ id: `c${String(offered.length)}`, name: 'peek_town_context', args: {} }],
          };
        },
        runTool: async () => ({ content: 'ok' }),
      },
      { messages: [{ role: 'user', content: 'go' }], tools: [tool('peek_town_context')] },
    );

    expect(offered).toEqual([1, 1, 0]);
    expect(result.capped).toBe(true);
    expect(result.text).toContain('第3轮');
  });

  it('never runs more than the turn cap', async () => {
    let runs = 0;
    await runSidebandToolLoop(
      {
        callModel: async () => ({
          content: '',
          toolCalls: [{ id: `c${String(runs)}`, name: 'peek_town_context', args: {} }],
        }),
        runTool: async () => {
          runs += 1;
          return { content: 'ok' };
        },
      },
      { messages: [{ role: 'user', content: 'loop' }], tools: [tool('peek_town_context')] },
    );
    expect(runs).toBe(MAX_SIDEBAND_TURNS - 1);
  });
});

describe('the rendered reply', () => {
  it('says what ran when the model acted but said nothing', async () => {
    const ran = await runChatTools(
      {
        tools: [tool('dispatch_task')],
        callModel: vi
          .fn()
          .mockResolvedValueOnce({
            content: '',
            toolCalls: [{ id: 'c1', name: 'dispatch_task', args: {} }],
          })
          .mockResolvedValueOnce({ content: '', toolCalls: [] }),
        runTool: async () => ({ content: 'ok' }),
      },
      { agentId: 'mayor', messages: [{ role: 'user', content: '派单' }] },
    );
    // An empty reply reads as a broken chat; naming the action is honest.
    expect(ran.reply).toBe('已执行：dispatch_task');
  });

  it('appends the cap note when the loop was cut short', async () => {
    const ran = await runChatTools(
      {
        tools: [tool('peek_town_context')],
        callModel: async () => ({
          content: '',
          toolCalls: [{ id: 'c1', name: 'peek_town_context', args: {} }],
        }),
        runTool: async () => ({ content: 'ok' }),
      },
      { agentId: 'mayor', messages: [{ role: 'user', content: 'x' }] },
    );
    expect(ran.capped).toBe(true);
    expect(ran.reply).toContain('工具轮次上限');
  });
});

describe('the offered surface', () => {
  it('drops destructive names even when the role may call them', () => {
    const surface = sidebandToolsForRole(
      [tool('dispatch_task'), tool('delete_zone'), tool('cancel_task')],
      () => true,
    );
    expect(surface.map((t) => t.function.name)).toEqual(['dispatch_task']);
  });

  it('keeps the role filter', () => {
    const surface = sidebandToolsForRole(
      [tool('dispatch_task'), tool('peek_town_context')],
      (name) => name === 'peek_town_context',
    );
    expect(surface.map((t) => t.function.name)).toEqual(['peek_town_context']);
  });
});
