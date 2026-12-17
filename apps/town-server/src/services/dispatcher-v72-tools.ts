import crypto from 'node:crypto';
import { cfg, SYSTEM_CONFIG_DEFAULTS, type AgentRole } from '@ai-town/shared-types';
import type { Pool } from 'pg';

import { recheckWait } from './autonomy-coordination-service.js';
import { campaignReadiness } from './campaign-service.js';
import { previewChangePlan, transitionIncident } from './ops-v72-service.js';
import {
  attachCapabilityWaiter,
  createOrGetFoundryBuild,
  listIntakeWaiters,
  stageZoneRelease,
  transitionFoundryBuild,
  verifyZoneRelease,
} from './release-readiness-service.js';
import type { ToolExecutionResult } from './agent-tool-dispatcher.js';

export interface V72AgentActor {
  readonly agentId: string;
  readonly role: AgentRole;
  readonly zoneId: string;
  readonly taskId?: string;
}

const V72_TOOL_SET = new Set([
  'update_agent_schedule',
  'request_reserve_quota',
  'open_war_room',
  'spawn_tidal_clones',
  'update_strategic_horizon',
  'request_capability',
  'list_capability_waiters',
  'update_town_config',
  'report_sensor_event',
  'submit_playbook',
  'propose_skill',
  'preview_dependency_change',
  'request_maintenance',
  'propose_adapter',
  'build_trial',
  'run_acceptance',
  'get_goal_readiness',
  'get_handover_status',
  'request_wait_recheck',
]);

export function isV72KernelTool(toolName: string): boolean {
  return V72_TOOL_SET.has(toolName);
}

function okResult(
  callId: string,
  data: Record<string, unknown>,
  extra?: {
    artifactRefs?: string[];
    nextAllowedActions?: string[];
    orbType?: ToolExecutionResult['orbType'];
    productive?: boolean;
  },
): ToolExecutionResult {
  return {
    content: JSON.stringify({
      ok: true,
      callId,
      data,
      artifactRefs: extra?.artifactRefs ?? [],
      nextAllowedActions: extra?.nextAllowedActions ?? [],
    }),
    orbType: extra?.orbType,
    productive: extra?.productive ?? true,
  };
}

function errResult(callId: string, error: string): ToolExecutionResult {
  return {
    content: JSON.stringify({
      ok: false,
      callId,
      error,
      artifactRefs: [],
      nextAllowedActions: [],
    }),
    productive: false,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export async function executeV72KernelTool(
  pool: Pool,
  scrubber: { scrub(v: string): string },
  toolName: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  const callId = `v72_${crypto.randomUUID().slice(0, 12)}`;
  try {
    switch (toolName) {
      case 'update_agent_schedule':
        return await handleUpdateSchedule(pool, scrubber, callId, args, agent);
      case 'request_reserve_quota':
        return await handleRequestReserveQuota(pool, scrubber, callId, args, agent);
      case 'open_war_room':
        return await handleOpenWarRoom(pool, scrubber, callId, args, agent);
      case 'spawn_tidal_clones':
        return await handleSpawnTidalClones(pool, callId, args);
      case 'update_strategic_horizon':
        return await handleUpdateHorizon(pool, callId, args, agent);
      case 'request_capability':
        return await handleRequestCapability(pool, callId, args);
      case 'list_capability_waiters': {
        const intakeId = String(args['intakeId'] ?? '');
        if (!intakeId) return errResult(callId, 'intakeId is required');
        const waiters = await listIntakeWaiters(pool, intakeId);
        return okResult(callId, { intakeId, waiters });
      }
      case 'update_town_config':
        return await handleUpdateTownConfig(pool, callId, args, agent);
      case 'report_sensor_event':
        return await handleReportSensorEvent(pool, scrubber, callId, args, agent);
      case 'submit_playbook':
        return await handleSubmitPlaybook(pool, callId, args, agent);
      case 'propose_skill':
        return await handleProposeSkill(pool, callId, args, agent);
      case 'preview_dependency_change':
        return await handlePreviewDependencyChange(pool, callId, args, agent);
      case 'request_maintenance':
        return await handleRequestMaintenance(pool, callId, args, agent);
      case 'propose_adapter':
        return await handleProposeAdapter(pool, callId, args, agent);
      case 'build_trial':
        return await handleBuildTrial(pool, callId, args);
      case 'run_acceptance':
        return await handleRunAcceptance(pool, callId, args);
      case 'get_goal_readiness': {
        const campaignId = String(args['campaignId'] ?? '');
        if (!campaignId) return errResult(callId, 'campaignId is required');
        const readiness = await campaignReadiness(pool, campaignId);
        return okResult(callId, { campaignId, readiness });
      }
      case 'get_handover_status': {
        const businessKey = String(args['businessKey'] ?? '');
        if (!businessKey) return errResult(callId, 'businessKey is required');
        const res = await pool.query(
          `SELECT handover_id, business_key, consumer_id, owner_ref, state, received_at, handled_at, result_ref
             FROM handover_receipts
            WHERE business_key = $1
            ORDER BY created_at DESC`,
          [businessKey],
        );
        return okResult(callId, { businessKey, receipts: res.rows });
      }
      case 'request_wait_recheck': {
        const waitId = String(args['waitId'] ?? '');
        if (!waitId) return errResult(callId, 'waitId is required');
        const rechecked = await recheckWait(pool, waitId);
        return okResult(callId, { waitId: rechecked.wait.wait_id, state: rechecked.wait.state, nextCheck: rechecked.wait.next_check, successorCreated: rechecked.successorCreated });
      }
      default:
        return errResult(callId, `unhandled v72 tool ${toolName}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'tool execution failed';
    return errResult(callId, message);
  }
}

async function handleUpdateSchedule(
  pool: Pool,
  scrubber: { scrub(v: string): string },
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  const scheduleId = String(args['scheduleId'] ?? args['id'] ?? '');
  const diff = asRecord(args['diff']);
  if (!scheduleId) return errResult(callId, 'scheduleId is required');
  const existing = await pool.query<{ schedule_kind: string; creator_agent_id: string | null }>(
    `SELECT schedule_kind, creator_agent_id FROM agent_schedules WHERE schedule_id = $1`,
    [scheduleId],
  );
  const row = existing.rows[0];
  if (!row) return errResult(callId, `schedule ${scheduleId} not found`);
  if (row.schedule_kind === 'SYSTEM_LIFE_PULSE') {
    return errResult(callId, 'SYSTEM_LIFE_PULSE schedules cannot be modified by agents');
  }
  if (agent.role !== 'MAYOR' && row.creator_agent_id && row.creator_agent_id !== agent.agentId) {
    return errResult(callId, 'forbidden to update another agent schedule');
  }
  const cronExpr = diff['cronExpr'] ?? diff['cron_expr'];
  const wakeReason = diff['wakeReason'] ?? diff['wake_reason'];
  const enabled = typeof diff['enabled'] === 'boolean' ? diff['enabled'] : null;
  const budget = typeof diff['perRunTokenBudget'] === 'number' ? diff['perRunTokenBudget'] : null;
  const nextRunAt = diff['nextRunAt'] ?? diff['next_run_at'];
  const upd = await pool.query<{ schedule_id: string; version: number; next_run_at: string }>(
    `UPDATE agent_schedules
        SET cron_expr = COALESCE($2::varchar, cron_expr),
            wake_reason = COALESCE($3::text, wake_reason),
            enabled = COALESCE($4::boolean, enabled),
            per_run_token_budget = COALESCE($5::bigint, per_run_token_budget),
            next_run_at = COALESCE($6::timestamptz, next_run_at),
            version = version + 1
      WHERE schedule_id = $1
      RETURNING schedule_id, version, next_run_at::text`,
    [
      scheduleId,
      typeof cronExpr === 'string' ? cronExpr : null,
      typeof wakeReason === 'string' ? scrubber.scrub(wakeReason) : null,
      enabled,
      budget,
      typeof nextRunAt === 'string' ? nextRunAt : null,
    ],
  );
  const updated = upd.rows[0]!;
  return okResult(callId, {
    scheduleId: updated.schedule_id,
    version: updated.version,
    nextRunAt: updated.next_run_at,
  });
}

async function handleRequestReserveQuota(
  pool: Pool,
  scrubber: { scrub(v: string): string },
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  const taskId = typeof args['taskId'] === 'string' && args['taskId'] ? args['taskId'] : agent.taskId ?? null;
  const amount = Number(args['amount']);
  const reason = scrubber.scrub(String(args['reason'] ?? 'reserve quota requested'));
  if (!Number.isFinite(amount) || amount <= 0) {
    return errResult(callId, 'amount must be positive');
  }
  const res = await pool.query<{ approval_id: string }>(
    `INSERT INTO approval_requests
       (task_id, agent_id, zone_id, risk_category, action_summary, frozen_call_args, status)
     VALUES ($1::uuid, $2, $3, 'QUOTA_TOPUP', $4, $5::jsonb, 'PENDING')
     RETURNING approval_id`,
    [taskId, agent.agentId, agent.zoneId, reason, JSON.stringify({ taskId, amount: Math.round(amount), reason })],
  );
  return okResult(
    callId,
    { approvalId: res.rows[0]!.approval_id, status: 'PENDING', amount: Math.round(amount) },
    { nextAllowedActions: ['grant_reserve_quota'] },
  );
}

async function handleOpenWarRoom(
  pool: Pool,
  scrubber: { scrub(v: string): string },
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  const topic = scrubber.scrub(String(args['topic'] ?? '').trim());
  const participantsRaw = Array.isArray(args['participants']) ? args['participants'] : [];
  const participants = participantsRaw.map((p) => String(p)).filter(Boolean);
  const campaignId = typeof args['campaignId'] === 'string' && args['campaignId'] ? args['campaignId'] : null;
  const minMembers = cfg('council.members_min');
  const maxMembers = cfg('council.members_max');
  if (!topic || participants.length < minMembers || participants.length > maxMembers) {
    return errResult(callId, `topic required and participants count must be between ${minMembers} and ${maxMembers}`);
  }
  const ins = await pool.query<{ war_room_id: string }>(
    `INSERT INTO war_room_sessions (campaign_id, convener_agent_id, participant_ids, topic, status)
     VALUES ($1::uuid, $2, $3::text[], $4, 'OPEN')
     RETURNING war_room_id`,
    [campaignId, agent.agentId, participants, topic],
  );
  return okResult(callId, { warRoomId: ins.rows[0]!.war_room_id, topic, participants });
}

async function handleSpawnTidalClones(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  const templateId = String(args['templateId'] ?? '');
  const shards = Array.isArray(args['shards']) ? args['shards'].map(String).filter(Boolean) : [];
  if (!templateId || shards.length === 0) return errResult(callId, 'templateId and shards are required');
  const maxClones = cfg('workforce.max_tidal_clones');
  const activeRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM agents WHERE is_ephemeral_clone = TRUE AND archived_at IS NULL`,
  );
  const activeCount = Number(activeRes.rows[0]?.cnt ?? 0);
  if (activeCount + shards.length > maxClones) {
    return errResult(callId, `tidal clone limit exceeded (${activeCount} + ${shards.length} > ${maxClones})`);
  }
  const tmpl = await pool.query<{ home_zone_id: string; current_zone_id: string; routing_tag: string }>(
    `SELECT home_zone_id, current_zone_id, routing_tag FROM agents WHERE agent_id = $1 AND archived_at IS NULL`,
    [templateId],
  );
  const t = tmpl.rows[0];
  if (!t) return errResult(callId, `template agent ${templateId} not found`);
  const spawned: string[] = [];
  for (const shard of shards) {
    const cloneId = `${templateId}__clone_${crypto.randomUUID().slice(0, 8)}`.slice(0, 64);
    await pool.query(
      `INSERT INTO agents (
         agent_id, display_name, role, parent_template_agent_id, is_ephemeral_clone,
         home_zone_id, current_zone_id, lifecycle_state, routing_tag
       ) VALUES ($1, $2, 'WORKER_NPC', $3, TRUE, $4, $5, 'IDLE', $6)`,
      [cloneId, `${templateId}-${shard}`.slice(0, 64), templateId, t.home_zone_id, t.current_zone_id, t.routing_tag],
    );
    spawned.push(cloneId);
  }
  return okResult(callId, { templateId, spawned, count: spawned.length });
}

async function handleUpdateHorizon(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  const scopeRaw = String(args['scope'] ?? 'GLOBAL_TOWN');
  const plan = asRecord(args['plan']);
  const [rawType, rawId] = scopeRaw.includes(':') ? scopeRaw.split(':', 2) : ['GLOBAL_TOWN', 'town'];
  const scopeType = (rawType ?? 'GLOBAL_TOWN').toUpperCase();
  const scopeId = rawId || 'town';
  if (agent.role === 'ZONE_MANAGER' && (scopeType !== 'ZONE' || scopeId !== agent.zoneId)) {
    return errResult(callId, 'ZONE_MANAGER can only update its own zone horizon');
  }
  if (agent.role === 'MINISTRY_DIRECTOR' && scopeType === 'GLOBAL_TOWN') {
    return errResult(callId, 'MINISTRY_DIRECTOR cannot modify GLOBAL_TOWN horizon');
  }
  const h1 = JSON.stringify(plan['h1'] ?? {});
  const h2 = JSON.stringify(plan['h2'] ?? {});
  const h3 = JSON.stringify(plan['h3'] ?? {});
  const brief = typeof plan['scoutBrief'] === 'string' ? plan['scoutBrief'] : null;
  const res = await pool.query<{ horizon_id: string; roll_count: number }>(
    `INSERT INTO strategic_horizons (
       scope_type, scope_id, owner_agent_id, h1_current_json, h2_next_ready_json, h3_long_term_json, last_scout_brief, roll_count
     ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, 1)
     ON CONFLICT (scope_type, scope_id) DO UPDATE SET
       owner_agent_id = EXCLUDED.owner_agent_id,
       h1_current_json = CASE WHEN $4::jsonb = '{}'::jsonb THEN strategic_horizons.h1_current_json ELSE $4::jsonb END,
       h2_next_ready_json = CASE WHEN $5::jsonb = '{}'::jsonb THEN strategic_horizons.h2_next_ready_json ELSE $5::jsonb END,
       h3_long_term_json = CASE WHEN $6::jsonb = '{}'::jsonb THEN strategic_horizons.h3_long_term_json ELSE $6::jsonb END,
       last_scout_brief = COALESCE($7, strategic_horizons.last_scout_brief),
       roll_count = strategic_horizons.roll_count + 1,
       updated_at = NOW()
     RETURNING horizon_id, roll_count`,
    [scopeType, scopeId, agent.agentId, h1, h2, h3, brief],
  );
  return okResult(callId, {
    horizonId: res.rows[0]!.horizon_id,
    scopeType,
    scopeId,
    rollCount: res.rows[0]!.roll_count,
  });
}

async function handleRequestCapability(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  const intakeId = String(args['intakeId'] ?? '');
  const req = asRecord(args['requirements']);
  if (!intakeId) return errResult(callId, 'intakeId is required');
  const intakeRes = await pool.query<{ intake_id: string; requirement_rev: number; status: string }>(
    `SELECT intake_id, requirement_rev, status FROM service_intakes WHERE intake_id = $1`,
    [intakeId],
  );
  if (!intakeRes.rows[0]) return errResult(callId, `intake ${intakeId} not found`);
  const capabilityKey = String(req['capability'] ?? req['wishKey'] ?? `cap:${intakeId}`);
  const activeRel = await pool.query<{ release_id: string; zone_id: string }>(
    `SELECT r.release_id, r.zone_id
       FROM zone_releases r
       JOIN capability_readiness cr ON cr.release_id = r.release_id
      WHERE r.state = 'ACTIVE' AND cr.capability = $1 AND cr.status = 'READY'
      LIMIT 1`,
    [capabilityKey],
  );
  if (activeRel.rows[0]) {
    return okResult(callId, {
      reused: true,
      releaseId: activeRel.rows[0].release_id,
      zoneId: activeRel.rows[0].zone_id,
      intakeId,
    });
  }
  const build = await createOrGetFoundryBuild(pool, {
    wishKey: capabilityKey,
    zoneId: typeof req['zoneId'] === 'string' ? req['zoneId'] : null,
    candidateSet: Array.isArray(req['candidateSet']) ? req['candidateSet'] : [],
    recipe: asRecord(req['recipe']),
  });
  const waiter = await attachCapabilityWaiter(pool, {
    intakeId,
    buildId: build.build_id,
    expectedCapability: req,
    requestRev: intakeRes.rows[0].requirement_rev,
  });
  await pool.query(
    `UPDATE service_intakes
        SET status = CASE WHEN status = 'RECEIVED' THEN 'WAITING_CAPABILITY' ELSE status END,
            updated_at = NOW()
      WHERE intake_id = $1`,
    [intakeId],
  );
  return okResult(callId, {
    reused: false,
    buildId: build.build_id,
    waiterId: waiter.waiter_id,
    intakeId,
  });
}

async function handleUpdateTownConfig(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  if (agent.role !== 'MAYOR') return errResult(callId, 'only MAYOR can propose town config updates');
  const diff = asRecord(args['diff']);
  const previewDigest = String(args['previewDigest'] ?? '');
  const keys = Object.keys(diff);
  if (keys.length === 0 || !previewDigest) {
    return errResult(callId, 'diff and previewDigest are required');
  }
  for (const key of keys) {
    if (key.startsWith('security.')) {
      return errResult(callId, `security config key ${key} cannot be altered via agent tool`);
    }
    if (!(key in SYSTEM_CONFIG_DEFAULTS)) {
      return errResult(callId, `unknown config key ${key}`);
    }
  }
  const app = await pool.query<{ approval_id: string }>(
    `INSERT INTO approval_requests
       (agent_id, zone_id, risk_category, action_summary, frozen_call_args, status)
     VALUES ($1, $2, 'PROD_CONFIG', $3, $4::jsonb, 'PENDING')
     RETURNING approval_id`,
    [
      agent.agentId,
      agent.zoneId,
      `Config update proposal (${keys.join(', ')}) digest=${previewDigest}`,
      JSON.stringify({ diff, previewDigest }),
    ],
  );
  return okResult(callId, {
    proposed: true,
    approvalId: app.rows[0]!.approval_id,
    keys,
    previewDigest,
  });
}

async function handleReportSensorEvent(
  pool: Pool,
  scrubber: { scrub(v: string): string },
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  if (agent.role !== 'SENTINEL') return errResult(callId, 'only SENTINEL can call report_sensor_event');
  const eventRef = String(args['eventRef'] ?? '').trim();
  if (!eventRef) return errResult(callId, 'eventRef is required');
  const summary = scrubber.scrub(String(args['summary'] ?? eventRef));
  const category = String(args['category'] ?? 'SENSOR');
  const res = await pool.query<{ journal_id: string }>(
    `INSERT INTO action_journal (zone_id, action_id, side_effect_key, state, external_ref, payload_hash)
     VALUES ($1, 'report_sensor_event', $2, 'CONFIRMED', $3, $4)
     ON CONFLICT (zone_id, action_id, side_effect_key) DO UPDATE SET updated_at = NOW()
     RETURNING journal_id`,
    [
      agent.zoneId,
      eventRef,
      category,
      crypto.createHash('sha256').update(summary, 'utf8').digest('hex'),
    ],
  );
  return okResult(
    callId,
    { journalId: res.rows[0]!.journal_id, eventRef, category },
    { orbType: 'PERCEPTION' },
  );
}

async function handleSubmitPlaybook(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  if (agent.role !== 'CURATOR') return errResult(callId, 'only CURATOR can submit playbooks');
  const candidate = asRecord(args['candidate']);
  const contentRef = String(candidate['contentRef'] ?? '');
  if (!contentRef) return errResult(callId, 'candidate.contentRef is required');
  const res = await pool.query<{ candidate_id: string }>(
    `INSERT INTO curation_candidates (source_refs, kind, scope, content_ref, report, status)
     VALUES ($1::jsonb, $2, $3::jsonb, $4, $5::jsonb, 'PENDING')
     RETURNING candidate_id`,
    [
      JSON.stringify(Array.isArray(candidate['sourceRefs']) ? candidate['sourceRefs'] : []),
      String(candidate['kind'] ?? 'PLAYBOOK'),
      JSON.stringify(asRecord(candidate['scope'])),
      contentRef,
      JSON.stringify(asRecord(candidate['report'])),
    ],
  );
  return okResult(
    callId,
    { candidateId: res.rows[0]!.candidate_id, status: 'PENDING' },
    { orbType: 'PLAYBOOK', artifactRefs: [contentRef] },
  );
}

async function handleProposeSkill(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  if (agent.role !== 'SKILL_HUNTER') return errResult(callId, 'only SKILL_HUNTER can propose skills');
  const sourceRef = String(args['sourceRef'] ?? '');
  if (!sourceRef) return errResult(callId, 'sourceRef is required');
  const skillId = String(args['skillId'] ?? `skill_${crypto.createHash('sha1').update(sourceRef).digest('hex').slice(0, 10)}`);
  const digest = String(args['digest'] ?? crypto.createHash('sha256').update(sourceRef).digest('hex'));
  /*
   * Give the hunter a receipt it can act on: whether the same content is already
   * proposed, and whether the library already holds this skill. Before this the
   * tool always inserted a fresh revision and answered only an id, so a repeated
   * proposal looked identical to a new one.
   */
  const latest = await pool.query<{
    skill_version_id: string;
    revision: number;
    state: string;
    digest: string;
  }>(
    `SELECT skill_version_id, revision, state, digest FROM skill_versions
      WHERE skill_id = $1 ORDER BY revision DESC LIMIT 1`,
    [skillId],
  );
  const library = await pool.query<{ display_name: string; security_scan_state: string }>(
    `SELECT display_name, security_scan_state FROM skills_arsenal WHERE skill_id = $1`,
    [skillId],
  );
  const existingInLibrary = library.rows[0]
    ? {
        displayName: library.rows[0].display_name,
        securityScanState: library.rows[0].security_scan_state,
      }
    : null;
  const previous = latest.rows[0];
  if (previous && previous.digest === digest) {
    return okResult(callId, {
      skillVersionId: previous.skill_version_id,
      skillId,
      revision: previous.revision,
      state: previous.state,
      duplicate: true,
      existingInLibrary,
    });
  }
  const revRes = await pool.query<{ next_rev: number }>(
    `SELECT COALESCE(MAX(revision), 0)::int + 1 AS next_rev FROM skill_versions WHERE skill_id = $1`,
    [skillId],
  );
  const revision = revRes.rows[0]?.next_rev ?? 1;
  const checks = { ...asRecord(args['checks']), proposedBy: agent.agentId };
  const ins = await pool.query<{ skill_version_id: string }>(
    `INSERT INTO skill_versions (skill_id, revision, digest, source_ref, checks, state)
     VALUES ($1, $2, $3, $4, $5::jsonb, 'STAGED')
     RETURNING skill_version_id`,
    [skillId, revision, digest, sourceRef, JSON.stringify(checks)],
  );
  return okResult(callId, {
    skillVersionId: ins.rows[0]!.skill_version_id,
    skillId,
    revision,
    state: 'STAGED',
    duplicate: false,
    existingInLibrary,
  });
}

async function handlePreviewDependencyChange(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  if (agent.role !== 'NEXUS_CONDUCTOR') return errResult(callId, 'only NEXUS_CONDUCTOR can preview dependency changes');
  const diff = asRecord(args['diff']);
  const baseRev = typeof diff['baseRev'] === 'number' ? diff['baseRev'] : 1;
  const nodeIds = Array.isArray(diff['nodeIds']) ? diff['nodeIds'].map(String) : [];
  const res = await previewChangePlan(pool, {
    actorRef: agent.agentId,
    baseRev,
    diff,
    nodeIds,
  });
  return okResult(callId, {
    changeId: res.plan.change_id,
    state: res.plan.state,
    digest: res.plan.digest,
    stepCount: res.steps.length,
  });
}

async function handleRequestMaintenance(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  if (agent.role !== 'AUDITOR_MECHANIC') return errResult(callId, 'only AUDITOR_MECHANIC can request maintenance');
  const incidentId = String(args['incidentId'] ?? '');
  const actionId = String(args['actionId'] ?? '');
  if (!incidentId || !actionId) return errResult(callId, 'incidentId and actionId are required');
  const inc = await transitionIncident(pool, incidentId, 'claim', { ownerRef: agent.agentId });
  await pool.query(
    `INSERT INTO action_journal (zone_id, action_id, side_effect_key, state, external_ref)
     VALUES ($1, $2, $3, 'CONFIRMED', $4)
     ON CONFLICT (zone_id, action_id, side_effect_key) DO NOTHING`,
    [agent.zoneId, actionId, `incident:${incidentId}:${actionId}`, inc.incident_id],
  );
  return okResult(callId, { incidentId: inc.incident_id, status: inc.status, actionId });
}

async function handleProposeAdapter(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
  agent: V72AgentActor,
): Promise<ToolExecutionResult> {
  const zoneId = String(args['zoneId'] ?? '');
  const spec = asRecord(args['spec']);
  if (!zoneId) return errResult(callId, 'zoneId is required');
  const buildId = typeof args['buildId'] === 'string' && args['buildId'] ? args['buildId'] : null;
  if (buildId) {
    const upd = await transitionFoundryBuild(pool, buildId, {
      selectedSource: { zoneId, spec, proposedBy: agent.agentId },
      report: { step: 'propose_adapter', zoneId, by: agent.agentId },
    });
    return okResult(callId, { buildId: upd.build_id, zoneId, proposed: true }, { nextAllowedActions: ['build_trial'] });
  }
  const rel = await stageZoneRelease(pool, {
    zoneId,
    semver: String(spec['semver'] ?? `0.0.${Date.now() % 10000}`),
    source: { proposedBy: agent.agentId, spec },
    digest: crypto.createHash('sha256').update(JSON.stringify(spec), 'utf8').digest('hex'),
    manifest: spec,
  });
  return okResult(
    callId,
    { releaseId: rel.release_id, zoneId: rel.zone_id, state: rel.state },
    { nextAllowedActions: ['run_acceptance'] },
  );
}

async function handleBuildTrial(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  const buildId = String(args['buildId'] ?? '');
  if (!buildId) return errResult(callId, 'buildId is required');
  const upd = await transitionFoundryBuild(pool, buildId, {
    status: 'VERIFYING',
    bumpRound: true,
    report: { step: 'build_trial', recipe: asRecord(args['recipe']), ts: new Date().toISOString() },
  });
  return okResult(
    callId,
    { buildId: upd.build_id, status: upd.status, round: upd.round },
    { nextAllowedActions: ['run_acceptance'] },
  );
}

async function handleRunAcceptance(
  pool: Pool,
  callId: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  const releaseId = String(args['releaseId'] ?? '');
  if (!releaseId) return errResult(callId, 'releaseId is required');
  const reportRef = `acceptance:${crypto.createHash('sha1').update(JSON.stringify(args['checks'] ?? {})).digest('hex').slice(0, 12)}`;
  const rel = await verifyZoneRelease(pool, releaseId, reportRef);
  return okResult(callId, {
    releaseId: rel.release_id,
    state: rel.state,
    reportRef: rel.report_ref,
    note: 'Verified release awaits explicit owner trial/activation; foundry cannot self-publish.',
  });
}
