import fs from 'node:fs/promises';
import path from 'node:path';
import { getOwnerDateString } from '@ai-town/model-router';
import {
  browseArchiveTree,
  ingestExperienceCandidate,
  upsertLifeConciergeItem,
} from '@ai-town/municipal-zones';
import { CausalDimensionSchema } from '@ai-town/shared-types';
import type { TransferBundle } from '@ai-town/vault-security';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import { exportTownBackup, restoreTownBackup } from '../services/backup-service.js';
import { syncOccurrenceForItem } from '../services/concierge-v72-service.js';

const CreatePlaybookSchema = z.object({
  scopeZoneId: z.string().min(1).max(64),
  whenScenario: z.string().min(1),
  pitfallWarning: z.string().min(1),
  provenSolution: z.string().min(1),
  isPinnedIronLaw: z.boolean().optional(),
  confidenceScore: z.number().min(0).max(1).optional(),
});

const CreateSkillSchema = z.object({
  skillId: z.string().min(1).max(96),
  displayName: z.string().min(1).max(128),
  domainCategory: z.string().min(1).max(32),
  briefTriggerDesc: z.string().min(1).max(256),
  fullSkillMarkdown: z.string().min(1),
  sourceRepoUrl: z.string().url().optional(),
  upstreamCommitSha: z.string().max(64).optional(),
});

const ConciergeUpsertSchema = z.object({
  category: z.string().min(1).max(32),
  dedupFingerprint: z.string().max(128).optional(),
  title: z.string().min(1).max(256),
  calendarType: z.enum(['SOLAR', 'LUNAR']).default('SOLAR'),
  recurrenceRule: z.enum(['ONCE', 'YEARLY', 'MONTHLY']).default('ONCE'),
  solarDate: z.string().optional(),
  lunarMonth: z.number().int().min(1).max(12).optional(),
  lunarDay: z.number().int().min(1).max(30).optional(),
  isLeapMonth: z.boolean().optional(),
  remindHour: z.number().int().min(0).max(23).optional(),
  remindMinute: z.number().int().min(0).max(59).optional(),
  advanceRemindDays: z.array(z.number().int().min(0)).optional(),
  autoErrandPolicy: z.enum(['REMIND_ONLY', 'ASK_TO_ACT', 'AUTO_DELEGATE']).optional(),
});

const BackupExportSchema = z.object({
  transferPassphrase: z.string().min(8).max(256),
});

const BackupRestoreSchema = z.object({
  transferPassphrase: z.string().min(8).max(256),
  bundleBase64: z.string().min(1).optional(),
  transferBundle: z.record(z.string(), z.unknown()).optional(),
});

export function registerKnowledgeBackupRoutes(
  app: FastifyInstance,
  ctx: TownServerContext,
): void {
  // Archives & Library
  app.get('/api/archives/tree', async (request) => {
    const q = request.query as { parent_id?: string };
    return browseArchiveTree(ctx.pool, q.parent_id ?? null);
  });

  app.get('/api/library/playbooks', async (request) => {
    const q = request.query as { scopeZoneId?: string; status?: string };
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (q.scopeZoneId) {
      values.push(q.scopeZoneId);
      clauses.push(`scope_zone_id = $${values.length}`);
    }
    if (q.status) {
      values.push(q.status);
      clauses.push(`status = $${values.length}`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    // `do_rule` is the name the library view was written against; the column has
    // always been `proven_solution`, so every card rendered with an empty rule
    // and every save wrote back nothing. Both names now describe the same value.
    const res = await ctx.pool.query(
      `SELECT *, proven_solution AS do_rule FROM experience_playbooks ${whereSql} ORDER BY is_pinned_iron_law DESC, confidence_score DESC, updated_at DESC`,
      values,
    );
    return { playbooks: res.rows };
  });

  app.post('/api/library/playbooks', async (request, reply) => {
    const parsed = CreatePlaybookSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const result = await ingestExperienceCandidate(
      ctx.pool,
      ctx.sanitizer,
      parsed.data,
      { scrubber: ctx.scrubber, embed: ctx.embedQuery },
    );
    return reply.code(201).send(result);
  });

  app.patch('/api/library/playbooks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    // The library view sends `is_pinned_iron_law` and `do_rule` (the DB column
    // names) while the REST contract documents camelCase; accepting both is the
    // only way a toggle and a rule edit both land.
    const body = (request.body ?? {}) as {
      status?: string;
      isPinnedIronLaw?: boolean;
      is_pinned_iron_law?: boolean;
      doRule?: string;
      do_rule?: string;
      provenSolution?: string;
      proven_solution?: string;
      solution?: string;
      title?: string;
      pitfallWarning?: string;
      problem?: string;
      whenScenario?: string;
    };
    const pinned =
      body.isPinnedIronLaw !== undefined ? body.isPinnedIronLaw : body.is_pinned_iron_law;
    const rule =
      body.provenSolution ?? body.proven_solution ?? body.doRule ?? body.do_rule ?? body.solution;
    const warning = body.pitfallWarning ?? body.title;
    const scenario = body.whenScenario ?? body.problem;
    const res = await ctx.pool.query(
      `UPDATE experience_playbooks
       SET status = COALESCE($2, status),
           is_pinned_iron_law = COALESCE($3, is_pinned_iron_law),
           proven_solution = COALESCE($4, proven_solution),
           pitfall_warning = COALESCE($5, pitfall_warning),
           when_scenario = COALESCE($6, when_scenario),
           revision = revision + 1,
           updated_at = NOW()
       WHERE playbook_id = $1
       RETURNING *, proven_solution AS do_rule`,
      [id, body.status ?? null, pinned ?? null, rule ?? null, warning ?? null, scenario ?? null],
    );
    if (res.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { playbook: res.rows[0] };
  });

  app.delete('/api/library/playbooks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query(`DELETE FROM experience_playbooks WHERE playbook_id = $1`, [id]);
    if (res.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { ok: true, playbookId: id };
  });

  app.post('/api/library/docs/upload', async (request, reply) => {
    const parsed = z
      .object({ title: z.string().min(1), content: z.string().min(1), category: z.string().default('PUBLIC_DOC') })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const sanitized = ctx.sanitizer.sanitize(parsed.data.content);
    const res = await ctx.pool.query(
      `INSERT INTO memories (namespace, category, content, metadata_json)
       VALUES ('kb:public', $1, $2, $3::jsonb)
       RETURNING memory_id, namespace, category, content, created_at`,
      [parsed.data.category, sanitized.sanitizedText, JSON.stringify({ title: parsed.data.title })],
    );
    return reply.code(201).send({ document: res.rows[0], safe: sanitized.safe, flags: sanitized.flags });
  });


  /*
   * Recent immutable events, for the archives waveform.
   *
   * The panel drew `Math.sin` bars and called it the event river: it never read
   * `archive_events` at all, so a quiet town and a busy one looked identical.
   * Only what the waveform needs — no payloads.
   */
  app.get('/api/archives/events', async (request) => {
    const q = request.query as { limit?: string };
    const limit = Math.max(1, Math.min(200, Number(q.limit ?? 60) || 60));
    const res = await ctx.pool.query(
      `SELECT event_id, event_category, source_id, is_untrusted_ext,
              left(summary_text, 240) AS summary_text, occurred_at
       FROM archive_events
       ORDER BY occurred_at DESC, event_id DESC
       LIMIT $1`,
      [limit],
    );
    return { events: res.rows };
  });

  /*
   * One resident's history: activations, dossiers and tasks.
   *
   * The roster in this panel listed names and nothing else — a "履历袋" that
   * could not be opened. Everything here is a real query on that agent's own
   * rows; nothing is synthesised when a section is empty.
   */
  app.get('/api/archives/resident/:agentId', async (request) => {
    const { agentId } = request.params as { agentId: string };
    const [activations, dossiers, tasks] = await Promise.all([
      ctx.pool.query(
        `SELECT activation_id, wakeup_source, zone_id, task_id, status,
                prompt_tokens + thinking_tokens + output_tokens AS tokens,
                duration_ms, left(summary_text, 200) AS summary_text, created_at
         FROM agent_activation_logs
         WHERE agent_id = $1
         ORDER BY created_at DESC
         LIMIT 20`,
        [agentId],
      ),
      ctx.pool.query(
        `SELECT dossier_id, hierarchy_path, level_depth, title,
                left(executive_summary, 160) AS executive_summary, created_at
         FROM archive_dossier_nodes
         WHERE subject_ref_id = $1 OR hierarchy_path LIKE '%' || $1 || '%'
         ORDER BY level_depth DESC, created_at DESC
         LIMIT 20`,
        [agentId],
      ),
      /*
       * `tasks` records `created_at` and `completed_at`; there is no
       * `updated_at`, so ordering by it made this whole endpoint 500. A task's
       * most recent change is its completion when it has one, else its creation.
       */
      ctx.pool.query(
        `SELECT task_id, title, status, created_at, completed_at
         FROM tasks
         WHERE assigned_agent_id = $1
         ORDER BY COALESCE(completed_at, created_at) DESC
         LIMIT 10`,
        [agentId],
      ),
    ]);
    return {
      agentId,
      activations: activations.rows,
      dossiers: dossiers.rows,
      tasks: tasks.rows,
    };
  });

  /*
   * Long-term memories, for the library nebula.
   *
   * The nebula only plotted `experience_playbooks`, so the memory table — the
   * larger half of what the library is supposed to hold — was invisible. Bodies
   * are truncated: the graph needs labels, not whole documents.
   */
  app.get('/api/library/memories', async (request) => {
    const q = request.query as { limit?: string; namespace?: string };
    const limit = Math.max(1, Math.min(300, Number(q.limit ?? 120) || 120));
    const namespace = typeof q.namespace === 'string' && q.namespace ? q.namespace : null;
    const res = namespace
      ? await ctx.pool.query(
          `SELECT memory_id, namespace, category, left(content, 400) AS content,
                  (embedding IS NOT NULL) AS has_embedding, created_at
           FROM memories
           WHERE namespace = $1
           ORDER BY created_at DESC
           LIMIT $2`,
          [namespace, limit],
        )
      : await ctx.pool.query(
          `SELECT memory_id, namespace, category, left(content, 400) AS content,
                  (embedding IS NOT NULL) AS has_embedding, created_at
           FROM memories
           ORDER BY created_at DESC
           LIMIT $1`,
          [limit],
        );
    return { memories: res.rows };
  });

  // Skills Arsenal
  app.get('/api/skills', async () => {
    const res = await ctx.pool.query(`SELECT * FROM skills_arsenal ORDER BY created_at DESC`);
    return { skills: res.rows };
  });

  app.post('/api/skills', async (request, reply) => {
    const parsed = CreateSkillSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const scan = ctx.skillScanner.scan(parsed.data.fullSkillMarkdown);
    const scanState =
      scan.severity === 'CLEAN'
        ? 'VERIFIED_SAFE'
        : scan.severity === 'MALICIOUS'
          ? 'REJECTED_MALICIOUS'
          : 'QUARANTINED';
    const res = await ctx.pool.query(
      `INSERT INTO skills_arsenal
         (skill_id, display_name, domain_category, brief_trigger_desc, full_skill_markdown,
          source_repo_url, upstream_commit_sha, security_scan_state, security_report_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (skill_id) DO UPDATE
       SET prev_skill_markdown = skills_arsenal.full_skill_markdown,
           display_name = EXCLUDED.display_name,
           full_skill_markdown = EXCLUDED.full_skill_markdown,
           security_scan_state = EXCLUDED.security_scan_state,
           security_report_json = EXCLUDED.security_report_json,
           last_synced_at = NOW()
       RETURNING *`,
      [
        parsed.data.skillId,
        parsed.data.displayName,
        parsed.data.domainCategory,
        parsed.data.briefTriggerDesc,
        scan.sanitizedText,
        parsed.data.sourceRepoUrl ?? null,
        parsed.data.upstreamCommitSha ?? null,
        scanState,
        JSON.stringify({ severity: scan.severity, flags: scan.flags }),
      ],
    );
    const skill = res.rows[0] as Record<string, unknown>;

    // Spec 8.3 #10: a clean skill must be visible town-wide immediately. Only
    // VERIFIED_SAFE is announced — telling agents about a quarantined skill
    // would invite them to borrow something the scanner distrusts.
    if (scanState === 'VERIFIED_SAFE') {
      ctx.wsHub.publishVisual('SKILL_LISTED', {
        skillId: String(skill['skill_id']),
        displayName: String(skill['display_name']),
        domainCategory: String(skill['domain_category']),
      });

      // Wake the curator so the town index picks it up on the next pass rather
      // than waiting for an unrelated event.
      await ctx.eventQueue
        .enqueueEvent(ctx.pool, {
          eventType: 'SKILL_INDEX_REFRESH',
          targetAgentId: 'curator',
          coalesceKey: 'skill:index-refresh',
          priority: 40,
          payload: { skillId: String(skill['skill_id']) },
        })
        .catch(() => null);
    }

    return reply.code(201).send({ skill, scan });
  });

  // ---- skill_hub periodic hunt ------------------------------------------
  // The 12h cron needs an entry point that is also callable by an operator or a
  // test, so the schedule is observable instead of invisible.
  app.post('/api/skills/hunt-now', async () => {
    if (!ctx.skillHunt) {
      return { ok: false, reason: 'skill hunt scheduler not configured' };
    }
    const summary = await ctx.skillHunt.huntNow();
    return { ok: true, summary, status: ctx.skillHunt.status() };
  });

  app.get('/api/skills/hunt-status', async () => {
    if (!ctx.skillHunt) {
      return { ok: false, reason: 'skill hunt scheduler not configured' };
    }
    return { ok: true, status: ctx.skillHunt.status() };
  });

  app.post('/api/skills/:id/sync', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query(
      `UPDATE skills_arsenal SET last_synced_at = NOW() WHERE skill_id = $1 RETURNING *`,
      [id],
    );
    if (res.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { ok: true, skill: res.rows[0] };
  });

  app.post('/api/skills/:id/rollback', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query(
      `UPDATE skills_arsenal
       SET full_skill_markdown = prev_skill_markdown,
           prev_skill_markdown = full_skill_markdown,
           last_synced_at = NOW()
       WHERE skill_id = $1 AND prev_skill_markdown IS NOT NULL
       RETURNING *`,
      [id],
    );
    if (res.rowCount === 0) {
      return reply.code(404).send({ error: 'NO_PREVIOUS_SNAPSHOT', message: 'Skill or previous snapshot missing' });
    }
    return { ok: true, skill: res.rows[0] };
  });

  // Nexus Graph
  app.get('/api/nexus/graph', async (request) => {
    const q = request.query as { dimension?: string };
    const dimParsed = q.dimension ? CausalDimensionSchema.safeParse(q.dimension) : null;
    return ctx.nexus.loadGraph(ctx.pool, dimParsed?.success ? dimParsed.data : undefined);
  });

  /**
   * Names what several failing zones have in common (spec 4.1).
   *
   * `findCommonCauses` implemented the intersection and had no caller, so the
   * one-second common-cause answer was unavailable to the console.
   */
  app.post('/api/nexus/common-cause', async (request, reply) => {
    const parsed = z
      .object({ zoneIds: z.array(z.string().min(1)).min(2).max(50) })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT' });
    const nodeIds = parsed.data.zoneIds.map((id) => (id.startsWith('zone:') ? id : `zone:${id}`));
    const result = await ctx.nexus.findCommonCauses(ctx.pool, nodeIds);
    return result;
  });

  app.post('/api/nexus/preview-blast', async (request, reply) => {
    const parsed = z.object({ nodeId: z.string().min(1), maxDepth: z.number().int().positive().optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT' });
    return ctx.nexus.previewBlastRadius(ctx.pool, parsed.data.nodeId, parsed.data.maxDepth);
  });

  app.post('/api/nexus/cascade-switch', async (request, reply) => {
    const parsed = z
      .object({
        nodeId: z.string().min(1),
        endpointUrl: z.string().optional(),
        secretAlias: z.string().optional(),
        configVersion: z.number().int().optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT' });
    /*
     * No prober on this route, so nothing here can verify a resource.
     *
     * `cascadeSyncAndVerify` without a verifier falls back to "pointer-sync-ok": the
     * pointer write was reported as health, and the graph turned green for nodes
     * nobody checked. Passing an explicit verifier that refuses makes the result
     * honest — the nodes are marked unverified and the caller can schedule a real
     * probe.
     */
    const outcome = await ctx.nexus.cascadeSyncAndVerify(
      ctx.pool,
      parsed.data.nodeId,
      parsed.data,
      async () => ({
        ok: false,
        detail: 'unverified: this route has no resource prober; run a real probe before treating the pointer as health',
      }),
    );
    return { ...outcome, allVerified: false };
  });

  // Concierge
  app.get('/api/concierge', async () => {
    const res = await ctx.pool.query(`SELECT * FROM life_concierge_items ORDER BY next_due_at ASC NULLS LAST`);
    return { items: res.rows };
  });

  app.post('/api/concierge', async (request, reply) => {
    const parsed = ConciergeUpsertSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const ownerTz = await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai');
    const item = await upsertLifeConciergeItem(ctx.pool, ownerTz, parsed.data);
    await syncOccurrenceForItem(ctx.pool, item as never).catch(() => undefined);
    return reply.code(201).send({ item });
  });

  app.patch('/api/concierge/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { status?: string; title?: string; category?: string; kind?: string; nextDueAt?: string };
    const due = body.nextDueAt && Number.isFinite(new Date(body.nextDueAt).getTime()) ? new Date(body.nextDueAt).toISOString() : null;
    const cat = body.category ?? body.kind ?? null;
    const res = await ctx.pool.query(
      `UPDATE life_concierge_items
       SET status = COALESCE($2, status),
           title = COALESCE($3, title),
           category = COALESCE($4, category),
           next_due_at = COALESCE($5::timestamptz, next_due_at),
           version = version + 1,
           updated_at = NOW()
       WHERE item_id = $1 RETURNING *`,
      [id, body.status ?? null, body.title ?? null, cat, due],
    );
    if (res.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { item: res.rows[0] };
  });

  // Depot & Telemetry
  app.get('/api/depot', async () => {
    const res = await ctx.pool.query(
      `SELECT d.*,
              l.link_id AS "linkId",
              COALESCE(l.file_name, d.file_name) AS file_name,
              (d.is_pinned OR COALESCE(l.pinned, FALSE)) AS is_pinned,
              l.owner_ref AS link_owner_ref,
              l.recipient_ref,
              l.pinned AS link_pinned,
              l.expires_at AS link_expires_at
         FROM depot_artifacts d
         LEFT JOIN LATERAL (
           SELECT link_id, file_name, pinned, owner_ref, recipient_ref, expires_at
             FROM artifact_links
            WHERE artifact_uri = d.artifact_uri AND revoked_at IS NULL
            ORDER BY created_at DESC
            LIMIT 1
         ) l ON TRUE
        ORDER BY d.created_at DESC
        LIMIT 200`,
    );
    return { artifacts: res.rows };
  });

  /**
   * One stored artifact's bytes.
   *
   * The content type is read back from `depot_artifacts` rather than forced to
   * `application/octet-stream`: the chat bubble renders an `<img>` for an image attachment,
   * and a browser that receives a generic binary type downloads it instead of showing it.
   * The stored MIME is the one the uploader declared, so it is the best answer available.
   */
  app.get('/api/depot/file/*', async (request, reply) => {
    const wildcard = (request.params as { '*': string })['*'] ?? '';
    const depotRoot = path.resolve(ctx.dataDir, 'depot');
    const resolved = path.resolve(depotRoot, wildcard);
    if (!resolved.startsWith(`${depotRoot}${path.sep}`)) {
      return reply.code(403).send({ error: 'FORBIDDEN' });
    }

    // `<hash>/<file name>`: the hash is what the row is keyed by.
    const [hashSegment] = wildcard.split('/');
    const type = await ctx.pool
      .query<{ mime_type: string | null }>(
        `SELECT mime_type FROM depot_artifacts WHERE sha256_hash = $1 LIMIT 1`,
        [hashSegment ?? ''],
      )
      .then((res) => res.rows[0]?.mime_type ?? null)
      .catch(() => null);

    try {
      const content = await fs.readFile(resolved);
      return reply.type(type ?? 'application/octet-stream').send(content);
    } catch {
      return reply.code(404).send({ error: 'NOT_FOUND' });
    }
  });

  app.post('/api/depot/cleanup', async () => {
    /*
     * Same prune as the ticker, not a bare DELETE (F07).
     *
     * The old statement removed the row and left the file: it ignored `is_pinned`'s
     * referrers entirely and produced orphan files on disk. `pruneTemporaryArtifacts`
     * checks references (task outputs, chat attachments, frozen approvals, pins),
     * unlinks the file, then deletes the row — the two paths now share one rule.
     */
    const removed = await ctx.depot.pruneTemporaryArtifacts(7);
    return { ok: true, deletedCount: removed };
  });

  app.get('/api/telemetry/overview', async () => {
    const ownerTz = await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai');
    const ledgerDate = getOwnerDateString(ownerTz);
    /*
     * The war report used to be assembled on the client from fields the server
     * never sent: `totalTasks` and `successRate` fell back to 0 and 100%, and the
     * hourly chart fell back to five hardcoded bars. Those numbers are computed
     * here now, from the rows that actually record them.
     */
    const [zonesRes, agentsRes, approvalsRes, ledgersRes, tasksRes, hourlyRes] = await Promise.all([
      ctx.pool.query(`SELECT runtime_status, COUNT(*)::int AS count FROM zones GROUP BY runtime_status`),
      ctx.pool.query(`SELECT lifecycle_state, COUNT(*)::int AS count FROM agents GROUP BY lifecycle_state`),
      ctx.pool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM approval_requests WHERE status = 'PENDING'`),
      ctx.pool.query(`SELECT * FROM quota_ledgers WHERE ledger_date = $1`, [ledgerDate]),
      ctx.pool.query<{ total: number; completed: number; settled: number }>(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed,
                COUNT(*) FILTER (WHERE status IN ('COMPLETED', 'FAILED_ESCALATED', 'REJECTED_REWORK'))::int AS settled
         FROM tasks`,
      ),
      ctx.pool.query<{ hour: string; tokens: number }>(
        `SELECT to_char(date_trunc('hour', created_at AT TIME ZONE $1), 'HH24:00') AS hour,
                SUM(prompt_tokens + thinking_tokens + output_tokens)::int AS tokens
         FROM agent_activation_logs
         WHERE (created_at AT TIME ZONE $1)::date = $2::date
         GROUP BY 1
         ORDER BY 1`,
        [ownerTz, ledgerDate],
      ),
    ]);
    const taskCounts = tasksRes.rows[0] ?? { total: 0, completed: 0, settled: 0 };
    const totalTokensToday = ledgersRes.rows.reduce(
      (sum, row) => sum + Number((row as { consumed_tokens?: unknown }).consumed_tokens ?? 0),
      0,
    );
    return {
      ledgerDate,
      awakeProcessCount: ctx.supervisor.getAwakeZones().length,
      zonesByStatus: zonesRes.rows,
      agentsByState: agentsRes.rows,
      pendingApprovals: Number(approvalsRes.rows[0]?.c ?? '0'),
      quotaLedgers: ledgersRes.rows,
      totalTokensToday,
      totalTasks: Number(taskCounts.total ?? 0),
      /**
       * Null — not 1 — when nothing has settled yet: an honest "no data" the
       * panel can render as `—`, because "100% pass rate" on zero tasks is a
       * claim nobody made.
       */
      successRate:
        Number(taskCounts.settled ?? 0) > 0
          ? Number(taskCounts.completed ?? 0) / Number(taskCounts.settled ?? 1)
          : null,
      hourlySeries: hourlyRes.rows,
    };
  });

  app.get('/api/telemetry/activations', async (request) => {
    const q = request.query as { limit?: string; agentId?: string };
    const limit = Math.max(1, Math.min(200, Number(q.limit ?? 50) || 50));
    const res = q.agentId
      ? await ctx.pool.query(
          `SELECT * FROM agent_activation_logs WHERE agent_id = $1 ORDER BY created_at DESC LIMIT $2`,
          [q.agentId, limit],
        )
      : await ctx.pool.query(
          `SELECT * FROM agent_activation_logs ORDER BY created_at DESC LIMIT $1`,
          [limit],
        );
    return { activations: res.rows };
  });

  // Encrypted Backup Export & Restore
  app.post('/api/backup/export', async (request, reply) => {
    const parsed = BackupExportSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'TRANSFER_PASSPHRASE_REQUIRED',
        message: 'transferPassphrase (min 8 chars) is required for backup export',
      });
    }
    return exportTownBackup(ctx, parsed.data.transferPassphrase);
  });

  app.post('/api/backup/restore', async (request, reply) => {
    const parsed = BackupRestoreSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    return restoreTownBackup(ctx, {
      transferPassphrase: parsed.data.transferPassphrase,
      bundleBase64: parsed.data.bundleBase64,
      transferBundle: parsed.data.transferBundle as unknown as TransferBundle | undefined,
    });
  });
}
