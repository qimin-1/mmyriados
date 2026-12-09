/**
 * 全镇实时环境气象广播卡 — spec §3.3 slot 6 tail, ~800 tokens.
 *
 * Every step's context has a slot for a town-wide ambient digest, and the
 * assembler has always supported it. Nothing produced one, so the slot was
 * empty and every agent worked blind to the rest of the town: an idle worker
 * could not see that the zone it was about to ask for was busy, and a manager
 * could not see that eight tasks were already blocked elsewhere.
 *
 * This is deterministic text from live rows, capped well under the slot's token
 * budget. It costs no model call and cannot describe a state that does not
 * exist; it also names the owner's local time, which is what makes a pulse fire
 * at the right hour rather than at UTC midnight.
 */
import type { Pool } from 'pg';

import { formatBriefStamp } from './scout-brief.js';

export interface WorldDigestInput {
  readonly pool: Pool;
  readonly ownerTimezone?: string;
  readonly now?: Date;
}

const ZONE_LINE_LIMIT = 12;
/** Half of the ~800 token slot: the rest stays for key facts and directives. */
const MAX_DIGEST_CHARS = 1600;

interface ZoneRow {
  zone_id: string;
  runtime_status: string;
  queued: string | number;
}

interface CountRow {
  n: string | number;
}

/**
 * Six narrow statements rather than one wide one.
 *
 * A worker needs the zone list before choosing where to go and a manager needs
 * the town-wide counters; splitting them keeps each statement short enough to
 * read, and lets any one of them fail without taking the whole card down. Each
 * call site passes its own literal, so no statement text is ever assembled from
 * a value.
 */
export async function buildWorldDigest(input: WorldDigestInput): Promise<string> {
  const now = input.now ?? new Date();
  const timeZone = input.ownerTimezone ?? 'Asia/Shanghai';

  const zones = await input.pool
    .query<ZoneRow>(
      "SELECT z.zone_id, z.runtime_status, (SELECT COUNT(*) FROM tasks t WHERE t.target_zone_id = z.zone_id AND t.status = 'QUEUED') AS queued FROM zones z ORDER BY z.zone_id ASC",
    )
    .catch(() => ({ rows: [] as ZoneRow[] }));

  const busyAgentsRes = await input.pool
    .query<CountRow>(
      "SELECT COUNT(*) AS n FROM agents WHERE lifecycle_state = 'ACTIVE_STEP' OR lifecycle_state = 'DISPATCHED'",
    )
    .catch(() => null);
  const runningRes = await input.pool
    .query<CountRow>("SELECT COUNT(*) AS n FROM tasks WHERE status = 'RUNNING'")
    .catch(() => null);
  const blockedRes = await input.pool
    .query<CountRow>(
      "SELECT COUNT(*) AS n FROM tasks WHERE status = 'WAITING_ASYNC' OR status = 'SUSPENDED_QUOTA' OR status = 'SUSPENDED_APPROVAL' OR status = 'SUSPENDED_HUMAN_ASSIST' OR status = 'REJECTED_REWORK'",
    )
    .catch(() => null);
  const approvalsRes = await input.pool
    .query<CountRow>("SELECT COUNT(*) AS n FROM approval_requests WHERE status = 'PENDING'")
    .catch(() => null);
  const campaignsRes = await input.pool
    .query<CountRow>("SELECT COUNT(*) AS n FROM campaigns WHERE status = 'ACTIVE'")
    .catch(() => null);

  const busyAgents = Number(busyAgentsRes?.rows[0]?.n ?? 0);
  const runningTasks = Number(runningRes?.rows[0]?.n ?? 0);
  const blockedTasks = Number(blockedRes?.rows[0]?.n ?? 0);
  const pendingApprovals = Number(approvalsRes?.rows[0]?.n ?? 0);
  const activeCampaigns = Number(campaignsRes?.rows[0]?.n ?? 0);

  const lines: string[] = [
    `【全镇环境广播】${formatBriefStamp(now, timeZone)}`,
    `在岗 ${String(busyAgents)} · 在跑工单 ${String(runningTasks)} · 受阻 ${String(
      blockedTasks,
    )} · 待决审批 ${String(pendingApprovals)} · 活跃战役 ${String(activeCampaigns)}`,
  ];

  const busy = zones.rows.filter((z) => String(z.runtime_status) === 'BUSY');
  const awake = zones.rows.filter((z) => String(z.runtime_status) !== 'OFFLINE');
  lines.push(
    `区域：在线 ${String(awake.length)}/${String(zones.rows.length)} · 忙 ${String(busy.length)}` +
      (busy.length > 0 ? `（${busy.slice(0, 5).map((z) => z.zone_id).join('、')}）` : ''),
  );

  const withQueue = zones.rows.filter((z) => Number(z.queued) > 0).slice(0, ZONE_LINE_LIMIT);
  if (withQueue.length > 0) {
    lines.push('门口排队：' + withQueue.map((z) => `${z.zone_id}(${String(z.queued)})`).join('、'));
  }

  const text = lines.join('\n');
  return text.length > MAX_DIGEST_CHARS ? text.slice(0, MAX_DIGEST_CHARS) : text;
}