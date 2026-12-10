/**
 * IM channel contracts.
 *
 * A channel is a thin transport: it renders a message and posts it. Policy
 * (quiet hours, rate limiting) lives in the notifier, not in each adapter, so a
 * new provider cannot forget to honour the owner's night window.
 */
export type ImChannelKind = 'FEISHU' | 'WECOM' | 'DINGTALK' | 'TELEGRAM' | 'BARK';

export interface ApprovalCardInput {
  approvalId: string;
  riskCategory: string;
  actionSummary: string;
  taskId: string | null;
  zoneId: string;
  createdAt: string;
}

export interface DigestInput {
  /** 'MORNING' | 'EVENING' */
  kind: 'MORNING' | 'EVENING';
  headline: string;
  lines: string[];
}

/**
 * One tappable action on an approval card.
 *
 * `data` is what the provider echoes back when the button is pressed, and it is the
 * same `APPROVE:<id>` / `REJECT:<id>` string the inbound parser reads. A channel
 * that cannot carry buttons ignores this rather than rendering a dead control.
 */
export interface ImAction {
  readonly label: string;
  readonly data: string;
  /** Providers with built-in button styles (Feishu, DingTalk) use this tone. */
  readonly tone: 'approve' | 'reject';
}

export interface ImMessage {
  title: string;
  /** Plain-text body; adapters wrap it in their own card format. */
  body: string;
  /**
   * Marks a message that must be delivered even during quiet hours
   * (approval cards and screen-assist requests qualify).
   */
  urgent: boolean;
  /**
   * Buttons to render, when the message is an approval card and the channel can
   * carry them. A card that only prints a curl command is a card the owner cannot
   * act on from the chat app, which is the whole point of sending it there.
   */
  actions?: readonly ImAction[];
}

export interface ImChannel {
  readonly kind: ImChannelKind;
  /** Returns ok=false with a short detail when delivery failed. */
  send(message: ImMessage): Promise<{ ok: boolean; detail?: string }>;
}

export interface ImChannelConfig {
  kind: ImChannelKind;
  /** Vault alias holding the webhook URL or bot token. */
  secretAlias: string;
  /** Extra provider-specific values (chat id, etc.). Never a secret. */
  options?: Record<string, string>;
}
