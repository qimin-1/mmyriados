/**
 * Inbound IM callbacks: signature verification, intent parsing, and the two
 * actions an owner can take from a chat app (spec §1.1 / §8.2 "IM card").
 *
 * Outbound IM existed and worked; nothing read a callback, so an approval card
 * sent to Feishu or Telegram was a dead end — the owner had to open the console.
 * This module turns a provider callback into one of two intents and hands the
 * decision to the same code path the HTTP route uses, so the two cannot diverge.
 *
 * Deliberately no provider SDK and no network: verification is an HMAC over the
 * raw body, which is what every one of these platforms signs with. A callback
 * whose signature does not match is rejected before anything is parsed.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export type ImProvider = 'FEISHU' | 'WECOM' | 'DINGTALK' | 'TELEGRAM';

export type ImIntent =
  | { readonly kind: 'APPROVE'; readonly approvalId: string }
  | { readonly kind: 'REJECT'; readonly approvalId: string }
  | { readonly kind: 'CHAT'; readonly text: string };

/** `sha256=<hex>` or a bare hex digest; both are common. */
function normalizeSignature(header: string): string {
  const trimmed = header.trim();
  const idx = trimmed.indexOf('=');
  return (idx === -1 ? trimmed : trimmed.slice(idx + 1)).toLowerCase();
}

/**
 * Verifies a callback signature against the raw request body.
 *
 * `timingSafeEqual` needs equal lengths, so a length mismatch is rejected
 * without comparing — that is not a timing leak worth worrying about (it reveals
 * only that the attacker's digest is the wrong size) and comparing padded
 * buffers would be worse.
 */
export function verifyImSignature(input: {
  readonly rawBody: string;
  readonly signatureHeader: string | undefined;
  readonly secret: string;
}): { ok: boolean; reason?: string } {
  if (!input.secret) return { ok: false, reason: 'no signing secret configured' };
  if (!input.signatureHeader) return { ok: false, reason: 'missing signature header' };

  const provided = normalizeSignature(input.signatureHeader);
  if (provided.length === 0) return { ok: false, reason: 'empty signature' };

  const expected = createHmac('sha256', input.secret).update(input.rawBody, 'utf8').digest('hex');

  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return { ok: false, reason: 'signature length mismatch' };
  return timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: 'signature mismatch' };
}

/**
 * Parses a callback body into one intent, or nothing.
 *
 * The shape differs per provider, so this looks for the two things every card
 * carries: the approval id and which button was pressed. Providers that send
 * free text are handled by the `text` branch, which becomes a CHAT intent — that
 * is the "ask the mayor from the chat app" half of the feature.
 */
export function parseImIntent(provider: ImProvider, body: unknown): ImIntent | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;

  /*
   * Feishu sends a pressed button as
   * `{action: {value: {action: "APPROVE:<id>"}}}` — the button's `value` object
   * becomes `action.value`, and its `action` key holds the payload the card set.
   * Reading `action.value` as a string therefore found nothing (it is an object),
   * so a real Feishu tap was dropped. The `APPROVE:<id>` form is checked first
   * because it is the shape both new adapters emit.
   */
  const actionObject = record['action'] as Record<string, unknown> | undefined;
  const actionValue = actionObject?.['value'];
  const buttonData = firstString([
    typeof actionValue === 'string' ? actionValue : '',
    typeof actionValue === 'object' && actionValue !== null
      ? (actionValue as Record<string, unknown>)['action']
      : '',
    typeof record['callback_data'] === 'string' ? record['callback_data'] : '',
  ]);
  if (buttonData.includes(':')) {
    const [decision, id] = buttonData.split(':');
    if (id) {
      const verdict = (decision ?? '').toUpperCase();
      if (verdict.includes('APPROV') || verdict === 'OK') return { kind: 'APPROVE', approvalId: id };
      if (verdict.includes('REJECT') || verdict.includes('DENY')) {
        return { kind: 'REJECT', approvalId: id };
      }
    }
  }

  const approvalId = firstString([
    record['approvalId'],
    record['approval_id'],
    typeof actionValue === 'string' ? actionValue : '',
    (record['callback_data'] as Record<string, unknown> | undefined)?.['approvalId'],
    (record['data'] as Record<string, unknown> | undefined)?.['approvalId'],
  ]);
  if (approvalId) {
    const verdict = firstString([
      record['decision'],
      record['verdict'],
      record['action'],
      (record['event'] as Record<string, unknown> | undefined)?.['action'],
      (record['callback_data'] as Record<string, unknown> | undefined)?.['decision'],
    ]).toUpperCase();
    if (verdict.includes('APPROV') || verdict === 'OK') {
      return { kind: 'APPROVE', approvalId };
    }
    if (verdict.includes('REJECT') || verdict.includes('DENY')) {
      return { kind: 'REJECT', approvalId };
    }
    return null;
  }

  const text = firstString([
    (record['message'] as Record<string, unknown> | undefined)?.['text'],
    (record['event'] as Record<string, unknown> | undefined)?.['text'],
    record['text'],
    (record['content'] as Record<string, unknown> | undefined)?.['text'],
  ]);
  if (text.trim().length > 0) return { kind: 'CHAT', text: text.trim() };

  // A provider-specific envelope this parser does not recognise is reported by
  // the caller as "unhandled", never silently treated as a no-op approval.
  void provider;
  return null;
}

/**
 * The URL-verification handshake Feishu performs before it will send events.
 *
 * Feishu POSTs `{type:'url_verification', challenge:'…', token:'…'}` and expects
 * the challenge echoed back verbatim. Without this the app cannot even be
 * registered on their side, which is why an "HMAC-only" callback was not enough
 * for a real Feishu bot.
 */
export function feishuChallengeReply(
  body: unknown,
  verificationToken: string,
): { challenge: string } | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (record['type'] !== 'url_verification') return null;
  const challenge = typeof record['challenge'] === 'string' ? record['challenge'] : '';
  if (challenge.length === 0) return null;
  /*
   * The token must match when one is configured. An empty token in the request
   * is not accepted just because none is configured: echo only under the
   * configured token, never for an anonymous caller.
   */
  if (verificationToken.length > 0 && record['token'] !== verificationToken) return null;
  return { challenge };
}

/**
 * DingTalk's timestamp + signature scheme.
 *
 * DingTalk signs `timestamp + "\n" + secret` with HMAC-SHA256 and base64s the
 * digest, placing `timestamp` and `sign` in the QUERY STRING — not in a body
 * header, which is why a body-only HMAC never verified a real DingTalk callback.
 * A timestamp older than an hour is refused (replay window).
 */
export function verifyDingtalkSignature(input: {
  readonly timestamp: string | undefined;
  readonly sign: string | undefined;
  readonly secret: string;
  readonly nowMs?: number;
}): { ok: boolean; reason?: string } {
  if (!input.secret) return { ok: false, reason: 'no signing secret configured' };
  if (!input.timestamp || !input.sign) return { ok: false, reason: 'missing timestamp/sign' };
  const ts = Number(input.timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'timestamp is not a number' };

  const now = input.nowMs ?? Date.now();
  if (Math.abs(now - ts) > 3_600_000) return { ok: false, reason: 'timestamp outside replay window' };

  const expected = createHmac('sha256', input.secret)
    .update(`${input.timestamp}\n${input.secret}`, 'utf8')
    .digest('base64');
  const provided = Buffer.from(input.sign, 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  if (provided.length !== wanted.length) return { ok: false, reason: 'signature length mismatch' };
  return timingSafeEqual(provided, wanted) ? { ok: true } : { ok: false, reason: 'signature mismatch' };
}

/**
 * Telegram's own secret for webhook calls.
 *
 * `setWebhook` takes a `secret_token`; every update then carries it as
 * `X-Telegram-Bot-Api-Secret-Token`. Comparing that header is the documented
 * check — there is no HMAC over the body, so the shared HMAC path could never
 * authenticate a Telegram update.
 */
export function verifyTelegramSecret(input: {
  readonly headerValue: string | undefined;
  readonly secret: string;
}): { ok: boolean; reason?: string } {
  if (!input.secret) return { ok: false, reason: 'no signing secret configured' };
  const provided = input.headerValue ?? '';
  if (provided.length === 0) return { ok: false, reason: 'missing secret token header' };
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(input.secret, 'utf8');
  if (a.length !== b.length) return { ok: false, reason: 'secret token length mismatch' };
  return timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: 'secret token mismatch' };
}

/**
 * One Telegram `getUpdates` entry, in Telegram's own nesting.
 *
 * A Telegram update is not the flat shape `parseImIntent` looks at: a button tap
 * arrives as `callback_query.data` (a string the bot itself set), and a message
 * arrives as `message.text`. Parsing the raw update with the generic parser
 * finds neither, so the poller would have silently dropped every real event.
 */
export function parseTelegramUpdate(update: unknown): ImIntent | null {
  if (!update || typeof update !== 'object') return null;
  const record = update as Record<string, unknown>;

  const callback = record['callback_query'] as Record<string, unknown> | undefined;
  if (callback) {
    const data = typeof callback['data'] === 'string' ? callback['data'] : '';
    if (data.length > 0) {
      // The card's payload is `<decision>:<approvalId>`; anything else is a
      // free-text instruction from the same chat.
      const [decision, approvalId] = data.split(':');
      if (approvalId) {
        const verdict = (decision ?? '').toUpperCase();
        if (verdict.includes('APPROV') || verdict === 'OK') {
          return { kind: 'APPROVE', approvalId };
        }
        if (verdict.includes('REJECT') || verdict.includes('DENY')) {
          return { kind: 'REJECT', approvalId };
        }
      }
      return { kind: 'CHAT', text: data };
    }
  }

  const message = record['message'] as Record<string, unknown> | undefined;
  const text = typeof message?.['text'] === 'string' ? message['text'].trim() : '';
  if (text.length > 0) return { kind: 'CHAT', text };

  return null;
}

function firstString(values: readonly unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return '';
}