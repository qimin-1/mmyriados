/**
 * Blackboard routes (V7.2 §16: /campaigns/{id}/blackboard).
 *
 * A stale write gets 409 with the current entry, not an overwrite. The previous version
 * is already in the history, so the console can show both and let a person merge.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  BlackboardError,
  blackboardHistory,
  listBlackboard,
  upsertBlackboardEntry,
} from '../services/blackboard-service.js';

const UpsertSchema = z.object({
  entryKey: z.string().trim().min(1).max(128),
  authorAgentId: z.string().trim().min(1).max(64),
  content: z.record(z.string(), z.unknown()),
  sourceRef: z.record(z.string(), z.unknown()).optional(),
  visibility: z.enum(['CAMPAIGN', 'MINISTRY', 'PRIVATE']).optional(),
  kind: z.enum(['FACT', 'OPINION']).optional(),
  expectedVersion: z.number().int().min(1).optional(),
});

function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof BlackboardError) {
    return reply.code(err.status).send({ error: err.code, message: err.message });
  }
  throw err;
}

export function registerBlackboardRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  app.get('/api/campaigns/:id/blackboard', async (request, reply) => {
    const { id } = request.params as { id: string };
    const exists = await ctx.pool.query(`SELECT 1 FROM campaigns WHERE campaign_id = $1`, [id]);
    if (exists.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    const entries = await listBlackboard(ctx.pool, id);
    return { entries };
  });

  app.post('/api/campaigns/:id/blackboard', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = UpsertSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const entryKey = parsed.data.entryKey;
    try {
      const result = await upsertBlackboardEntry(ctx.pool, id, entryKey, {
        authorAgentId: parsed.data.authorAgentId,
        content: parsed.data.content,
        ...(parsed.data.sourceRef ? { sourceRef: parsed.data.sourceRef } : {}),
        ...(parsed.data.visibility ? { visibility: parsed.data.visibility } : {}),
        ...(parsed.data.kind ? { kind: parsed.data.kind } : {}),
        ...(parsed.data.expectedVersion === undefined
          ? {}
          : { expectedVersion: parsed.data.expectedVersion }),
      });
      if (!result.ok) {
        return reply.code(409).send({
          error: 'BLACKBOARD_VERSION_CONFLICT',
          current: result.current,
          message: 'the entry moved; read the current version and merge',
        });
      }
      ctx.wsHub.publishVisual('BLACKBOARD_UPDATED', {
        campaignId: id,
        entryKey,
        version: result.entry.version_num,
      });
      return reply.code(result.created ? 201 : 200).send({ entry: result.entry });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/campaigns/:id/blackboard/:entryKey/history', async (request) => {
    const { id, entryKey } = request.params as { id: string; entryKey: string };
    const history = await blackboardHistory(ctx.pool, id, entryKey);
    return { entryKey, history };
  });
}
