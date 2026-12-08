import type { SystemConfigStore } from '@ai-town/kernel-core';
import { expireOtpGrants } from '@ai-town/zone-gateway';
import type { ImNotifier } from '@ai-town/zone-gateway';
import type { Pool } from 'pg';
import type { TownWebSocketHub } from '../ws/town-hub.js';

/**
 * Interval housekeeping that the spec requires but that no request triggers.
 *
 * Three duties, deliberately in one place:
 *   * close expired OTP grants so a suspended task cannot keep accepting codes
 *   * send the morning/evening digest when its window opens
 *   * reap leases whose holder died, so the queue behind that slot moves
 *
 * All are wall-clock driven, so a timer is the honest implementation; none
 * belongs on the event queue because nothing produces an event to fire them.
 */
export interface MaintenanceTickerDeps {
  pool: Pool;
  imNotifier: ImNotifier;
  wsHub: TownWebSocketHub;
  configStore: SystemConfigStore;
  /** Whole-local-time window in the owner's timezone, e.g. 'MORNING' at 09:00. */
  ownerTimezone?: string;
  tickIntervalMs?: number;
  now?: () => Date;
  /**
   * Releases leases past their expiry and wakes the top waiter per zone.
   *
   * Without a periodic caller the reaper was dead code: a process that died
   * holding a slot left the next agent waiting behind it forever.
   */
  reapLeases?: () => Promise<number>;
  /**
   * Retires ephemeral tidal clones that have no work left.
   *
   * `TidalCloneService.retireClone` existed with no caller, so clones piled up
   * until the capacity ceiling refused to spawn any more.
   */
  retireIdleClones?: () => Promise<number>;
}

interface DigestWindow {
  readonly kind: 'MORNING' | 'EVENING';
  /** Local hour the digest becomes due. */
  readonly dueHour: number;
}

const DIGEST_WINDOWS: readonly DigestWindow[] = [
  { kind: 'MORNING', dueHour: 9 },
  { kind: 'EVENING', dueHour: 21 },
];

/** Local date+hour key so a digest is sent at most once per window per day. */
function localDateHourKey(instant: Date, timeZone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(instant);
  const pick = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return {
    date: `${pick('year')}-${pick('month')}-${pick('day')}`,
    hour: Number(pick('hour')) % 24,
  };
}

export class MaintenanceTicker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private lastOtpSweep: { at: string; closed: number } | null = null;
  private lastDigestAt: string | null = null;
  /** `${kind}:${date}` of digests already sent, so restarts do not re-send. */
  private readonly digestsSent = new Set<string>();

  constructor(private readonly deps: MaintenanceTickerDeps) {}

  status(): {
    running: boolean;
    lastOtpSweep: { at: string; closed: number } | null;
    lastDigestAt: string | null;
  } {
    return {
      running: this.running,
      lastOtpSweep: this.lastOtpSweep,
      lastDigestAt: this.lastDigestAt,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const interval = this.deps.tickIntervalMs ?? 60_000;
    this.timer = setInterval(() => void this.tick(), interval);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.sweepOtpGrants();
      await this.reapExpiredLeases();
      await this.retireClones();
      await this.maybeSendDigest();
    } finally {
      this.ticking = false;
    }
  }

  /** The tide going out: clones with nothing left to do go home. */
  private async retireClones(): Promise<void> {
    if (!this.deps.retireIdleClones) return;
    try {
      const retired = await this.deps.retireIdleClones();
      if (retired > 0) {
        this.deps.wsHub.publishVisual('TIDAL_CLONES_RETIRED', { count: retired });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'clone retirement failed',
      });
    }
  }

  private async reapExpiredLeases(): Promise<void> {
    if (!this.deps.reapLeases) return;
    try {
      const reaped = await this.deps.reapLeases();
      if (reaped > 0) {
        this.deps.wsHub.publishVisual('LEASE_REAPED', { count: reaped });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'lease reaper failed',
      });
    }
  }

  private async sweepOtpGrants(): Promise<void> {
    try {
      const closed = await expireOtpGrants(this.deps.pool);
      this.lastOtpSweep = { at: new Date().toISOString(), closed };
      if (closed > 0) {
        this.deps.wsHub.publishVisual('OTP_GRANTS_EXPIRED', { closed });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'otp sweep failed',
      });
    }
  }

  private async maybeSendDigest(): Promise<void> {
    const enabled = await this.deps.configStore
      .getValue('im.digest_enabled')
      .catch(() => false);
    if (!enabled) return;

    const timeZone = this.deps.ownerTimezone ?? 'Asia/Shanghai';
    const now = this.deps.now ? this.deps.now() : new Date();
    const { date, hour } = localDateHourKey(now, timeZone);

    // Afternoon is the evening window's earliest slot; pick the latest window
    // whose due hour has passed so a restart at 15:00 still sends the morning one.
    const due = DIGEST_WINDOWS.filter((w) => hour >= w.dueHour).sort(
      (a, b) => b.dueHour - a.dueHour,
    )[0];
    if (!due) return;

    const key = `${due.kind}:${date}`;
    if (this.digestsSent.has(key)) return;
    this.digestsSent.add(key);

    const snapshot = await this.buildDigestLines();
    const result = await this.deps.imNotifier.sendDigest({
      kind: due.kind,
      headline: `${date} · 全镇运行摘要`,
      lines: snapshot,
    });
    this.lastDigestAt = new Date().toISOString();

    this.deps.wsHub.publishAlert('DIGEST_SENT', {
      kind: due.kind,
      delivered: result.delivered,
      reason: result.reason ?? null,
    });

    // Keep the set from growing across days.
    if (this.digestsSent.size > 8) {
      for (const sent of [...this.digestsSent]) {
        if (!sent.endsWith(date)) this.digestsSent.delete(sent);
      }
    }
  }

  private async buildDigestLines(): Promise<string[]> {
    const zones = await this.deps.pool.query<{ online: string; total: string }>(
      `SELECT COUNT(*) FILTER (WHERE runtime_status = 'ONLINE')::text AS online,
              COUNT(*)::text AS total
         FROM zones`,
    );
    const tasks = await this.deps.pool.query<{ status: string; cnt: string }>(
      `SELECT status, COUNT(*)::text AS cnt
         FROM tasks
        WHERE created_at > NOW() - INTERVAL '24 hours'
        GROUP BY status`,
    );
    const concierge = await this.deps.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM life_concierge_items
        WHERE status <> 'DONE' AND next_due_at IS NOT NULL AND next_due_at <= NOW() + INTERVAL '3 days'`,
    );

    const zoneRow = zones.rows[0];
    const taskSummary =
      tasks.rows.length === 0
        ? '近 24h 无新工单'
        : tasks.rows.map((r: { status: string; cnt: string }) => `${r.status}×${r.cnt}`).join(' · ');
    return [
      `区域：${zoneRow?.online ?? '0'}/${zoneRow?.total ?? '0'} 在线`,
      `工单：${taskSummary}`,
      `生活代办：${concierge.rows[0]?.cnt ?? '0'} 项 3 天内到期`,
    ];
  }
}
