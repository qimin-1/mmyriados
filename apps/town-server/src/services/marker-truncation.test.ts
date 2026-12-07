/**
 * Tests for the truncated-tool-call detector.
 *
 * The bug this guards: a hop that runs out of tokens inside a DSML block looks
 * exactly like a plain reply, so the loop spends a step on nothing and the
 * reviewer later reports "hit the step limit" with no work done.
 *
 * The marker is built from an explicit escape so the file has no ambiguity about
 * which pipe character it means (U+FF5C, full width, as the gateways emit).
 */
import { describe, expect, it } from 'vitest';

import { dropTruncatedTail, looksTruncatedToolCall } from './marker-truncation.js';
import { readHopResponse } from './executor-hop.js';

const MARK = '<\uFF5C\uFF5CDSML\uFF5C\uFF5C';
const CLOSE_INVOKE = '</\uFF5C\uFF5CDSML\uFF5C\uFF5C invoke>';

function completeCall(): string {
  return (
    MARK +
    ' invoke name="save_depot_artifact">' +
    MARK +
    ' parameter name="fileName">a.txt</' +
    MARK +
    ' parameter>\n' +
    CLOSE_INVOKE
  );
}

describe('looksTruncatedToolCall', () => {
  it('is false for ordinary prose', () => {
    expect(looksTruncatedToolCall('已保存到仓库。')).toBe(false);
  });

  it('is false for a complete call', () => {
    expect(looksTruncatedToolCall(completeCall())).toBe(false);
  });

  it('is true when an invoke is never closed', () => {
    const truncated =
      MARK + ' invoke name="save_depot_artifact">' + MARK + ' parameter name="fileName">a.tx';
    expect(looksTruncatedToolCall(truncated)).toBe(true);
  });

  it('is true when a second call is left open', () => {
    const text =
      MARK +
      ' invoke name="peek_town_context">' +
      CLOSE_INVOKE +
      '\n' +
      MARK +
      ' invoke name="save_depot_arti';
    expect(looksTruncatedToolCall(text)).toBe(true);
  });

  it('recognises ASCII pipes too', () => {
    expect(looksTruncatedToolCall('<||DSML|| invoke name="x">')).toBe(true);
  });

  it('is false for an empty string', () => {
    expect(looksTruncatedToolCall('')).toBe(false);
  });
});

describe('dropTruncatedTail', () => {
  it('keeps the prose written before the marker', () => {
    const text = '我先看一下城镇上下文。\n' + MARK + ' invoke name="peek_town_cont';
    expect(dropTruncatedTail(text)).toBe('我先看一下城镇上下文。');
  });

  it('returns the text unchanged when there is no marker', () => {
    expect(dropTruncatedTail('普通回复')).toBe('普通回复');
  });
});

describe('readHopResponse under truncation', () => {
  it('flags truncation and strips the dangling marker', () => {
    const truncated =
      '准备保存。\n' + MARK + ' invoke name="save_depot_artifact">' + MARK + ' parameter name="fileNa';

    const hop = readHopResponse(
      {
        message: { content: truncated },
        usage: { totalTokens: 4096 },
      },
      'seed',
    );

    expect(hop.toolCalls).toEqual([]);
    expect(hop.truncated).toBe(true);
    expect(hop.content).toBe('准备保存。');
    expect(hop.content).not.toContain('DSML');
  });

  it('does not flag a normal reply', () => {
    const hop = readHopResponse(
      { message: { content: '已完成。' }, usage: { totalTokens: 12 } },
      'seed',
    );
    expect(hop.truncated).toBeUndefined();
    expect(hop.content).toBe('已完成。');
  });

  it('still recovers a complete call as a call, not as a truncation', () => {
    const hop = readHopResponse(
      { message: { content: completeCall() }, usage: { totalTokens: 100 } },
      'seed',
    );
    expect(hop.toolCalls).toHaveLength(1);
    expect(hop.toolCalls[0]!.function.name).toBe('save_depot_artifact');
    expect(hop.truncated).toBeUndefined();
  });

  it('never executes a call from an unterminated marker', () => {
    const truncated =
      MARK + ' invoke name="save_depot_artifact">' + MARK + ' parameter name="fileName">a.tx';
    const hop = readHopResponse(
      { message: { content: truncated }, usage: { totalTokens: 4096 } },
      'seed',
    );
    // This is the dangerous case: the old recoverer returned a call here.
    expect(hop.toolCalls).toEqual([]);
  });
});
