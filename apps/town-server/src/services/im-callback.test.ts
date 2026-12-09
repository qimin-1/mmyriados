import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { parseImIntent, verifyImSignature } from './im-callback.js';

/**
 * An IM callback is an unauthenticated HTTP request that can approve work.
 *
 * The two things that must hold: a body whose HMAC does not match is rejected
 * before parsing, and a recognised body maps to exactly one intent. A callback
 * this module cannot understand must produce null, never a default approval.
 */
const SECRET = 'test-signing-secret';

function sign(body: string, secret = SECRET): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

describe('verifyImSignature', () => {
  it('accepts a matching bare hex digest', () => {
    const body = '{"decision":"APPROVED","approvalId":"a1"}';
    expect(verifyImSignature({ rawBody: body, signatureHeader: sign(body), secret: SECRET })).toEqual({
      ok: true,
    });
  });

  it('accepts a prefixed sha256= digest', () => {
    const body = '{"x":1}';
    expect(
      verifyImSignature({ rawBody: body, signatureHeader: `sha256=${sign(body)}`, secret: SECRET }),
    ).toEqual({ ok: true });
  });

  it('rejects a body that changed after signing', () => {
    const original = '{"decision":"REJECTED"}';
    const tampered = '{"decision":"APPROVED"}';
    const result = verifyImSignature({
      rawBody: tampered,
      signatureHeader: sign(original),
      secret: SECRET,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('signature mismatch');
  });

  it('rejects a signature made with the wrong secret', () => {
    const body = '{"x":1}';
    const result = verifyImSignature({
      rawBody: body,
      signatureHeader: sign(body, 'another-secret'),
      secret: SECRET,
    });
    expect(result.ok).toBe(false);
  });

  it('refuses when no signing secret is configured', () => {
    const result = verifyImSignature({ rawBody: '{}', signatureHeader: 'abc', secret: '' });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('no signing secret');
  });

  it('refuses a missing or empty signature', () => {
    expect(verifyImSignature({ rawBody: '{}', signatureHeader: undefined, secret: SECRET }).ok).toBe(
      false,
    );
    expect(verifyImSignature({ rawBody: '{}', signatureHeader: '   ', secret: SECRET }).ok).toBe(
      false,
    );
  });
});

describe('parseImIntent', () => {
  it('maps an approval button to APPROVE', () => {
    expect(parseImIntent('FEISHU', { approvalId: 'a1', decision: 'APPROVED' })).toEqual({
      kind: 'APPROVE',
      approvalId: 'a1',
    });
  });

  it('maps a reject button to REJECT', () => {
    expect(parseImIntent('TELEGRAM', { approval_id: 'a2', verdict: 'REJECT' })).toEqual({
      kind: 'REJECT',
      approvalId: 'a2',
    });
  });

  it('reads the id out of a nested callback payload', () => {
    expect(
      parseImIntent('DINGTALK', { callback_data: { approvalId: 'a3', decision: 'DENY' } }),
    ).toEqual({ kind: 'REJECT', approvalId: 'a3' });
  });

  it('treats free text as a chat message for the mayor', () => {
    expect(parseImIntent('WECOM', { text: '  今天银行余额多少  ' })).toEqual({
      kind: 'CHAT',
      text: '今天银行余额多少',
    });
  });

  it('returns null for a body it cannot classify', () => {
    expect(parseImIntent('FEISHU', { approvalId: 'a4' })).toBeNull();
    expect(parseImIntent('FEISHU', { unrelated: true })).toBeNull();
    expect(parseImIntent('FEISHU', null)).toBeNull();
    expect(parseImIntent('FEISHU', 'not an object')).toBeNull();
  });

  it('does not turn a blank message into a chat intent', () => {
    expect(parseImIntent('WECOM', { text: '    ' })).toBeNull();
  });
});
