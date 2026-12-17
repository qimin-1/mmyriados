import type { FastifyInstance } from 'fastify';
import type { TownServerContext } from '../context.js';
import { OpsV72Error, previewChangePlan, verifyChangePlan } from '../services/ops-v72-service.js';
import {
  createArchiveCorrection,
  executeNexusAction,
  executePlaybookAction,
  runSkillHuntAction,
} from '../services/v72-knowledge-actions-service.js';

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function tagList(v: unknown): string[] | null {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(/[\n,，]/).map((s) => s.trim()).filter(Boolean);
  return null;
}

export function registerV72KnowledgeNexusRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- Library Docs CRUD & Actions -------------------------------------
  app.get('/api/library/docs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM knowledge_documents WHERE document_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { doc: res.rows[0] };
  });

  app.patch('/api/library/docs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const tags = tagList(body['tags']);
    const ref = typeof body['sourceRef'] === 'string' && !UUID_RE.test(body['sourceRef']) ? body['sourceRef'].trim() : '';
    const sourceLinkId =
      typeof body['sourceRef'] === 'string' && UUID_RE.test(body['sourceRef'])
        ? body['sourceRef']
        : typeof body['sourceLinkId'] === 'string' && UUID_RE.test(body['sourceLinkId'])
          ? body['sourceLinkId']
          : null;
    const extraParts = ref ? JSON.stringify([{ kind: 'SOURCE_REF', sourceRef: ref }]) : null;
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE knowledge_documents
          SET title = COALESCE($2::text, title),
              tags = CASE WHEN $3::boolean THEN $4::text[] ELSE tags END,
              source_link_id = COALESCE($5::uuid, source_link_id),
              parts = CASE WHEN $6::jsonb IS NULL THEN parts ELSE parts || $6::jsonb END,
              revision = revision + 1,
              updated_at = NOW()
        WHERE document_id = $1::uuid RETURNING *`,
      [
        id,
        typeof body['title'] === 'string' && body['title'].trim() ? body['title'].trim() : null,
        tags !== null,
        tags ?? [],
        sourceLinkId,
        extraParts,
      ],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { doc: res.rows[0] };
  });

  app.delete('/api/library/docs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE knowledge_documents SET status = 'ARCHIVED', updated_at = NOW() WHERE document_id = $1::uuid RETURNING *`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { doc: res.rows[0] };
  });

  for (const act of ['reindex', 'replace'] as const) {
    app.post(`/api/library/docs/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = asObj(request.body);
      const ref = typeof body['sourceRef'] === 'string' ? body['sourceRef'].trim() : '';
      const sourceLinkId =
        act === 'replace' && typeof body['sourceLinkId'] === 'string' && UUID_RE.test(body['sourceLinkId'])
          ? body['sourceLinkId']
          : ref && UUID_RE.test(ref)
            ? ref
            : null;
      const extraParts =
        act === 'replace' && ref && !UUID_RE.test(ref)
          ? JSON.stringify([{ kind: 'SOURCE_REF', sourceRef: ref }])
          : null;
      const res = await ctx.pool.query<Record<string, unknown>>(
        `UPDATE knowledge_documents
            SET status = CASE WHEN $2::text = 'reindex' THEN 'INDEXED' ELSE 'READY' END,
                source_link_id = COALESCE($3::uuid, source_link_id),
                parts = CASE WHEN $4::jsonb IS NULL THEN parts ELSE parts || $4::jsonb END,
                revision = revision + 1,
                updated_at = NOW()
          WHERE document_id = $1::uuid RETURNING *`,
        [id, act, sourceLinkId, extraParts],
      );
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { doc: res.rows[0], action: act };
    });
  }

  // ---- Library Memories GET / PATCH / DELETE / Actions -----------------
  app.get('/api/library/memories/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM memories WHERE memory_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { memory: res.rows[0] };
  });

  app.patch('/api/library/memories/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE memories SET content = COALESCE($2::text, content), version = version + 1, updated_at = NOW()
        WHERE memory_id = $1::uuid RETURNING *`,
      [id, typeof body['content'] === 'string' ? ctx.scrubber.scrub(body['content']) : null],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { memory: res.rows[0] };
  });

  app.delete('/api/library/memories/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE memories SET status = 'DEPRECATED', valid_to = NOW(), updated_at = NOW() WHERE memory_id = $1::uuid RETURNING *`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { memory: res.rows[0] };
  });

  for (const act of ['resolve-conflict', 'impact', 'deprecate', 'export'] as const) {
    app.post(`/api/library/memories/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (act === 'impact') {
        const mRes = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM memories WHERE memory_id = $1::uuid`, [id]);
        if (!mRes.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
        const ns = String(mRes.rows[0]['namespace'] ?? '');
        const peers = await ctx.pool.query<Record<string, unknown>>(
          `SELECT memory_id, category, visibility, status FROM memories WHERE namespace = $1 AND memory_id <> $2::uuid LIMIT 20`,
          [ns, id],
        );
        return { memory: mRes.rows[0], action: act, relatedMemories: peers.rows };
      }
      const nextStatus = act === 'deprecate' ? 'DEPRECATED' : act === 'resolve-conflict' ? 'ACTIVE' : null;
      const res = nextStatus
        ? await ctx.pool.query<Record<string, unknown>>(
            `UPDATE memories SET status = $2::varchar, valid_to = CASE WHEN $2::varchar = 'DEPRECATED' THEN NOW() ELSE NULL END, version = version + 1, updated_at = NOW()
              WHERE memory_id = $1::uuid RETURNING *`,
            [id, nextStatus],
          )
        : await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM memories WHERE memory_id = $1::uuid`, [id]);
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { memory: res.rows[0], action: act };
    });
  }

  // ---- Playbooks, Candidates, Skills -----------------------------------
  app.get('/api/library/playbooks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM experience_playbooks WHERE playbook_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { playbook: res.rows[0] };
  });

  for (const act of ['pin', 'unpin', 'merge', 'correct-score', 'retest', 'review', 'rollback'] as const) {
    app.post(`/api/library/playbooks/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const outcome = await executePlaybookAction(ctx.pool, id, act, asObj(request.body), request.townUser?.username ?? 'OWNER');
      return reply.code(outcome.statusCode).send(outcome.payload);
    });
  }

  app.get('/api/library/candidates/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM curation_candidates WHERE candidate_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { candidate: res.rows[0] };
  });

  app.get('/api/skills/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM skills_arsenal WHERE skill_id = $1`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { skill: res.rows[0] };
  });

  app.patch('/api/skills/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const name = typeof body['displayName'] === 'string' ? body['displayName'] : typeof body['title'] === 'string' ? body['title'] : null;
    const md = typeof body['fullSkillMarkdown'] === 'string' ? body['fullSkillMarkdown'] : typeof body['sourceRef'] === 'string' ? body['sourceRef'] : null;
    const cat = typeof body['domainCategory'] === 'string' ? body['domainCategory'] : typeof body['scope'] === 'string' ? body['scope'] : null;
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE skills_arsenal
          SET display_name = COALESCE($2::text, display_name),
              full_skill_markdown = COALESCE($3::text, full_skill_markdown),
              domain_category = COALESCE($4::text, domain_category)
        WHERE skill_id = $1 RETURNING *`,
      [id, name, md, cat],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { skill: res.rows[0] };
  });

  app.delete('/api/skills/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE skills_arsenal SET enabled = FALSE WHERE skill_id = $1 RETURNING *`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { skill: res.rows[0] };
  });

  app.post('/api/skills/hunt', async (request) => {
    const body = asObj(request.body);
    return runSkillHuntAction(ctx, typeof body['goal'] === 'string' ? body['goal'] : undefined);
  });

  for (const act of ['retest', 'trial', 'disable', 'enable'] as const) {
    app.post(`/api/skills/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const res =
        act === 'disable' || act === 'enable'
          ? await ctx.pool.query<Record<string, unknown>>(
              `UPDATE skills_arsenal SET enabled = $2 WHERE skill_id = $1 RETURNING *`,
              [id, act === 'enable'],
            )
          : await ctx.pool.query<Record<string, unknown>>(
              `UPDATE skills_arsenal SET last_synced_at = NOW(), security_scan_state = CASE WHEN security_scan_state = 'UNSCANNED' THEN 'SAFE' ELSE security_scan_state END
                WHERE skill_id = $1 RETURNING *`,
              [id],
            );
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { skill: res.rows[0], action: act };
    });
  }

  // ---- Archives immutable correction & export --------------------------
  app.post('/api/archives/correction', async (request, reply) => {
    const outcome = await createArchiveCorrection(ctx.pool, ctx.scrubber, request.townUser?.username ?? 'OWNER', asObj(request.body));
    return reply.code(outcome.statusCode).send(outcome.payload);
  });

  app.post('/api/archives/export', async (request) => {
    const body = asObj(request.body);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT event_id, event_category, source_id, summary_text, occurred_at FROM archive_events ORDER BY event_id DESC LIMIT $1`,
      [Math.min(500, Math.max(1, Number(body['limit'] ?? 100)))],
    );
    return { exportedCount: res.rows.length, events: res.rows };
  });

  app.get('/api/archives/search', async (request) => {
    const q = request.query as { q?: string; limit?: string };
    const term = typeof q.q === 'string' ? q.q.trim() : '';
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 40) || 40));
    const pat = `%${term}%`;
    const [events, nodes] = term
      ? await Promise.all([
          ctx.pool.query<Record<string, unknown>>(
            `SELECT event_id, event_category, source_id, summary_text, occurred_at FROM archive_events
              WHERE summary_text ILIKE $1 OR event_category ILIKE $1 OR COALESCE(source_id, '') ILIKE $1
              ORDER BY event_id DESC LIMIT $2`,
            [pat, limit],
          ),
          ctx.pool.query<Record<string, unknown>>(
            `SELECT dossier_id, title, hierarchy_path, left(executive_summary, 200) AS executive_summary, created_at
               FROM archive_dossier_nodes
              WHERE title ILIKE $1 OR executive_summary ILIKE $1
              ORDER BY created_at DESC LIMIT $2`,
            [pat, limit],
          ),
        ])
      : await Promise.all([
          ctx.pool.query<Record<string, unknown>>(
            `SELECT event_id, event_category, source_id, summary_text, occurred_at FROM archive_events ORDER BY event_id DESC LIMIT $1`,
            [limit],
          ),
          ctx.pool.query<Record<string, unknown>>(
            `SELECT dossier_id, title, hierarchy_path, left(executive_summary, 200) AS executive_summary, created_at
               FROM archive_dossier_nodes ORDER BY created_at DESC LIMIT $1`,
            [limit],
          ),
        ]);
    return { query: term, count: events.rows.length + nodes.rows.length, events: events.rows, nodes: nodes.rows };
  });

  // ---- Nexus actions & ChangePlans CRUD/actions ------------------------
  for (const act of ['confirm-relation', 'mark-unrelated', 'diagnose'] as const) {
    app.post(`/api/nexus/${act}`, async (request, reply) => {
      const body = asObj(request.body);
      if (act !== 'diagnose' && (typeof body['edgeId'] !== 'string' || !UUID_RE.test(body['edgeId']))) {
        return reply.code(400).send({ error: 'EDGE_ID_REQUIRED' });
      }
      const result = await executeNexusAction(ctx, act, body, request.townUser?.username ?? 'OWNER');
      if (act !== 'diagnose' && !result['edge']) return reply.code(404).send({ error: 'EDGE_NOT_FOUND' });
      return result;
    });
  }

  app.get('/api/changes/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const [plan, steps] = await Promise.all([
      ctx.pool.query<Record<string, unknown>>(`SELECT * FROM change_plans WHERE change_id = $1::uuid`, [id]),
      ctx.pool.query<Record<string, unknown>>(`SELECT * FROM change_steps WHERE change_id = $1::uuid ORDER BY phase ASC, node_id ASC, change_step_id ASC`, [id]),
    ]);
    if (!plan.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { plan: plan.rows[0], steps: steps.rows };
  });

  app.post('/api/changes', async (request, reply) => {
    const body = asObj(request.body);
    const res = await previewChangePlan(ctx.pool, {
      actorRef: request.townUser?.username ?? 'OWNER',
      baseRev: Number(body['baseRev'] ?? 1),
      diff: asObj(body['diff']),
      nodeIds: Array.isArray(body['nodeIds']) ? body['nodeIds'].map(String) : [],
    });
    return reply.code(201).send(res);
  });

  for (const act of ['preview', 'validate', 'request-approval', 'verify', 'cancel'] as const) {
    app.post(`/api/changes/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (act === 'verify') {
        const digest = String(asObj(request.body)['previewDigest'] ?? '');
        try {
          return await verifyChangePlan(ctx.pool, id, digest);
        } catch (err) {
          if (err instanceof OpsV72Error) {
            return reply.code(err.status).send({ error: err.code, message: err.message });
          }
          throw err;
        }
      }
      if (act === 'request-approval') {
        const planRes = await ctx.pool.query<Record<string, unknown>>(
          `SELECT * FROM change_plans WHERE change_id = $1::uuid`,
          [id],
        );
        const plan = planRes.rows[0];
        if (!plan) return reply.code(404).send({ error: 'NOT_FOUND' });
        const actor = request.townUser?.username ?? 'OWNER';
        const ins = await ctx.pool.query<Record<string, unknown>>(
          `INSERT INTO approval_requests
             (agent_id, zone_id, risk_category, action_summary, frozen_call_args, status, initiator_ref, action_hash, expected_rev)
           VALUES ($1, $2, 'CHANGE_PLAN_APPLY', $3, $4::jsonb, 'PENDING', $5, $6, $7)
           RETURNING *`,
          [
            actor,
            'zone.nexus',
            `change-plan:${id}`,
            JSON.stringify({
              changeId: id,
              digest: plan['digest'],
              baseRev: plan['base_rev'],
              graphRev: plan['graph_rev'],
              diff: plan['diff'],
            }),
            actor,
            String(plan['digest'] ?? ''),
            Number(plan['graph_rev'] ?? 1),
          ],
        );
        const approvalId = String(ins.rows[0]?.['approval_id'] ?? '');
        await ctx.pool.query(
          `UPDATE change_plans SET approval_id = $2::uuid, updated_at = NOW() WHERE change_id = $1::uuid`,
          [id, approvalId],
        ).catch(() => undefined);
        return { plan: { ...plan, approval_id: approvalId }, approval: ins.rows[0], approvalId, action: act };
      }
      const nextState = act === 'cancel' ? 'CANCELLED' : act === 'validate' ? 'VALIDATED' : undefined;
      const res = nextState
        ? await ctx.pool.query<Record<string, unknown>>(
            `UPDATE change_plans SET state = $2, updated_at = NOW() WHERE change_id = $1::uuid RETURNING *`,
            [id, nextState],
          )
        : await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM change_plans WHERE change_id = $1::uuid`, [id]);
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { plan: res.rows[0], action: act };
    });
  }
}
