import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  feishuChallengeReply,
  parseImIntent,
  parseTelegramUpdate,
  verifyDingtalkSignature,
  verifyImSignature,
  verifyTelegramSecret,
} from './im-callback.js';
import { startTelegramPoller } from './telegram-poller.js';

describe('shared body HMAC', () => {
  it('accepts a correct digest in either form and rejects a changed body', () => {
    const secret = 'shared';
    const raw = '{"approvalId":"ap-1","decision":"APPROVE"}';
    const digest = createHmac('sha256', secret).update(raw, 'utf8').digest('hex');

    expect(verifyImSignature({ rawBody: raw, signatureHeader: digest, secret }).ok).toBe(true);
    expect(verifyImSignature({ rawBody: raw, signatureHeader: `sha256=${digest}`, secret }).ok).toBe(
      true,
    );
    // One changed byte must fail: this is the whole point of the check.
    expect(
      verifyImSignature({ rawBody: `${raw} `, signatureHeader: digest, secret }).ok,
    ).toBe(false);
    expect(verifyImSignature({ rawBody: raw, signatureHeader: undefined, secret }).ok).toBe(false);
  });
});

describe('Feishu URL-verification handshake', () => {  it('echoes the challenge when the token matches', () => {
    const reply = feishuChallengeReply(
      { type: 'url_verification', challenge: 'abc123', token: 'tok' },
      'tok',
    );
    expect(reply).toEqual({ challenge: 'abc123' });
  });

  it('refuses a challenge with the wrong token, and any non-handshake body', () => {
    expect(
      feishuChallengeReply({ type: 'url_verification', challenge: 'x', token: 'wrong' }, 'tok'),
    ).toBeNull();
    expect(feishuChallengeReply({ type: 'event_callback' }, 'tok')).toBeNull();
    expect(feishuChallengeReply({ type: 'url_verification' }, 'tok')).toBeNull();
  });
});

describe('DingTalk timestamp + sign', () => {
  const secret = 'ding-secret';
  const now = 1_700_000_000_000;
  const ts = String(now);
  const sign = createHmac('sha256', secret).update(`${ts}\n${secret}`, 'utf8').digest('base64');

  it('accepts a correctly signed fresh callback', () => {
    expect(verifyDingtalkSignature({ timestamp: ts, sign, secret, nowMs: now })).toEqual({
      ok: true,
    });
  });

  it('rejects a stale timestamp, a bad sign, and a missing pair', () => {
    expect(
      verifyDingtalkSignature({ timestamp: ts, sign, secret, nowMs: now + 7_200_000 }).ok,
    ).toBe(false);
    expect(verifyDingtalkSignature({ timestamp: ts, sign: 'nope', secret, nowMs: now }).ok).toBe(
      false,
    );
    expect(verifyDingtalkSignature({ timestamp: undefined, sign, secret, nowMs: now }).ok).toBe(
      false,
    );
  });
});

describe('Telegram secret token', () => {
  it('accepts the matching header and refuses everything else', () => {
    expect(verifyTelegramSecret({ headerValue: 's3cret', secret: 's3cret' }).ok).toBe(true);
    expect(verifyTelegramSecret({ headerValue: 'other', secret: 's3cret' }).ok).toBe(false);
    expect(verifyTelegramSecret({ headerValue: undefined, secret: 's3cret' }).ok).toBe(false);
  });
});

describe('Telegram update parsing', () => {
  it('reads a button tap as an approval decision', () => {
    expect(
      parseTelegramUpdate({
        update_id: 1,
        callback_query: { data: 'approve:11111111-2222-3333-4444-555555555555' },
      }),
    ).toEqual({ kind: 'APPROVE', approvalId: '11111111-2222-3333-4444-555555555555' });

    expect(parseTelegramUpdate({ callback_query: { data: 'reject:abc' } })).toEqual({
      kind: 'REJECT',
      approvalId: 'abc',
    });
  });

  it('reads the uppercase payload the approval card itself emits', () => {
    // The outbound card uses `APPROVE:<id>`; matching must not depend on case.
    expect(parseTelegramUpdate({ callback_query: { data: 'APPROVE:ap-1' } })).toEqual({
      kind: 'APPROVE',
      approvalId: 'ap-1',
    });
  });

  it('reads a message as chat, and ignores an unrelated update', () => {
    expect(parseTelegramUpdate({ message: { text: '  查一下今天账本  ' } })).toEqual({
      kind: 'CHAT',
      text: '查一下今天账本',
    });
    expect(parseTelegramUpdate({ update_id: 2 })).toBeNull();
  });
});

describe('Feishu interactive button', () => {
  it('reads the action.value object the card button posts back', () => {
    /*
     * A pressed card button arrives as `action.value` — an object, not a string.
     * The parser used to read that field as the approval id directly, so a real tap
     * produced neither an id nor a decision and the card was a dead end.
     */
    expect(parseImIntent('FEISHU', { action: { value: { action: 'APPROVE:ap-1' } } })).toEqual({
      kind: 'APPROVE',
      approvalId: 'ap-1',
    });
    expect(parseImIntent('FEISHU', { action: { value: { action: 'REJECT:ap-1' } } })).toEqual({
      kind: 'REJECT',
      approvalId: 'ap-1',
    });
  });

  it('refuses a payload with no id or an unknown verb', () => {
    expect(parseImIntent('FEISHU', { action: { value: { action: 'APPROVE:' } } })).toBeNull();
    expect(parseImIntent('FEISHU', { action: { value: { action: 'MAYBE:ap-1' } } })).toBeNull();
  });

  it('still accepts a flat body, which the HTTP route also serves', () => {
    expect(parseImIntent('WECOM', { approvalId: 'ap-2', decision: 'APPROVED' })).toEqual({
      kind: 'APPROVE',
      approvalId: 'ap-2',
    });
  });
});

describe('getUpdates poller', () => {
  it('advances the offset past every update and delivers parsed intents once', async () => {
    const calls: string[] = [];
    let round = 0;
    const fetchStub = vi.fn(async (url: string) => {
      calls.push(url);
      round += 1;
      if (round === 1) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              { update_id: 10, message: { text: 'first' } },
              { update_id: 11, callback_query: { data: 'approve:ap-1' } },
              { update_id: 12 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // Second round: same offset must have advanced past 12.
      return new Response(JSON.stringify({ ok: true, result: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchStub);

    const intents: string[] = [];
    const handle = startTelegramPoller({
      token: 't0ken',
      apiBase: 'http://stub.local',
      longPollSeconds: 1,
      onIntent: async (intent) => {
        intents.push(intent.kind);
        return 'ok';
      },
      onError: () => undefined,
    });

    // Two rounds plus the 1s inter-round pause.
    await vi.waitFor(() => expect(round).toBeGreaterThanOrEqual(2), { timeout: 8_000 });
    handle.stop();
    vi.unstubAllGlobals();

    expect(intents).toEqual(['CHAT', 'APPROVE']);
    expect(calls[0]).not.toContain('offset=');
    expect(calls[1]).toContain('offset=13');
  });
});
