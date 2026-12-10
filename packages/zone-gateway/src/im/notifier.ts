/**
 * IM notifier: renders messages, enforces quiet hours, fans out to channels.
 *
 * Urgent messages (approval cards, screen-assist requests) bypass quiet hours —
 * suppressing those would stall a task until morning, which the spec forbids.
 */
import type { ApprovalCardInput, DigestInput, ImChannel, ImMessage } from './types.js';
import { isQuietNow, parseQuietHours, type QuietWindow } from './quiet-hours.js';

export interface NotifierDeps {
  channels: ImChannel[];
  quietHoursSpec: string;
  ownerTimezone: string;
  now?: () => Date;
  /** Called when a channel reports failure, so the caller can surface it. */
  onChannelError?: (kind: string, detail: string) => void;
}

export interface SendResult {
  delivered: number;
  suppressed: number;
  failed: number;
  /** Why nothing was delivered, when applicable. */
  reason?: 'QUIET_HOURS' | 'NO_CHANNELS';
}

export class ImNotifier {
  private window: QuietWindow | null;
  private channels: readonly ImChannel[];

  constructor(private readonly deps: NotifierDeps) {
    this.window = parseQuietHours(deps.quietHoursSpec);
    this.channels = [...deps.channels];
  }

  /**
   * Replaces the live channel set without a restart.
   *
   * The notifier was built once at boot, so saving channels in the console
   * answered "applies after restart" and an operator who had just configured a
   * bot could not send a test card from the same screen. The quiet-hours window
   * is re-parsed here too, because it is edited on the same form.
   */
  reload(input: { channels?: ImChannel[]; quietHoursSpec?: string }): void {
    if (input.channels) this.channels = [...input.channels];
    if (input.quietHoursSpec !== undefined) {
      this.window = parseQuietHours(input.quietHoursSpec);
    }
  }

  /** Channel kinds currently loaded; lets the console show what is actually live. */
  loadedKinds(): string[] {
    return this.channels.map((channel) => channel.kind);
  }

  /** True when a non-urgent message would currently be suppressed. */
  inQuietHours(): boolean {
    if (!this.window) return false;
    const instant = this.deps.now ? this.deps.now() : new Date();
    return isQuietNow(this.window, instant, this.deps.ownerTimezone);
  }

  async send(message: ImMessage): Promise<SendResult> {
    if (this.channels.length === 0) {
      return { delivered: 0, suppressed: 0, failed: 0, reason: 'NO_CHANNELS' };
    }
    if (!message.urgent && this.inQuietHours()) {
      return {
        delivered: 0,
        suppressed: this.channels.length,
        failed: 0,
        reason: 'QUIET_HOURS',
      };
    }

    let delivered = 0;
    let failed = 0;
    for (const channel of this.channels) {
      const result = await channel.send(message);
      if (result.ok) {
        delivered += 1;
      } else {
        failed += 1;
        this.deps.onChannelError?.(channel.kind, result.detail ?? 'unknown');
      }
    }
    return { delivered, suppressed: 0, failed };
  }

  async sendApprovalCard(card: ApprovalCardInput): Promise<SendResult> {
    /*
     * The buttons are the point of an IM approval card. Without them the owner had
     * to read a curl command on a phone, open a console, and paste a URL — which is
     * how an "approval" that could have taken one tap instead waited until morning.
     *
     * The data strings match what `parseImIntent` looks for (`APPROVE:`/`REJECT:`);
     * the curl lines stay as a fallback for channels that render text only.
     */
    return this.send({
      title: `待审批 · ${card.riskCategory}`,
      body: [
        `事项：${card.actionSummary}`,
        `区域：${card.zoneId}`,
        card.taskId ? `工单：${card.taskId}` : '',
        `提交：${card.createdAt}`,
      ]
        .filter(Boolean)
        .join('\n'),
      urgent: true,
      actions: [
        { label: '批准', data: `APPROVE:${card.approvalId}`, tone: 'approve' },
        { label: '驳回', data: `REJECT:${card.approvalId}`, tone: 'reject' },
      ],
    });
  }

  async sendDigest(digest: DigestInput): Promise<SendResult> {
    // Digests are informational: quiet hours apply.
    return this.send({
      title: digest.kind === 'MORNING' ? 'AI Town 晨报' : 'AI Town 晚报',
      body: [digest.headline, '', ...digest.lines].join('\n'),
      urgent: false,
    });
  }
}
