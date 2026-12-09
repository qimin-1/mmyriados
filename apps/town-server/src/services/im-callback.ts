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

  const approvalId = firstString([
    record['approvalId'],
    record['approval_id'],
    (record['action'] as Record<string, unknown> | undefined)?.['value'],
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

function firstString(values: readonly unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return '';
}