import { describe, expect, it } from 'vitest';
import {
  hasMarkerToolCalls,
  recoverToolCalls,
  stripMarkerToolCalls,
} from './marker-tool-calls.js';

/**
 * The real upstream emits these markers instead of `tool_calls`, so this parser
 * is the difference between an agent that acts and one that only talks about
 * acting. The samples below are shapes observed in production traffic.
 */

const SINGLE = `<||DSML|| tool_calls>
<||DSML|| invoke name="peek_town_context">
</||DSML|| invoke>
</||DSML|| tool_calls>`;

const WITH_PARAMS = `<||DSML|| tool_calls>
<||DSML|| invoke name="send_agent_message">
<||DSML|| parameter name="targetAgentId">mayor</||DSML|| parameter>
<||DSML|| parameter name="content">巡检完成</||DSML|| parameter>
<||DSML|| parameter name="urgent">true</||DSML|| parameter>
</||DSML|| invoke>
</||DSML|| tool_calls>`;

describe('recoverToolCalls', () => {
  it('recovers a marker call that declares no tool_calls', () => {
    const calls = recoverToolCalls(SINGLE, 'seed');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.function.name).toBe('peek_town_context');
    expect(calls[0]?.function.arguments).toBe('{}');
    expect(calls[0]?.id).toBe('seed-0');
  });

  it('recovers parameters, coercing obvious scalars', () => {
    const calls = recoverToolCalls(WITH_PARAMS, 'seed');
    expect(calls).toHaveLength(1);
    const args = JSON.parse(calls[0]!.function.arguments) as Record<string, unknown>;
    expect(args['targetAgentId']).toBe('mayor');
    expect(args['content']).toBe('巡检完成');
    expect(args['urgent']).toBe(true);
  });

  it('recovers several calls from one message', () => {
    const two = `${SINGLE}\n${WITH_PARAMS}`;
    const calls = recoverToolCalls(two, 'seed');
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.function.name)).toEqual([
      'peek_town_context',
      'send_agent_message',
    ]);
  });

  it('returns nothing for ordinary prose', () => {
    const calls = recoverToolCalls('我已经完成了巡检，一切正常。', 'seed');
    expect(calls).toHaveLength(0);
  });

  it('returns nothing for an empty message', () => {
    expect(recoverToolCalls('', 'seed')).toHaveLength(0);
  });

  it('coerces numeric parameters', () => {
    const numeric = `<||DSML|| invoke name="peek_town_context">
<||DSML|| parameter name="maxAgents">10</||DSML|| parameter>
</||DSML|| invoke>`;
    const calls = recoverToolCalls(numeric, 'seed');
    const args = JSON.parse(calls[0]!.function.arguments) as Record<string, unknown>;
    expect(args['maxAgents']).toBe(10);
  });
});

describe('stripMarkerToolCalls', () => {
  it('removes the markers so the visible reply has no markup', () => {
    const mixed = `我先查看全镇上下文。\n${SINGLE}\n然后汇报。`;
    const cleaned = stripMarkerToolCalls(mixed);
    expect(cleaned).not.toContain('DSML');
    expect(cleaned).toContain('我先查看全镇上下文');
    expect(cleaned).toContain('然后汇报');
  });

  it('leaves plain prose untouched', () => {
    expect(stripMarkerToolCalls('一切正常')).toBe('一切正常');
  });

  it('handles an empty string', () => {
    expect(stripMarkerToolCalls('')).toBe('');
  });
});

describe('hasMarkerToolCalls', () => {
  it('detects markers', () => {
    expect(hasMarkerToolCalls(SINGLE)).toBe(true);
  });

  it('rejects plain prose', () => {
    expect(hasMarkerToolCalls('没有工具调用')).toBe(false);
  });
});

/** The production stream uses FULL-WIDTH pipes (U+FF5C), not ASCII. */
const FULLWIDTH = `<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="peek_town_context">

</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>`;

describe('full-width pipes (production shape)', () => {
  it('recovers a call written with U+FF5C', () => {
    const calls = recoverToolCalls(FULLWIDTH, 'fw');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.function.name).toBe('peek_town_context');
  });

  it('strips full-width markers from the visible reply', () => {
    const cleaned = stripMarkerToolCalls(FULLWIDTH);
    expect(cleaned).not.toContain('DSML');
    expect(cleaned).not.toContain('｜');
  });

  it('detects full-width markers', () => {
    expect(hasMarkerToolCalls(FULLWIDTH)).toBe(true);
  });
});
