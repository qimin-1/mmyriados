/**
 * Watches `approval_requests` and pushes each pending approval to IM once.
 *
 * Durability (F06 / D52 / D88): `delivery_outbox` is the persistent source of truth
 * for whether an approval card actually left the building, so a process restart does
 * not re-send already-delivered cards and quiet-hours / channel failures retry cleanly.
 */
import type { Pool } from 'pg';
import type { ImNotifier } from '@ai-town/zone-gateway';
import type { TownWebSocketHub } from '../ws/town-hub.js';
import { ensureBusinessIntent, recordDeliveryAttempt } from './delivery-intent-service.js';

export interface ApprovalNotifierDeps {
  pool: Pool;
  imNotifier: ImNotifier;
  wsHub: TownWebSocketHub;
  scrubber: { scrub(input: string): string };
  pollIntervalMs?: number;
}

interface PendingApprovalRow {
  approval_id: string;
  task_id: string | null;
  zone_id: string;
  risk_category: string;
  action_summary: string;
  created_at: Date;
}

export class ApprovalNotifier {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private polling = false;
  /** In-process fast dedup cache; persistent truth lives in `delivery_outbox`. */
  private readonly announced = new Set<string>();
  /** Why the most recent poll delivered nothing; surfaced to the console. */
  private lastUndeliveredReason: string | null = null;

  constructor(private readonly deps: ApprovalNotifierDeps) {}

  getLastUndeliveredReason(): string | null {
    return this.lastUndeliveredReason;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const interval = this.deps.pollIntervalMs ?? 15_000;
    this.timer = setInterval(() => void this.pollOnce(), interval);
    this.timer.unref?.();
    void this.pollOnce();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One scan. Returns how many notifications were sent. */
  async pollOnce(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;

    try {
      const res = await this.deps.pool.query<PendingApprovalRow>(
        `SELECT a.approval_id, a.task_id, a.zone_id, a.risk_category, a.action_summary, a.created_at
           FROM approval_requests a
          WHERE a.status = 'PENDING'
            AND (a.expires_at IS NULL OR a.expires_at > NOW())
            AND NOT EXISTS (
              SELECT 1 FROM delivery_outbox o
               WHERE o.message_key = ('approval:' || a.approval_id::text)
                 AND o.state = 'DELIVERED'
            )
          ORDER BY a.created_at ASC
          LIMIT 200`,
      );

      // Drop ids that are no longer pending so the in-memory cache cannot grow forever.
      const stillPending = new Set(res.rows.map((row) => row.approval_id));
      for (const id of this.announced) {
        if (!stillPending.has(id)) this.announced.delete(id);
      }

      let sent = 0;
      for (const row of res.rows) {
        if (this.announced.has(row.approval_id)) continue;

        const messageKey = `approval:${row.approval_id}`;
        const summary = this.deps.scrubber.scrub(row.action_summary);
        const { intent } = await ensureBusinessIntent(this.deps.pool, {
          businessKey: messageKey,
          purposeRef: 'approval.notify',
          objectRef: `approval:${row.approval_id}`,
          effectKind: 'NOTIFY',
          args: { approvalId: row.approval_id, riskCategory: row.risk_category, zoneId: row.zone_id },
          sourceRef: 'approval-notifier',
        }).catch(() => ({ intent: { intent_id: null } }));

        const result = await this.deps.imNotifier.sendApprovalCard({
          approvalId: row.approval_id,
          riskCategory: row.risk_category,
          actionSummary: summary,
          taskId: row.task_id,
          zoneId: row.zone_id,
          createdAt: row.created_at.toISOString(),
        });

        this.deps.wsHub.publishAlert('APPROVAL_REQUIRED', {
          approvalId: row.approval_id,
          riskCategory: row.risk_category,
          zoneId: row.zone_id,
        });

        if (result.delivered > 0) {
          this.announced.add(row.approval_id);
          sent += 1;
          await recordDeliveryAttempt(this.deps.pool, {
            messageKey,
            channelRef: 'im.default',
            payloadRef: `approval:${row.approval_id}`,
            payloadJson: { riskCategory: row.risk_category, zoneId: row.zone_id },
            intentId: intent.intent_id ?? null,
            state: 'DELIVERED',
          }).catch(() => undefined);
        } else {
          this.lastUndeliveredReason =
            result.reason ?? (result.failed > 0 ? 'ALL_CHANNELS_FAILED' : 'NOT_DELIVERED');
          await recordDeliveryAttempt(this.deps.pool, {
            messageKey,
            channelRef: 'im.default',
            payloadRef: `approval:${row.approval_id}`,
            payloadJson: { riskCategory: row.risk_category, zoneId: row.zone_id },
            intentId: intent.intent_id ?? null,
            state: result.failed > 0 ? 'FAILED' : 'PENDING',
            error: { reason: this.lastUndeliveredReason },
          }).catch(() => undefined);
        }
      }
      return sent;
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'approval notifier failed',
      });
      return 0;
    } finally {
      this.polling = false;
    }
  }
}
