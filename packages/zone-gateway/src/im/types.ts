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

export interface ImMessage {
  title: string;
  /** Plain-text body; adapters wrap it in their own card format. */
  body: string;
  /**
   * Marks a message that must be delivered even during quiet hours
   * (approval cards and screen-assist requests qualify).
   */
  urgent: boolean;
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
