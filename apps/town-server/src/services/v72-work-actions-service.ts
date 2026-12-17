/**
 * Real domain execution for V7.2 tasks, schedules, zone exports, messages, and agent handovers.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { estimateMinCronIntervalMinutes, nextCronRunAfter, parseCronExpression } from '@ai-town/kernel-core';
import type { Pool } from 'pg';
import { enqueueAgentInbox, withdrawAgentInbox } from './agent-inbox-service.js';
import { issueReviewEvidence } from './autonomy-evidence-service.js';
import { finishWorkSegment, recordMaterialUsage, releaseResourceHolds, releaseTaskSlots, settleMaterialUsage } from './runtime-leases-service.js';
import type { TownServerContext } from '../context.js';

export function previewScheduleSpec(
  cronExpr: string,
  timeZone: string,
  mode: string,
  runAtRaw?: unknown,
): { ok: true; nextRuns: string[]; minIntervalMinutes: number | null } | { ok: false; statusCode: number; error: string; message: string } {
  if (mode === 'ONCE' || mode === 'DELAY_ONCE') {
    const target = runAtRaw ? new Date(String(runAtRaw)) : new Date(Date.now() + 5 * 60_000);
    if (!Number.isFinite(target.getTime()) || target.getTime() < Date.now() + 5 * 60_000 - 5000) {
      return { ok: false, statusCode: 400, error: 'SCHEDULE_TOO_SOON', message: '一次性定时至少提前 5 分钟（T22）' };
    }
    return { ok: true, nextRuns: [target.toISOString()], minIntervalMinutes: null };
  }
  try {
    parseCronExpression(cronExpr);
    const minInterval = estimateMinCronIntervalMinutes(cronExpr, timeZone);
    if (minInterval < 30) {
      return { ok: false, statusCode: 400, error: 'CRON_TOO_FREQUENT', message: `周期最小间隔为 ${minInterval} 分钟，不可低于 30 分钟（T22）` };
    }
    const runs: string[] = [];
    let cursor = new Date();
    for (let i = 0; i < 3; i += 1) {
      cursor = nextCronRunAfter(cronExpr, timeZone, cursor);
      runs.push(cursor.toISOString());
      cursor = new Date(cursor.getTime() + 1000);
    }
    return { ok: true, nextRuns: runs, minIntervalMinutes: minInterval };
  } catch (err) {
    return { ok: false, statusCode: 400, error: 'INVALID_CRON', message: err instanceof Error ? err.message : 'Cron 表达式无效' };
  }
}

export async function executeTaskV72Action(
  pool: Pool,
  id: string,
  act: 'assign' | 'reassign' | 'pause' | 'resume' | 'cancel' | 'retry' | 'reconcile' | 'review',
  body: Record<string, unknown>,
  actor: string,
): Promise<{ statusCode: number; payload: Record<string, unknown> }> {
  if (act === 'assign' || act === 'reassign') {
    const agentId = String(body['agentId'] ?? body['newAgentId'] ?? body['assignedAgentId'] ?? '').trim();
    if (!agentId) return { statusCode: 400, payload: { error: 'AGENT_ID_REQUIRED' } };
    const agentChk = await pool.query(`SELECT agent_id FROM agents WHERE agent_id = $1`, [agentId]);
    if (agentChk.rowCount === 0) return { statusCode: 404, payload: { error: 'AGENT_NOT_FOUND' } };
    await releaseTaskSlots(pool, id).catch(() => undefined);
    const res = await pool.query<Record<string, unknown>>(
      `UPDATE tasks SET assigned_agent_id = $2, version = version + 1 WHERE task_id = $1::uuid RETURNING *`,
      [id, agentId],
    );
    if (!res.rows[0]) return { statusCode: 404, payload: { error: 'NOT_FOUND' } };
    await enqueueAgentInbox(pool, { agentId, taskId: id, sourceKey: `assign:${id}:v${String(res.rows[0]['version'] ?? 1)}`, kind: 'ASSIGN', bodyRef: String(body['reason'] ?? act) }).catch(() => undefined);
    return { statusCode: 200, payload: { task: res.rows[0], action: act } };
  }

  if (act === 'reconcile') {
    const [taskRes, segRes, slotRes, holdRes] = await Promise.all([
      pool.query<Record<string, unknown>>(`SELECT * FROM tasks WHERE task_id = $1::uuid`, [id]),
      pool.query<Record<string, unknown>>(`SELECT * FROM work_segments WHERE task_id = $1::uuid ORDER BY ordinal DESC LIMIT 20`, [id]),
      pool.query<Record<string, unknown>>(`SELECT * FROM slot_reservations WHERE task_id = $1::uuid ORDER BY created_at DESC LIMIT 20`, [id]),
      pool.query<Record<string, unknown>>(`SELECT * FROM resource_holds WHERE owner_ref = $1 ORDER BY created_at DESC LIMIT 20`, [`task:${id}`]),
    ]);
    const task = taskRes.rows[0];
    if (!task) return { statusCode: 404, payload: { error: 'NOT_FOUND' } };
    const terminal = ['COMPLETED', 'FAILED_ESCALATED'].includes(String(task['status'] ?? ''));
    let releasedSlots = 0;
    let releasedHolds = 0;
    if (terminal) {
      releasedSlots = await releaseTaskSlots(pool, id).catch(() => 0);
      releasedHolds = await releaseResourceHolds(pool, `task:${id}`).catch(() => 0);
      await finishWorkSegment(pool, id, Number(task['attempt'] ?? 1)).catch(() => undefined);
    }
    return {
      statusCode: 200,
      payload: {
        task,
        action: 'reconcile',
        reconciled: true,
        terminal,
        releasedSlots,
        releasedHolds,
        workSegments: segRes.rows,
        slotReservations: slotRes.rows,
        resourceHolds: holdRes.rows,
      },
    };
  }

  if (act === 'review') {
    const curRes = await pool.query<Record<string, unknown>>(`SELECT * FROM tasks WHERE task_id = $1::uuid`, [id]);
    const task = curRes.rows[0];
    if (!task) return { statusCode: 404, payload: { error: 'NOT_FOUND' } };
    const verdictRaw = String(body['verdict'] ?? 'APPROVE').toUpperCase();
    const pass = verdictRaw === 'APPROVE' || verdictRaw === 'PASS';
    const attempt = Math.max(1, Number(body['attempt'] ?? task['attempt'] ?? 1));
    await issueReviewEvidence(pool, {
      taskId: id,
      attempt,
      reviewerKind: 'OWNER',
      reviewerRef: actor,
      reviewerId: actor,
      taskRev: Number(task['version'] ?? 1),
      criteria: { feedback: body['feedback'] ?? body['note'] ?? null },
      subjectKind: 'TASK',
      subjectPayload: { taskId: id, statusBefore: task['status'] },
      outcome: { verdict: pass ? 'PASS' : 'FAIL', note: body['note'] ?? null },
    }).catch(() => undefined);
    const nextStatus = pass ? 'COMPLETED' : 'QUEUED';
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE tasks
          SET status = $2::varchar,
              completed_at = CASE WHEN $2::varchar = 'COMPLETED' THEN NOW() ELSE NULL END,
              rework_count = CASE WHEN $2::varchar = 'QUEUED' THEN rework_count + 1 ELSE rework_count END,
              attempt = CASE WHEN $2::varchar = 'QUEUED' THEN attempt + 1 ELSE attempt END,
              version = version + 1
        WHERE task_id = $1::uuid RETURNING *`,
      [id, nextStatus],
    );
    await finishWorkSegment(pool, id, attempt).catch(() => undefined);
    await releaseTaskSlots(pool, id).catch(() => undefined);
    await settleMaterialUsage(pool, { taskId: id, attempt, outcome: pass ? 'APPLIED_OK' : 'REOPENED', scoreDelta: pass ? 0.1 : -0.15 }).catch(() => undefined);
    return { statusCode: 200, payload: { task: upd.rows[0], action: 'review', verdict: pass ? 'APPROVE' : 'REJECT' } };
  }

  const nextSql =
    act === 'cancel'
      ? `UPDATE tasks SET status = 'FAILED_ESCALATED', block_reason = COALESCE($2::text, 'cancelled'), completed_at = NOW(), version = version + 1 WHERE task_id = $1::uuid RETURNING *`
      : act === 'pause'
        ? `UPDATE tasks SET status = 'PAUSED_BUDGET', block_reason = COALESCE($2::text, 'paused'), version = version + 1 WHERE task_id = $1::uuid RETURNING *`
        : `UPDATE tasks SET status = 'QUEUED', attempt = attempt + 1, version = version + 1 WHERE task_id = $1::uuid RETURNING *`;
  const params = act === 'cancel' || act === 'pause' ? [id, typeof body['reason'] === 'string' ? body['reason'] : null] : [id];
  const res = await pool.query<Record<string, unknown>>(nextSql, params);
  if (!res.rows[0]) return { statusCode: 404, payload: { error: 'NOT_FOUND' } };
  if (act === 'cancel' || act === 'pause') {
    await releaseTaskSlots(pool, id).catch(() => undefined);
  }
  return { statusCode: 200, payload: { task: res.rows[0], action: act } };
}

export async function exportZonePackageManifest(pool: Pool, dataDir: string, zoneId: string): Promise<{ found: boolean; payload?: Record<string, unknown> }> {
  const zRes = await pool.query<Record<string, unknown>>(`SELECT * FROM zones WHERE zone_id = $1`, [zoneId]);
  if (!zRes.rows[0]) return { found: false };
  const zoneDir = path.resolve(dataDir, 'zones', zoneId);
  const candidates = ['zone.manifest.json', 'zone.ui.schema.json', 'adapters/tools.map.json', 'tools.map.json', 'adapters/inspect.probes.json', 'inspect.probes.json', 'README.zone.md'];
  const files: Array<{ path: string; sha256: string; bytes: number }> = [];
  for (const rel of candidates) {
    const abs = path.join(zoneDir, rel);
    try {
      const buf = await fs.readFile(abs);
      files.push({ path: rel, sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.byteLength });
    } catch {
      // Skip absent optional files
    }
  }
  return {
    found: true,
    payload: { zone: zRes.rows[0], integrity: { algorithm: 'sha256', files }, excludedDirs: ['runtime/', 'secrets'], exportedAt: new Date().toISOString() },
  };
}

export async function executeAgentMessageV72Action(
  pool: Pool,
  scrubber: TownServerContext['scrubber'],
  agentId: string,
  seqNum: number,
  act: string,
  body: Record<string, unknown>,
  createCampaignFn: (pool: Pool, input: { title: string; userRawGoal: string; ownerAgentId: string }) => Promise<Record<string, unknown>>,
  insertTaskFn: (pool: Pool, input: { title: string; targetZoneId: string; assignedAgentId: string | null; priority: number; objectiveSpec: Record<string, unknown> }) => Promise<string>,
): Promise<{ statusCode: number; payload: Record<string, unknown> }> {
  const msgRes = await pool.query<Record<string, unknown>>(
    `SELECT * FROM agent_chat_messages WHERE agent_id = $1 AND message_seq = $2::bigint`,
    [agentId, seqNum],
  );
  const msg = msgRes.rows[0];
  if (!msg) return { statusCode: 404, payload: { error: 'MESSAGE_NOT_FOUND' } };
  const content = String(msg['content'] ?? '');

  if (act === 'withdraw') {
    const inboxRes = await withdrawAgentInbox(pool, agentId, `msg:${seqNum}`).catch(() => ({ ok: true as const }));
    if (!inboxRes.ok && inboxRes.reason === 'ALREADY_APPLIED') {
      return { statusCode: 409, payload: { error: 'DIRECTIVE_ALREADY_APPLIED', message: '该指令已被执行，无法撤回' } };
    }
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE agent_chat_messages SET status = 'WITHDRAWN', revision = revision + 1 WHERE agent_id = $1 AND message_seq = $2::bigint RETURNING *`,
      [agentId, seqNum],
    );
    return { statusCode: 200, payload: { action: act, message: upd.rows[0] } };
  }

  if (act === 'bookmark' || act === 'unbookmark') {
    const curAtt = Array.isArray(msg['attachments_json']) ? (msg['attachments_json'] as unknown[]) : [];
    const filtered = curAtt.filter((x) => !(x && typeof x === 'object' && (x as Record<string, unknown>)['_bookmark'] === true));
    const nextAtt = act === 'bookmark' ? [...filtered, { _bookmark: true, at: new Date().toISOString() }] : filtered;
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE agent_chat_messages SET attachments_json = $3::jsonb, revision = revision + 1 WHERE agent_id = $1 AND message_seq = $2::bigint RETURNING *`,
      [agentId, seqNum, JSON.stringify(nextAtt)],
    );
    return { statusCode: 200, payload: { action: act, bookmarked: act === 'bookmark', message: upd.rows[0] } };
  }

  if (act === 'correct' || act === 'retry' || act === 'regenerate') {
    const text = String(body['content'] ?? content).trim();
    const kind = act === 'correct' ? 'DIRECTIVE' : act === 'retry' ? 'RETRY' : 'REGENERATE';
    const inboxRow = await enqueueAgentInbox(pool, {
      agentId,
      taskId: typeof body['taskId'] === 'string' ? body['taskId'] : (msg['task_id'] as string | null),
      sourceKey: `${act}:${seqNum}:${Date.now()}`,
      kind,
      bodyRef: text,
    });
    return { statusCode: 200, payload: { action: act, agentId, messageSeq: seqNum, inbox: inboxRow } };
  }

  if (act === 'rebind-attachment') {
    const taskId = typeof body['taskId'] === 'string' ? body['taskId'] : (msg['task_id'] as string | null);
    const sourceRef = String(body['sourceRef'] ?? body['artifactUri'] ?? '').trim();
    if (!sourceRef) return { statusCode: 400, payload: { error: 'SOURCE_REF_REQUIRED' } };
    if (taskId) {
      await recordMaterialUsage(pool, { taskId, materialRef: sourceRef, injected: true, applied: true });
    }
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE agent_chat_messages SET attachments_json = COALESCE(attachments_json, '[]'::jsonb) || $3::jsonb, revision = revision + 1 WHERE agent_id = $1 AND message_seq = $2::bigint RETURNING *`,
      [agentId, seqNum, JSON.stringify([{ artifactUri: sourceRef, reboundAt: new Date().toISOString() }])],
    );
    return { statusCode: 200, payload: { action: act, message: upd.rows[0] } };
  }

  if (act === 'forward') {
    const toAgent = String(body['agentId'] ?? body['targetAgentId'] ?? '').trim();
    if (!toAgent) return { statusCode: 400, payload: { error: 'TARGET_AGENT_REQUIRED' } };
    const ins = await pool.query<Record<string, unknown>>(
      `INSERT INTO agent_chat_messages (agent_id, sender_type, chat_mode, content, attachments_json, conversation_id)
       VALUES ($1, 'USER', 'SIDEBAND', $2, $3::jsonb, $4::uuid) RETURNING *`,
      [toAgent, scrubber.scrub(`[转发自 ${agentId}#${seqNum}] ${content}`), JSON.stringify(msg['attachments_json'] ?? []), msg['conversation_id'] ?? null],
    );
    await enqueueAgentInbox(pool, { agentId: toAgent, sourceKey: `forward:${agentId}:${seqNum}:${Date.now()}`, kind: 'FORWARD', bodyRef: content }).catch(() => undefined);
    return { statusCode: 201, payload: { action: act, forwardedTo: toAgent, message: ins.rows[0] } };
  }

  if (act === 'to-task') {
    const tid = await insertTaskFn(pool, {
      title: content.slice(0, 120),
      targetZoneId: String(body['zoneId'] ?? 'zone.citadel'),
      assignedAgentId: null,
      priority: 60,
      objectiveSpec: { fromMessageSeq: seqNum, content },
    });
    return { statusCode: 201, payload: { action: act, taskId: tid } };
  }

  if (act === 'to-goal') {
    const goal = await createCampaignFn(pool, { title: content.slice(0, 80), userRawGoal: content, ownerAgentId: 'mayor' });
    return { statusCode: 201, payload: { action: act, campaignId: goal['campaign_id'] } };
  }

  const mem = await pool.query<Record<string, unknown>>(
    `INSERT INTO memories (namespace, category, content, source_ref) VALUES ($1, 'PREFERENCE', $2, $3) RETURNING *`,
    [`agent:${agentId}`, scrubber.scrub(content), `msg:${agentId}:${seqNum}`],
  );
  return { statusCode: 201, payload: { action: act, memory: mem.rows[0] } };
}
