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
    };
    const pinned =
      body.isPinnedIronLaw !== undefined ? body.isPinnedIronLaw : body.is_pinned_iron_law;
    const rule = body.provenSolution ?? body.proven_solution ?? body.doRule ?? body.do_rule;
    const res = await ctx.pool.query(
      `UPDATE experience_playbooks
       SET status = COALESCE($2, status),
           is_pinned_iron_law = COALESCE($3, is_pinned_iron_law),
           proven_solution = COALESCE($4, proven_solution),
           updated_at = NOW()
       WHERE playbook_id = $1
       RETURNING *, proven_solution AS do_rule`,
      [id, body.status ?? null, pinned ?? null, rule ?? null],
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
    return ctx.nexus.cascadeSyncAndVerify(ctx.pool, parsed.data.nodeId, parsed.data);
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
    return reply.code(201).send({ item });
  });

  app.patch('/api/concierge/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { status?: string };
    const res = await ctx.pool.query(
      `UPDATE life_concierge_items SET status = COALESCE($2, status), updated_at = NOW() WHERE item_id = $1 RETURNING *`,
      [id, body.status ?? null],
    );
    if (res.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { item: res.rows[0] };
  });

  // Depot & Telemetry
  app.get('/api/depot', async () => {
    const res = await ctx.pool.query(`SELECT * FROM depot_artifacts ORDER BY created_at DESC LIMIT 200`);
    return { artifacts: res.rows };
  });

  app.get('/api/depot/file/*', async (request, reply) => {
    const wildcard = (request.params as { '*': string })['*'] ?? '';
    const depotRoot = path.resolve(ctx.dataDir, 'depot');
    const resolved = path.resolve(depotRoot, wildcard);
    if (!resolved.startsWith(`${depotRoot}${path.sep}`)) {
      return reply.code(403).send({ error: 'FORBIDDEN' });
    }
    try {
      const content = await fs.readFile(resolved);
      return reply.type('application/octet-stream').send(content);
    } catch {
      return reply.code(404).send({ error: 'NOT_FOUND' });
    }
  });

  app.post('/api/depot/cleanup', async () => {
    const res = await ctx.pool.query(
      `DELETE FROM depot_artifacts WHERE is_pinned = FALSE AND expires_at IS NOT NULL AND expires_at < NOW()`,
    );
    return { ok: true, deletedCount: res.rowCount ?? 0 };
  });

  app.get('/api/telemetry/overview', async () => {
    const ownerTz = await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai');
    const ledgerDate = getOwnerDateString(ownerTz);
    const [zonesRes, agentsRes, approvalsRes, ledgersRes] = await Promise.all([
      ctx.pool.query(`SELECT runtime_status, COUNT(*)::int AS count FROM zones GROUP BY runtime_status`),
      ctx.pool.query(`SELECT lifecycle_state, COUNT(*)::int AS count FROM agents GROUP BY lifecycle_state`),
      ctx.pool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM approval_requests WHERE status = 'PENDING'`),
      ctx.pool.query(`SELECT * FROM quota_ledgers WHERE ledger_date = $1`, [ledgerDate]),
    ]);
    return {
      ledgerDate,
      awakeProcessCount: ctx.supervisor.getAwakeZones().length,
      zonesByStatus: zonesRes.rows,
      agentsByState: agentsRes.rows,
      pendingApprovals: Number(approvalsRes.rows[0]?.c ?? '0'),
      quotaLedgers: ledgersRes.rows,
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
