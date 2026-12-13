/**
 * Watches `approval_requests` and pushes each pending approval to IM once.
 *
 * Why polling: approvals are created from several unrelated places. A watcher
 * guarantees every new row is announced without requiring each call site to
 * remember to notify — a missed provider there would silently strand a task.
 */
import type { Pool } from 'pg';
import type { ImNotifier } from '@ai-town/zone-gateway';
import type { TownWebSocketHub } from '../ws/town-hub.js';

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
  /** Approval ids already announced; bounded by pruning rows no longer pending. */
  private readonly announced = new Set<string>();
  /** Why the most recent poll delivered nothing; surfaced to the console. */
  private lastUndeliveredReason: string | null = null;

  constructor(private readonly deps: ApprovalNotifierDeps) {}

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
        `SELECT approval_id, task_id, zone_id, risk_category, action_summary, created_at
           FROM approval_requests
          WHERE status = 'PENDING'
          ORDER BY created_at ASC
          LIMIT 50`,
      );

      // Drop ids that are no longer pending so the set cannot grow forever.
      const stillPending = new Set(res.rows.map((row) => row.approval_id));
      for (const id of this.announced) {
        if (!stillPending.has(id)) this.announced.delete(id);
      }

      let sent = 0;
      for (const row of res.rows) {
        if (this.announced.has(row.approval_id)) continue;
        /*
         * Marked only after the send succeeds.
         *
         * The marker used to be set before `sendApprovalCard`, and the catch below did
         * not clear it — so one failed delivery meant that approval card was never
         * retried, and the pruning pass only drops ids that stopped being PENDING.
         * The task then waited for a human who was never told.
         */

        const result = await this.deps.imNotifier.sendApprovalCard({
          approvalId: row.approval_id,
          riskCategory: row.risk_category,
          actionSummary: this.deps.scrubber.scrub(row.action_summary),
          taskId: row.task_id,
          zoneId: row.zone_id,
          createdAt: row.created_at.toISOString(),
        });

        /*
         * In-app first: the console alert is the channel that cannot be "suppressed",
         * so the owner still sees the card during quiet hours.
         */
        this.deps.wsHub.publishAlert('APPROVAL_REQUIRED', {
          approvalId: row.approval_id,
          riskCategory: row.risk_category,
          zoneId: row.zone_id,
        });

        /*
         * Announced only when something actually left the building.
         *
         * A quiet-hours send returns `delivered: 0, suppressed: 1`; treating that as
         * announced meant the card was never retried after the window ended. The next
         * poll retries it because the id never entered the set.
         */
        if (result.delivered > 0) {
          this.announced.add(row.approval_id);
          sent += 1;
        } else {
          this.lastUndeliveredReason =
            result.reason ?? (result.failed > 0 ? 'ALL_CHANNELS_FAILED' : 'NOT_DELIVERED');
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
