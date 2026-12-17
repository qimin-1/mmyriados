/**
 * V7.2 Wave 4 routes (§16.2):
 *   /api/backups*, /api/restore-cases*, /api/privacy*, /api/preferences*,
 *   /api/observation/summary, /api/replay/snapshot
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import { completeBackupUpload, initBackupUpload, writeBackupUploadPart } from '../services/backup-chunk-service.js';
import {
  ReplayBackupError,
  captureWorldSnapshot,
  confirmPrivacyAction,
  createBackupSet,
  createPrivacyAction,
  createRestoreCase,
  getObservationSummary,
  resumeRestoreCase,
  verifyOrDrillBackup,
} from '../services/replay-backup-service.js';

function handleErr(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ReplayBackupError) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.detail === undefined ? {} : { detail: err.detail }),
    });
  }
  throw err;
}

export function registerReplayBackupV72Routes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- Backups (D74) ---------------------------------------------------
  app.get('/api/backups', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM backup_sets ORDER BY created_at DESC LIMIT 100`,
    );
    return { backups: res.rows };
  });

  app.post('/api/backups/export', async (request, reply) => {
    const body = (request.body ?? {}) as { kind?: string; scope?: Record<string, unknown> };
    const backup = await createBackupSet(ctx.pool, {
      ...(body.kind ? { kind: body.kind } : {}),
      ...(body.scope ? { scope: body.scope } : {}),
    });
    return reply.code(201).send({ backup });
  });

  app.get('/api/backups/:id/readiness', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM backup_sets WHERE backup_id = $1`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'BACKUP_NOT_FOUND' });
    return { backup: res.rows[0], ready: res.rows[0]['status'] === 'VERIFIED' || res.rows[0]['status'] === 'DRILLED' };
  });

  app.get('/api/backups/:id/manifest', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM backup_sets WHERE backup_id = $1`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'BACKUP_NOT_FOUND' });
    return { backupId: id, manifestRef: res.rows[0]['manifest_ref'], checksum: res.rows[0]['checksum'], scope: res.rows[0]['scope'] };
  });

  app.post('/api/backups/:id/verify', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return { backup: await verifyOrDrillBackup(ctx.pool, id, 'verify') };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/backups/:id/drill', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return { backup: await verifyOrDrillBackup(ctx.pool, id, 'drill') };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- Restore cases (D91) ---------------------------------------------
  app.get('/api/restore-cases', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM restore_cases ORDER BY started_at DESC LIMIT 100`,
    );
    return { restoreCases: res.rows };
  });

  app.post('/api/restore-cases', async (request, reply) => {
    const parsed = z.object({
      backupId: z.string().uuid().nullable().optional(),
      mode: z.enum(['PLANNED_MOVE', 'HOST_LOST', 'DRILL']).default('DRILL'),
      previousPrimary: z.string().optional(),
      targetInstance: z.string().optional(),
      oldStopRef: z.string().nullable().optional(),
      expectedContinuityCount: z.number().int().nonnegative().optional(),
    }).safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const rc = await createRestoreCase(ctx.pool, {
      ...(parsed.data.backupId !== undefined ? { backupId: parsed.data.backupId } : {}),
      mode: parsed.data.mode,
      ...(parsed.data.previousPrimary !== undefined ? { previousPrimary: parsed.data.previousPrimary } : {}),
      ...(parsed.data.targetInstance !== undefined ? { targetInstance: parsed.data.targetInstance } : {}),
      ...(parsed.data.oldStopRef !== undefined ? { oldStopRef: parsed.data.oldStopRef } : {}),
      ...(parsed.data.expectedContinuityCount !== undefined
        ? { expectedContinuityCount: parsed.data.expectedContinuityCount }
        : {}),
    });
    return reply.code(201).send({ restoreCase: rc });
  });

  app.get('/api/restore-cases/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM restore_cases WHERE restore_id = $1`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'RESTORE_NOT_FOUND' });
    return { restoreCase: res.rows[0] };
  });

  app.get('/api/restore-cases/:id/gaps', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<{ gaps: unknown[]; blocked_scopes: unknown[] }>(
      `SELECT gaps, blocked_scopes FROM restore_cases WHERE restore_id = $1`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'RESTORE_NOT_FOUND' });
    return { restoreId: id, gaps: res.rows[0].gaps, blockedScopes: res.rows[0].blocked_scopes };
  });

  app.post('/api/restore-cases/:id/resume', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { takeoverRef?: string; confirmationRef?: string };
    try {
      return {
        restoreCase: await resumeRestoreCase(ctx.pool, id, {
          ...(body.takeoverRef ? { takeoverRef: body.takeoverRef } : {}),
          ...(body.confirmationRef ? { confirmationRef: body.confirmationRef } : {}),
        }),
      };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- Privacy (D80) & Preferences (D83) -------------------------------
  app.get('/api/privacy', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM privacy_actions ORDER BY created_at DESC LIMIT 100`,
    );
    return { privacyActions: res.rows };
  });

  app.post('/api/privacy/preview', async (request, reply) => {
    const parsed = z.object({
      subjectRef: z.string().trim().min(1).max(256),
      scope: z.record(z.string(), z.unknown()).optional(),
      action: z.string().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const row = await createPrivacyAction(ctx.pool, {
      subjectRef: parsed.data.subjectRef,
      ...(parsed.data.scope ? { scope: parsed.data.scope } : {}),
      requestedBy: request.townUser?.username ?? 'OWNER',
      ...(parsed.data.action ? { action: parsed.data.action } : {}),
    });
    return reply.code(201).send({ privacyAction: row });
  });

  app.post('/api/privacy/:id/confirm', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return { privacyAction: await confirmPrivacyAction(ctx.pool, id) };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.get('/api/preferences', async (request) => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM user_preferences WHERE user_id IS NOT DISTINCT FROM $1 ORDER BY updated_at DESC`,
      [request.townUser?.userId ?? null],
    );
    return { preferences: res.rows };
  });

  app.post('/api/preferences', async (request, reply) => {
    const parsed = z.object({
      scope: z.string().default('global'),
      subjectRef: z.string().default('default'),
      key: z.string().trim().min(1).max(128),
      value: z.unknown(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const ins = await ctx.pool.query<Record<string, unknown>>(
      `INSERT INTO user_preferences (user_id, scope, subject_ref, key, value)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (user_id, scope, subject_ref, key) DO UPDATE
         SET value = EXCLUDED.value, updated_at = NOW()
       RETURNING *`,
      [request.townUser?.userId ?? null, parsed.data.scope, parsed.data.subjectRef, parsed.data.key, JSON.stringify(parsed.data.value ?? null)],
    );
    return { preference: ins.rows[0] };
  });

  app.post('/api/preferences/reset', async (request) => {
    const del = await ctx.pool.query(
      `DELETE FROM user_preferences WHERE user_id IS NOT DISTINCT FROM $1`,
      [request.townUser?.userId ?? null],
    );
    return { ok: true, deleted: del.rowCount ?? 0 };
  });

  // ---- Observation (T81) & World Replay Snapshot (D75/D76) -------------
  app.get('/api/observation/summary', async () => getObservationSummary(ctx.pool, ctx.configStore as never));

  app.get('/api/replay/snapshot', async (request) => {
    const q = request.query as { at?: string; epoch?: string };
    const epoch = Number(q.epoch ?? 1) || 1;
    const at = q.at ? new Date(q.at) : new Date();
    const snapRes = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM world_snapshots
        WHERE stream_epoch = $1 AND captured_at <= $2
        ORDER BY world_seq DESC LIMIT 1`,
      [epoch, at.toISOString()],
    );
    return {
      readOnly: true,
      snapshot: snapRes.rows[0] ?? null,
    };
  });

  app.post('/api/replay/snapshot', async () => ({
    snapshot: await captureWorldSnapshot(ctx.pool, 1),
  }));

  // ---- Chunked backup upload (§13.5 >32MiB streaming) --------------------
  app.post('/api/backups/upload-init', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const manifest = await initBackupUpload(ctx.dataDir, {
      ...(typeof body['filename'] === 'string' ? { filename: body['filename'] } : {}),
      totalSizeBytes: Number(body['totalSizeBytes'] ?? 0),
      chunkSizeBytes: typeof body['chunkSizeBytes'] === 'number' ? body['chunkSizeBytes'] : (await ctx.runtimeConfig?.get('depot.upload_part_mib').catch(() => 4))! * 1024 * 1024,
      ...(typeof body['sha256'] === 'string' ? { sha256: body['sha256'] } : {}),
    });
    return reply.code(201).send({ upload: manifest });
  });

  void app.register(async (sub) => {
    sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });
    sub.put('/api/backups/upload/:uploadId/parts/:partNo', async (request, reply) => {
      const { uploadId, partNo } = request.params as { uploadId: string; partNo: string };
      const buf = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? ''));
      try {
        return await writeBackupUploadPart(ctx.dataDir, uploadId, Number(partNo), buf);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : 'UPLOAD_PART_FAILED' });
      }
    });
  });

  app.post('/api/backups/upload/:uploadId/complete', async (request, reply) => {
    const { uploadId } = request.params as { uploadId: string };
    try {
      const done = await completeBackupUpload(ctx.pool, ctx.dataDir, uploadId);
      return reply.code(201).send(done);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : 'UPLOAD_COMPLETE_FAILED' });
    }
  });
}
