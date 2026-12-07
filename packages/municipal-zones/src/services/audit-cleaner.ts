import type { Pool } from 'pg';

export interface AuditCleanupResult {
  readonly deletedEvents: number;
  readonly deletedLeases: number;
  readonly retentionDays: number;
  readonly cleanedAt: string;
}

/**
 * Daily 04:00 audit table maintenance:
 * prunes finished `event_queue` rows (`DONE`/`DEAD_LETTER`) and released `zone_leases`
 * older than `retentionDays` (default 7 days).
 */
export async function runDailyAuditCleanup(
  pool: Pool,
  retentionDays = 7,
): Promise<AuditCleanupResult> {
  const days = Math.max(1, Math.floor(retentionDays));

  const evRes = await pool.query(
    `DELETE FROM event_queue
     WHERE status IN ('DONE', 'DEAD_LETTER')
       AND COALESCE(processed_at, created_at) < NOW() - make_interval(days => $1)`,
    [days],
  );

  const leaseRes = await pool.query(
    `DELETE FROM zone_leases
     WHERE released_at IS NOT NULL
       AND released_at < NOW() - make_interval(days => $1)`,
    [days],
  );

  return {
    deletedEvents: evRes.rowCount ?? 0,
    deletedLeases: leaseRes.rowCount ?? 0,
    retentionDays: days,
    cleanedAt: new Date().toISOString(),
  };
}
