/**
 * Regression: parameters carrying a `string="true"` attribute.
 *
 * The gateway emits
 *
 *   <｜｜DSML｜｜ parameter name="fileName" string="true">a.txt</｜｜DSML｜｜ parameter>
 *
 * and the original pattern demanded `>` immediately after the quoted name, so
 * every parameter vanished while the call itself was still recovered. The
 * visible symptom was a tool answering "fileName and contentBase64 are required"
 * on every step of an eight-step dispatch.
 *
 * These cases pin the shape and the type attribute's effect on coercion.
 */
import { describe, expect, it } from 'vitest';

import { recoverToolCalls } from './marker-tool-calls.js';

const M = '\uFF5C\uFF5C';

function invoke(name: string, body: string): string {
  return (
    '<' + M + 'DSML' + M + ' calls>\n' +
    '<' + M + 'DSML' + M + ' invoke name="' + name + '">\n' +
    body +
    '\n</' + M + 'DSML' + M + ' invoke>\n' +
    '</' + M + 'DSML' + M + ' calls>'
  );
}

function param(name: string, value: string, attrs = ''): string {
  return (
    '<' + M + 'DSML' + M + ' parameter name="' + name + '"' + attrs + '>' +
    value +
    '</' + M + 'DSML' + M + ' parameter>'
  );
}

describe('parameters with a string attribute', () => {
  it('recovers every parameter when string="true" is present', () => {
    const text = invoke(
      'save_depot_artifact',
      [
        param('fileName', 'gate5.txt', ' string="true"'),
        param('mimeType', 'text/plain', ' string="true"'),
        param('contentBase64', 'Z2F0ZSBmaXZl', ' string="true"'),
      ].join('\n'),
    );

    const calls = recoverToolCalls(text, 'attrs');
    expect(calls).toHaveLength(1);

    const args = JSON.parse(calls[0]!.function.arguments) as Record<string, unknown>;
    expect(args['fileName']).toBe('gate5.txt');
    expect(args['mimeType']).toBe('text/plain');
    expect(args['contentBase64']).toBe('Z2F0ZSBmaXZl');
  });

  it('keeps a numeric-looking string verbatim when declared as a string', () => {
    const text = invoke('t', param('code', '00123', ' string="true"'));
    const args = JSON.parse(recoverToolCalls(text, 'x')[0]!.function.arguments) as Record<string, unknown>;
    // Without the attribute this would coerce to the number 123 and lose the
    // leading zeros, which would break an OTP or an account code.
    expect(args['code']).toBe('00123');
  });

  it('still coerces numbers when no type attribute is given', () => {
    const text = invoke('t', param('count', '42'));
    const args = JSON.parse(recoverToolCalls(text, 'x')[0]!.function.arguments) as Record<string, unknown>;
    expect(args['count']).toBe(42);
  });

  it('handles several attributes in any order', () => {
    const text = invoke(
      't',
      param('flag', 'true', ' required="true" string="false"'),
    );
    const args = JSON.parse(recoverToolCalls(text, 'x')[0]!.function.arguments) as Record<string, unknown>;
    expect(args['flag']).toBe(true);
  });

  it('works with ASCII pipes and a string attribute', () => {
    const text =
      '<||DSML|| invoke name="t">\n' +
      '<||DSML|| parameter name="a" string="true">b</||DSML|| parameter>\n' +
      '</||DSML|| invoke>';
    const calls = recoverToolCalls(text, 'ascii');
    expect(JSON.parse(calls[0]!.function.arguments)).toEqual({ a: 'b' });
  });
});
