/**
 * V7.2 Wave 3 Depot uploads/links, Library docs/candidates/memories/playbooks,
 * Skill versions, and Conversations routes (§16.2).
 */
import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  DepotV72Error,
  cancelDepotUpload,
  completeDepotUpload,
  createDepotUpload,
  getDepotUpload,
  listArtifactRefs,
  previewDepotCleanup,
  putDepotUploadPart,
  renameArtifactLink,
  resolveArtifactLinkRef,
  revokeArtifactLink,
  setArtifactLinkPin,
  shareArtifactLink,
} from '../services/depot-v72-service.js';

function handleErr(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof DepotV72Error) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.detail === undefined ? {} : { detail: err.detail }),
    });
  }
  throw err;
}

export function registerDepotLibraryV72Routes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- Depot chunked uploads (§16.2 /depot/uploads) --------------------
  void app.register(async (sub) => {
    sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });

    sub.post('/api/depot/uploads', async (request, reply) => {
      const parsed = z.object({
        fileName: z.string().trim().min(1).max(256),
        mimeType: z.string().max(96).optional(),
        purpose: z.string().max(32).optional(),
        expectedBytes: z.number().int().nonnegative(),
        partBytes: z.number().int().positive().optional(),
        expectedSha256: z.string().length(64).optional(),
      }).safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
      const upload = await createDepotUpload(ctx.pool, ctx.dataDir, {
        fileName: parsed.data.fileName,
        ...(parsed.data.mimeType ? { mimeType: parsed.data.mimeType } : {}),
        ...(parsed.data.purpose ? { purpose: parsed.data.purpose } : {}),
        expectedBytes: parsed.data.expectedBytes,
        ...(parsed.data.partBytes ? { partBytes: parsed.data.partBytes } : {}),
        ...(parsed.data.expectedSha256 ? { expectedSha256: parsed.data.expectedSha256 } : {}),
      });
      return reply.code(201).send({ upload });
    });

    sub.put('/api/depot/uploads/:uploadId/parts/:number', async (request, reply) => {
      const { uploadId, number } = request.params as { uploadId: string; number: string };
      const buf = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(
            typeof request.body === 'string'
              ? request.body
              : String((request.body as { base64?: string } | undefined)?.base64 ?? ''),
            typeof request.body === 'object' && request.body !== null && 'base64' in request.body
              ? 'base64'
              : 'utf8',
          );
      try {
        const upload = await putDepotUploadPart(ctx.pool, ctx.dataDir, uploadId, Number(number), buf);
        return { upload };
      } catch (err) {
        return handleErr(reply, err);
      }
    });

    sub.get('/api/depot/uploads/:uploadId', async (request, reply) => {
      const { uploadId } = request.params as { uploadId: string };
      const upload = await getDepotUpload(ctx.pool, uploadId);
      if (!upload) return reply.code(404).send({ error: 'UPLOAD_NOT_FOUND' });
      return { upload };
    });

    sub.post('/api/depot/uploads/:uploadId/complete', async (request, reply) => {
      const { uploadId } = request.params as { uploadId: string };
      try {
        return await completeDepotUpload(ctx.pool, ctx.dataDir, uploadId, request.townUser?.username ?? 'OWNER');
      } catch (err) {
        return handleErr(reply, err);
      }
    });

    sub.delete('/api/depot/uploads/:uploadId', async (request, reply) => {
      const { uploadId } = request.params as { uploadId: string };
      try {
        return { upload: await cancelDepotUpload(ctx.pool, ctx.dataDir, uploadId) };
      } catch (err) {
        return handleErr(reply, err);
      }
    });
  });

  // ---- Depot links, pin, share, refs & protected cleanup (D57) ---------
  app.post('/api/depot/cleanup-preview', async () => previewDepotCleanup(ctx.pool));

  app.post('/api/depot/:id/pin', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const linkId = await resolveArtifactLinkRef(ctx.pool, id, true);
      if (!linkId) return reply.code(404).send({ error: 'LINK_NOT_FOUND' });
      return { link: await setArtifactLinkPin(ctx.pool, linkId, true) };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/depot/:id/unpin', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const linkId = await resolveArtifactLinkRef(ctx.pool, id, true);
      if (!linkId) return reply.code(404).send({ error: 'LINK_NOT_FOUND' });
      return { link: await setArtifactLinkPin(ctx.pool, linkId, false) };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/depot/:id/rename', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { fileName?: string; name?: string };
    const parsed = z.object({ fileName: z.string().trim().min(1).max(256) }).safeParse({ fileName: body.fileName ?? body.name });
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const linkId = await resolveArtifactLinkRef(ctx.pool, id, true);
      if (!linkId) return reply.code(404).send({ error: 'LINK_NOT_FOUND' });
      return { link: await renameArtifactLink(ctx.pool, linkId, parsed.data.fileName) };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/depot/:id/share', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { recipientRef?: string; recipientId?: string };
    const parsed = z
      .object({ recipientRef: z.string().trim().min(1).max(128) })
      .safeParse({ recipientRef: body.recipientRef ?? body.recipientId });
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const linkId = await resolveArtifactLinkRef(ctx.pool, id, true);
      if (!linkId) return reply.code(404).send({ error: 'LINK_NOT_FOUND' });
      return reply.code(201).send({ link: await shareArtifactLink(ctx.pool, linkId, parsed.data.recipientRef) });
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/depot/:id/revoke-share', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const linkId = await resolveArtifactLinkRef(ctx.pool, id, false);
      if (!linkId) return reply.code(404).send({ error: 'LINK_NOT_FOUND' });
      return { link: await revokeArtifactLink(ctx.pool, linkId) };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.get('/api/depot/:id/refs', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await listArtifactRefs(ctx.pool, id);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- Library docs (D60) & candidates (D61) ---------------------------
  app.get('/api/library/docs', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM knowledge_documents WHERE status <> 'WITHDRAWN' ORDER BY updated_at DESC LIMIT 100`,
    );
    return { docs: res.rows };
  });

  app.post('/api/library/docs', async (request, reply) => {
    const parsed = z.object({
      title: z.string().trim().min(1).max(256),
      sourceLinkId: z.string().uuid().optional(),
      tags: z.array(z.string()).default([]),
      parts: z.array(z.unknown()).default([]),
      access: z.record(z.string(), z.unknown()).optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const ins = await ctx.pool.query<Record<string, unknown>>(
      `INSERT INTO knowledge_documents (source_link_id, title, tags, parts, access)
       VALUES ($1, $2, $3::text[], $4::jsonb, $5::jsonb) RETURNING *`,
      [
        parsed.data.sourceLinkId ?? null,
        parsed.data.title,
        parsed.data.tags,
        JSON.stringify(parsed.data.parts),
        JSON.stringify(parsed.data.access ?? { visibility: 'PUBLIC' }),
      ],
    );
    return reply.code(201).send({ doc: ins.rows[0] });
  });

  app.post('/api/library/docs/:id/withdraw', async (request, reply) => {
    const { id } = request.params as { id: string };
    const upd = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE knowledge_documents SET status = 'WITHDRAWN', updated_at = NOW() WHERE document_id = $1 RETURNING *`,
      [id],
    );
    if (!upd.rows[0]) return reply.code(404).send({ error: 'DOC_NOT_FOUND' });
    return { doc: upd.rows[0] };
  });

  app.get('/api/library/search', async (request) => {
    const q = (request.query as { q?: string }).q ?? '';
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM knowledge_documents WHERE status = 'ACTIVE' AND title ILIKE $1 ORDER BY updated_at DESC LIMIT 50`,
      [`%${q}%`],
    );
    return { docs: res.rows };
  });

  app.get('/api/library/candidates', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM curation_candidates ORDER BY created_at DESC LIMIT 100`,
    );
    return { candidates: res.rows };
  });

  app.post('/api/library/candidates/:id/decide', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({ verdict: z.enum(['ACCEPTED', 'REJECTED', 'MERGED']) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const upd = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE curation_candidates
          SET status = $2, reviewer_ref = $3, updated_at = NOW()
        WHERE candidate_id = $1 RETURNING *`,
      [id, parsed.data.verdict, request.townUser?.username ?? 'OWNER'],
    );
    if (!upd.rows[0]) return reply.code(404).send({ error: 'CANDIDATE_NOT_FOUND' });
    return { candidate: upd.rows[0] };
  });

  // ---- Skill versions (D63) --------------------------------------------
  async function ensureSkillVersion(skillId: string): Promise<boolean> {
    const cur = await ctx.pool.query(`SELECT 1 FROM skill_versions WHERE skill_id = $1 LIMIT 1`, [skillId]);
    if (cur.rows[0]) return true;
    const sk = await ctx.pool.query<{ full_skill_markdown: string | null; display_name: string | null }>(
      `SELECT full_skill_markdown, display_name FROM skills_arsenal WHERE skill_id = $1 LIMIT 1`,
      [skillId],
    );
    if (!sk.rows[0]) return false;
    const markdown = String(sk.rows[0].full_skill_markdown || sk.rows[0].display_name || skillId);
    const digest = crypto.createHash('sha256').update(markdown).digest('hex');
    await ctx.pool.query(
      `INSERT INTO skill_versions (skill_id, revision, digest, source_ref, state)
       VALUES ($1, 1, $2, 'console', 'STAGED')`,
      [skillId, digest],
    );
    return true;
  }

  app.get('/api/skills/:id/versions', async (request) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM skill_versions WHERE skill_id = $1 ORDER BY revision DESC`,
      [id],
    );
    return { versions: res.rows };
  });

  app.post('/api/skills/:id/publish', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { revision?: number };
    try {
      if (!(await ensureSkillVersion(id))) return reply.code(404).send({ error: 'SKILL_VERSION_NOT_FOUND' });
      const upd = await ctx.pool.query<Record<string, unknown>>(
        `UPDATE skill_versions SET state = 'PUBLISHED', verified_at = NOW()
          WHERE skill_id = $1 AND ($2::bigint IS NULL OR revision = $2)
          RETURNING *`,
        [id, body.revision ?? null],
      );
      if (!upd.rows[0]) return reply.code(404).send({ error: 'SKILL_VERSION_NOT_FOUND' });
      return { version: upd.rows[0] };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/skills/:id/ignore-until', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({ until: z.string().datetime() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    if (!(await ensureSkillVersion(id))) return reply.code(404).send({ error: 'SKILL_NOT_FOUND' });
    const upd = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE skill_versions SET ignore_until = $2 WHERE skill_id = $1 RETURNING *`,
      [id, parsed.data.until],
    );
    return { updated: upd.rowCount ?? 0, ignoredUntil: parsed.data.until, version: upd.rows[0] ?? null };
  });

  // ---- Conversations (D77) ---------------------------------------------
  app.get('/api/conversations', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM conversations WHERE archived_at IS NULL ORDER BY updated_at DESC LIMIT 100`,
    );
    return { conversations: res.rows };
  });

  app.post('/api/conversations', async (request, reply) => {
    const parsed = z.object({
      subjectRef: z.string().trim().min(1),
      participants: z.array(z.string()).default([]),
      title: z.string().trim().min(1).max(256),
      scope: z.record(z.string(), z.unknown()).default({}),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const ins = await ctx.pool.query<Record<string, unknown>>(
      `INSERT INTO conversations (subject_ref, participants, title, scope)
       VALUES ($1, $2::text[], $3, $4::jsonb) RETURNING *`,
      [parsed.data.subjectRef, parsed.data.participants, parsed.data.title, JSON.stringify(parsed.data.scope)],
    );
    return reply.code(201).send({ conversation: ins.rows[0] });
  });

  app.post('/api/conversations/:id/archive', async (request, reply) => {
    const { id } = request.params as { id: string };
    const upd = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE conversations SET archived_at = NOW(), updated_at = NOW() WHERE conversation_id = $1 RETURNING *`,
      [id],
    );
    if (!upd.rows[0]) return reply.code(404).send({ error: 'CONVERSATION_NOT_FOUND' });
    return { conversation: upd.rows[0] };
  });

  app.get('/api/conversations/:id/messages', async (request, reply) => {
    const { id } = request.params as { id: string };
    const conv = await ctx.pool.query<{ subject_ref: string }>(
      `SELECT subject_ref FROM conversations WHERE conversation_id = $1`,
      [id],
    );
    if (!conv.rows[0]) return reply.code(404).send({ error: 'CONVERSATION_NOT_FOUND' });
    const agentId = conv.rows[0].subject_ref.replace(/^agent:/, '');
    const msgs = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM agent_chat_messages WHERE agent_id = $1 ORDER BY message_seq DESC LIMIT 50`,
      [agentId],
    );
    return { messages: msgs.rows.reverse() };
  });
}
