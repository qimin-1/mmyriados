/**
 * Zone-specific municipal tool handlers.
 *
 * One case per tool for the nine zones that are not the library, split out of
 * `municipal-tool-executor.ts` to stay under the 800-line rail. Each case does
 * the same three things: pull typed arguments out of the model's JSON, call the
 * service the REST route already calls, and describe what happened.
 *
 * Every statement below is a literal with positional placeholders. Two of them
 * differ only by a constant `WHERE`, and are written out twice rather than
 * composed from a fragment so that no SQL text is ever built from a value.
 */
import {
  appendArchiveEvent,
  runDailyAuditCleanup,
  upsertLifeConciergeItem,
} from '@ai-town/municipal-zones';
import {
  CampaignBlackboardService,
  StrategicHorizonService,
  TidalCloneService,
  WarRoomService,
  withTransaction,
} from '@ai-town/kernel-core';
import { approveOrRejectTaskTx } from '@ai-town/zone-gateway';

import { probeApiModel, quarantineAndStore, updateAgentSchedule } from './municipal-tool-repo.js';
import type { MunicipalAgent, MunicipalDeps, MunicipalToolResult } from './municipal-tool-types.js';

/** The tools this module handles. */
export type ZonedToolName =
  | 'append_archive_event'
  | 'approve_or_reject_task'
  | 'run_daily_audit_cleanup'
  | 'open_war_room'
  | 'upsert_life_concierge_item'
  | 'spawn_tidal_clones'
  | 'update_agent_schedule'
  | 'update_strategic_horizon'
  | 'update_town_config'
  | 'foundry_import_repo'
  | 'foundry_wish_zone'
  | 'read_campaign_blackboard'
  | 'write_campaign_blackboard'
  | 'cascade_nexus_sync'
  | 'preview_nexus_blast_radius'
  | 'emit_world_weather_digest'
  | 'inspect_perception_hot_states'
  | 'quarantine_scan_skill'
  | 'probe_api_model';

export async function handleZonedTool(
  deps: MunicipalDeps,
  toolName: ZonedToolName,
  args: Record<string, unknown>,
  agent: MunicipalAgent,
): Promise<MunicipalToolResult> {
  switch (toolName) {
    case 'append_archive_event':
      return appendArchive(deps, args, agent);
    case 'approve_or_reject_task':
      return decideTask(deps, args, agent);
    case 'run_daily_audit_cleanup':
      return auditCleanup(deps, args);
    case 'open_war_room':
      return openWarRoom(deps, args, agent);
    case 'upsert_life_concierge_item':
      return upsertConcierge(deps, args);
    case 'spawn_tidal_clones':
      return spawnClones(deps, args);
    case 'update_agent_schedule':
      return updateSchedule(deps, args);
    case 'update_strategic_horizon':
      return rollHorizons(deps, args);
    case 'update_town_config':
      return updateTownConfig(deps, args, agent);
    case 'foundry_import_repo':
    case 'foundry_wish_zone':
      return enqueueFoundry(deps, toolName, args);
    case 'read_campaign_blackboard':
      return readBlackboard(deps, args);
    case 'write_campaign_blackboard':
      return writeBlackboard(deps, args, agent);
    case 'cascade_nexus_sync':
      return cascadeNexus(deps, args);
    case 'preview_nexus_blast_radius':
      return previewBlastRadius(deps, args);
    case 'emit_world_weather_digest':
      return weatherDigest(deps, args);
    case 'inspect_perception_hot_states':
      return inspectPerception(deps, args);
    case 'quarantine_scan_skill':
      return scanSkill(deps, args);
    case 'probe_api_model':
      return probeModel(deps, args);
    default: {
      const exhaustive: never = toolName;
      return { content: `ERROR: unhandled tool ${String(exhaustive)}`, productive: false };
    }
  }
}

async function appendArchive(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
  agent: MunicipalAgent,
): Promise<MunicipalToolResult> {
  const eventCategory = String(args['eventCategory'] ?? '');
  const sourceId = String(args['sourceId'] ?? '');
  const summaryText = String(args['summaryText'] ?? '');
  if (!eventCategory || !sourceId || !summaryText) {
    return {
      content: 'ERROR: eventCategory, sourceId and summaryText are required',
      productive: false,
    };
  }

  const result = await appendArchiveEvent(deps.pool, {
    eventCategory,
    sourceId,
    summaryText: deps.scrubber.scrub(summaryText),
    taskId: agent.taskId || null,
    zoneId: agent.zoneId,
    payload: (args['payload'] as Record<string, unknown>) ?? {},
  });

  return {
    content:
      `archived event ${result.event.eventId} under ` +
      `${result.dossierPathIds.length} dossier level(s): ${result.dossierPathIds.join(' > ')}`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

async function decideTask(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
  agent: MunicipalAgent,
): Promise<MunicipalToolResult> {
  const taskId = String(args['taskId'] ?? '');
  const decision = String(args['decision'] ?? '');
  const evidenceRef = String(args['evidenceRef'] ?? '');
  if (!taskId || !evidenceRef || (decision !== 'APPROVE' && decision !== 'REJECT')) {
    return {
      content: 'ERROR: taskId, evidenceRef and decision (APPROVE|REJECT) are required',
      productive: false,
    };
  }

  // The reviewer is whoever called the tool; the verdict needs a signed probe
  // from the same reviewer, so it cannot be forged by passing another id.
  const verdict = await approveOrRejectTaskTx({
    pool: deps.pool,
    hmacSecret: deps.hmacSecret,
    maxManagerReworks: 3,
    taskId,
    reviewerAgentId: agent.agentId,
    verdict: decision,
    evidenceRef,
    ...(args['reason'] ? { feedback: deps.scrubber.scrub(String(args['reason'])) } : {}),
  });

  return {
    content:
      `task ${taskId} is now ${verdict.status} (rework ${verdict.reworkCount})` +
      (verdict.circuitBreakerTriggered ? '; rework ceiling reached, escalated' : ''),
    orbType: 'INSPECTION',
    productive: true,
  };
}

async function auditCleanup(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const requested = Number(args['retentionDays'] ?? 7);
  const result = await runDailyAuditCleanup(deps.pool, Number.isFinite(requested) ? requested : 7);
  return {
    content:
      `pruned ${result.deletedEvents} finished event(s) and ${result.deletedLeases} ` +
      `released lease(s) older than ${result.retentionDays} day(s)`,
    orbType: 'INSPECTION',
    productive: true,
  };
}

async function openWarRoom(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
  agent: MunicipalAgent,
): Promise<MunicipalToolResult> {
  const topic = String(args['topic'] ?? '');
  const participants = Array.isArray(args['participantIds'])
    ? (args['participantIds'] as unknown[]).map(String)
    : [];
  if (!topic || participants.length < 2 || participants.length > 4) {
    return {
      content: 'ERROR: topic and 2-4 participantIds are required (spec §4.2)',
      productive: false,
    };
  }

  const warRoom = new WarRoomService();
  const session = await withTransaction(deps.pool, (client) =>
    warRoom.openWarRoom(client, {
      convenerAgentId: agent.agentId,
      participantIds: participants,
      topic: deps.scrubber.scrub(topic),
      campaignId: args['campaignId'] ? String(args['campaignId']) : null,
    }),
  );

  return {
    content:
      `war room ${session.warRoomId} convened with ${participants.length} participant(s) ` +
      `on "${session.topic}"; up to 3 rounds`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

async function upsertConcierge(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const title = String(args['title'] ?? '');
  const category = String(args['category'] ?? '');
  if (!title || !category) {
    return { content: 'ERROR: title and category are required', productive: false };
  }

  const lunarMonth = args['lunarMonth'] === undefined ? undefined : Number(args['lunarMonth']);
  const lunarDay = args['lunarDay'] === undefined ? undefined : Number(args['lunarDay']);
  const item = await upsertLifeConciergeItem(deps.pool, deps.ownerTimezone, {
    title: deps.scrubber.scrub(title),
    category,
    calendarType: String(args['calendarType'] ?? 'SOLAR') as 'SOLAR' | 'LUNAR',
    recurrenceRule: String(args['recurrenceRule'] ?? 'ONCE') as 'ONCE' | 'YEARLY' | 'MONTHLY',
    ...(args['solarDate'] ? { solarDate: String(args['solarDate']) } : {}),
    ...(Number.isFinite(lunarMonth) ? { lunarMonth: lunarMonth as number } : {}),
    ...(Number.isFinite(lunarDay) ? { lunarDay: lunarDay as number } : {}),
  });

  return {
    content:
      `concierge item ${item.itemId} "${item.title}" next due ` +
      (item.nextDueAt ? item.nextDueAt.toISOString() : '(no upcoming date)'),
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

async function spawnClones(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const templateAgentId = String(args['templateAgentId'] ?? '');
  const count = Number(args['count'] ?? 0);
  if (!templateAgentId || !Number.isInteger(count) || count < 1) {
    return {
      content: 'ERROR: templateAgentId and a positive integer count are required',
      productive: false,
    };
  }

  const clones = new TidalCloneService();
  const spawned = await withTransaction(deps.pool, (client) =>
    clones.spawnClones(client, {
      templateAgentId,
      count,
      ...(args['targetZoneId'] ? { targetZoneId: String(args['targetZoneId']) } : {}),
      ...(args['taskId'] ? { taskId: String(args['taskId']) } : {}),
    }),
  );

  return {
    content:
      `spawned ${spawned.length} tidal clone(s) of ${templateAgentId}: ` +
      spawned.map((c) => c.agentId).join(', '),
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

async function updateSchedule(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const scheduleId = String(args['scheduleId'] ?? '');
  if (!scheduleId) return { content: 'ERROR: scheduleId is required', productive: false };

  const found = await updateAgentSchedule(deps.pool, scheduleId, {
    ...(args['cronExpr'] !== undefined ? { cronExpr: String(args['cronExpr']) } : {}),
    ...(args['delayMinutes'] !== undefined ? { delayMinutes: Number(args['delayMinutes']) } : {}),
    ...(args['perRunTokenBudget'] !== undefined
      ? { perRunTokenBudget: Number(args['perRunTokenBudget']) }
      : {}),
    ...(args['enabled'] !== undefined ? { enabled: args['enabled'] === true } : {}),
  });

  return {
    content: found ? `schedule ${scheduleId} updated` : `ERROR: schedule ${scheduleId} not found`,
    productive: found,
  };
}

async function rollHorizons(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const scopeType = String(args['scopeType'] ?? '');
  const scopeId = String(args['scopeId'] ?? '');
  const ownerAgentId = String(args['ownerAgentId'] ?? '');
  if (
    !scopeId ||
    !ownerAgentId ||
    (scopeType !== 'GLOBAL_TOWN' && scopeType !== 'MINISTRY' && scopeType !== 'ZONE')
  ) {
    return {
      content:
        'ERROR: scopeType (GLOBAL_TOWN|MINISTRY|ZONE), scopeId and ownerAgentId are required',
      productive: false,
    };
  }

  const service = new StrategicHorizonService();
  const record = await withTransaction(deps.pool, (client) =>
    service.rollHorizons(client, {
      scopeType,
      scopeId,
      ownerAgentId,
      ...(args['h1Current'] ? { h1Current: args['h1Current'] as Record<string, unknown> } : {}),
      ...(args['h2NextReady']
        ? { h2NextReady: args['h2NextReady'] as Record<string, unknown> }
        : {}),
      ...(args['h3LongTerm'] ? { h3LongTerm: args['h3LongTerm'] as Record<string, unknown> } : {}),
      ...(args['lastScoutBrief'] !== undefined
        ? { lastScoutBrief: String(args['lastScoutBrief']) }
        : {}),
    }),
  );

  return {
    content: `horizons for ${record.scopeType}/${record.scopeId} rolled to revision ${record.rollCount}`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

async function updateTownConfig(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
  agent: MunicipalAgent,
): Promise<MunicipalToolResult> {
  const configKey = String(args['configKey'] ?? '');
  if (!configKey || args['configValue'] === undefined) {
    return { content: 'ERROR: configKey and configValue are required', productive: false };
  }
  if (!deps.patchConfig) {
    return { content: 'ERROR: config store is not wired in this process', productive: false };
  }

  const snapshot = await deps.patchConfig(configKey, args['configValue'], agent.agentId);
  const version =
    typeof snapshot === 'object' && snapshot !== null && 'version' in snapshot
      ? Number((snapshot as { version: unknown }).version)
      : 0;

  return {
    content: `config ${configKey} updated; snapshot version ${version}`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

async function enqueueFoundry(
  deps: MunicipalDeps,
  toolName: 'foundry_wish_zone' | 'foundry_import_repo',
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  if (!deps.enqueueFoundryTask) {
    return { content: 'ERROR: the foundry queue is not wired in this process', productive: false };
  }

  if (toolName === 'foundry_wish_zone') {
    const wishText = String(args['wishText'] ?? '');
    if (!wishText) return { content: 'ERROR: wishText is required', productive: false };
    const taskId = await deps.enqueueFoundryTask({
      kind: 'FOUNDRY_WISH',
      title: deps.scrubber.scrub(String(args['displayName'] ?? wishText)).slice(0, 120),
      objectiveSpec: {
        kind: 'FOUNDRY_WISH',
        wishText: deps.scrubber.scrub(wishText),
        ...(args['displayName'] ? { displayName: String(args['displayName']) } : {}),
        ...(args['targetZoneSlug'] ? { targetZoneSlug: String(args['targetZoneSlug']) } : {}),
      },
    });
    return {
      content: `foundry wish queued as task ${taskId}`,
      orbType: 'TOOL_CALL',
      productive: true,
    };
  }

  const repoUrl = String(args['repoUrl'] ?? '');
  if (!repoUrl) return { content: 'ERROR: repoUrl is required', productive: false };
  const taskId = await deps.enqueueFoundryTask({
    kind: 'FOUNDRY_IMPORT_REPO',
    title: deps.scrubber.scrub(String(args['displayName'] ?? repoUrl)).slice(0, 120),
    objectiveSpec: {
      kind: 'FOUNDRY_IMPORT_REPO',
      repoUrl,
      ...(args['branch'] ? { branch: String(args['branch']) } : {}),
      ...(args['displayName'] ? { displayName: String(args['displayName']) } : {}),
      ...(args['strategyHint'] ? { strategyHint: String(args['strategyHint']) } : {}),
    },
  });
  return {
    content: `repo import queued as task ${taskId}`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

/**
 * A campaign id, or a refusal that says what is wrong with it.
 *
 * `campaignId` went straight into a `uuid` column, so a model that passed a fragment
 * (`d843ded1`) got PostgreSQL's `invalid input syntax for type uuid` back — which
 * reads as "the tool is broken" rather than "pass the whole id". The check lives here
 * because the same value reaches two tools.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function campaignIdOf(args: Record<string, unknown>): { id: string } | { error: string } {
  const raw = String(args['campaignId'] ?? '').trim();
  if (!raw) return { error: 'ERROR: campaignId is required' };
  if (!UUID_RE.test(raw)) {
    return {
      error:
        `ERROR: campaignId must be a full UUID (got "${raw.slice(0, 40)}"); ` +
        'read it from the campaign list rather than typing a fragment',
    };
  }
  return { id: raw };
}

/**
 * Confirms the campaign exists, or explains which ones do.
 *
 * A UUID that parses is not a campaign. The write path used to fail on the foreign
 * key and the read path returned `[]` — both of which look to the model like a
 * board with nothing on it, so it retried with another key until the step ceiling.
 * Naming the real ids is the difference between a retryable error and a dead end.
 */
async function requireCampaign(
  deps: MunicipalDeps,
  campaignId: string,
): Promise<{ ok: true } | { ok: false; content: string }> {
  const exists = await deps.pool.query(
    'SELECT 1 FROM campaigns WHERE campaign_id = $1',
    [campaignId],
  );
  if ((exists.rowCount ?? 0) > 0) return { ok: true };

  const known = await deps.pool.query<{ campaign_id: string; title: string }>(
    `SELECT campaign_id, title FROM campaigns
      WHERE status <> 'ARCHIVED'
      ORDER BY created_at DESC LIMIT 5`,
  );
  const list =
    known.rows.length === 0
      ? 'there are no campaigns at all'
      : 'known campaigns: ' +
        known.rows.map((r) => `${r.campaign_id} (${r.title})`).join('; ');
  return {
    ok: false,
    content:
      `ERROR: campaign ${campaignId} does not exist; ${list}. ` +
      'Read a campaign id from this list instead of constructing one.',
  };
}

async function readBlackboard(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const parsed = campaignIdOf(args);
  if ('error' in parsed) return { content: parsed.error, productive: false };
  const campaignId = parsed.id;

  const campaign = await requireCampaign(deps, campaignId);
  if (!campaign.ok) return { content: campaign.content, productive: false };

  const board = new CampaignBlackboardService();
  const entryKey = args['entryKey'] ? String(args['entryKey']) : '';

  if (entryKey.length > 0) {
    const entry = await board.getEntry(deps.pool, campaignId, entryKey);
    return {
      content: entry === null ? `no entry "${entryKey}" on this campaign` : JSON.stringify(entry),
      orbType: 'INSPECTION',
      productive: false,
    };
  }

  const entries = await board.readBoard(deps.pool, campaignId);
  return {
    content: JSON.stringify(entries),
    orbType: 'INSPECTION',
    productive: false,
  };
}

async function writeBlackboard(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
  agent: MunicipalAgent,
): Promise<MunicipalToolResult> {
  const parsedId = campaignIdOf(args);
  if ('error' in parsedId) return { content: parsedId.error, productive: false };
  const campaignId = parsedId.id;
  const entryKey = String(args['entryKey'] ?? '');
  const content = args['content'];
  if (!entryKey || content === undefined) {
    return {
      content: 'ERROR: campaignId, entryKey and content are required',
      productive: false,
    };
  }

  const campaign = await requireCampaign(deps, campaignId);
  if (!campaign.ok) return { content: campaign.content, productive: false };

  const board = new CampaignBlackboardService();
  const entry = await board.upsertEntry(deps.pool, {
    campaignId,
    entryKey,
    authorAgentId: agent.agentId,
    content: content as Record<string, unknown>,
  });

  return {
    content:
      `blackboard entry "${entryKey}" on campaign ${campaignId} is now at version ` +
      `${entry.versionNum} (author ${entry.authorAgentId})`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

async function cascadeNexus(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const nodeId = String(args['nodeId'] ?? '');
  if (!nodeId) return { content: 'ERROR: nodeId is required', productive: false };

  /*
   * No verifier means no health claim (F21).
   *
   * `cascadeSyncAndVerify` falls back to "pointer-sync-ok" when it is given no
   * verifier: the graph turned green for nodes nobody checked. An agent tool has no
   * way to probe a downstream resource, so it says so instead of inventing a pass.
   */
  const result = await withTransaction(deps.pool, (client) =>
    deps.nexus.cascadeSyncAndVerify(
      client,
      nodeId,
      {
        ...(args['endpointUrl'] ? { endpointUrl: String(args['endpointUrl']) } : {}),
        ...(args['secretAlias'] ? { secretAlias: String(args['secretAlias']) } : {}),
      },
      async () => ({
        ok: false,
        detail:
          'unverified: an agent tool cannot probe downstream resources; run a real probe before treating the pointer as health',
      }),
    ),
  );

  return {
    content:
      `cascade from ${nodeId}: ${result.syncedNodeIds.length} synced, ` +
      `${result.skippedNodeIds.length} skipped, all verified: ${result.allVerified}`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

async function previewBlastRadius(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const nodeId = String(args['nodeId'] ?? '');
  if (!nodeId) return { content: 'ERROR: nodeId is required', productive: false };
  const depth = args['maxDepth'] === undefined ? 16 : Number(args['maxDepth']);

  const preview = await deps.nexus.previewBlastRadius(
    deps.pool,
    nodeId,
    Number.isFinite(depth) ? depth : 16,
  );

  return {
    content: JSON.stringify({
      root: preview.rootNode?.nodeId ?? null,
      impactedNodes: preview.impactedNodes.map((n) => n.node.nodeId),
      impactedEdges: preview.impactedEdges.length,
      byDimension: preview.byDimension,
      maxDepthReached: preview.maxDepthReached,
    }),
    orbType: 'INSPECTION',
    productive: false,
  };
}

async function weatherDigest(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  // Two whole statements rather than one assembled from a fragment: the shape of
  // the SQL should not depend on a value, even a boolean.
  const offlineIncluded = args['includeOffline'] === true;
  const devicesRes = offlineIncluded
    ? await deps.pool.query(
        'SELECT device_id, device_type, online_status, latest_metrics, last_seen_at FROM perception_hot_states ORDER BY device_id ASC',
      )
    : await deps.pool.query(
        "SELECT device_id, device_type, online_status, latest_metrics, last_seen_at FROM perception_hot_states WHERE online_status <> 'OFFLINE' ORDER BY device_id ASC",
      );

  const zones = await deps.pool.query(
    'SELECT zone_id, display_name, runtime_status FROM zones ORDER BY zone_id ASC',
  );
  const busy = zones.rows.filter((r) => String(r['runtime_status']) === 'BUSY').length;

  return {
    content: JSON.stringify({
      zones: zones.rows.map((r) => ({
        zoneId: String(r['zone_id']),
        name: String(r['display_name']),
        status: String(r['runtime_status']),
      })),
      busyZones: busy,
      devices: devicesRes.rows,
    }),
    orbType: 'PERCEPTION',
    productive: false,
  };
}

async function inspectPerception(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const deviceType = args['deviceType'] ? String(args['deviceType']) : '';
  const res =
    deviceType.length > 0
      ? await deps.pool.query(
          'SELECT device_id, device_type, mapped_zone_id, online_status, latest_metrics, last_seen_at FROM perception_hot_states WHERE device_type = $1 ORDER BY last_seen_at DESC',
          [deviceType],
        )
      : await deps.pool.query(
          'SELECT device_id, device_type, mapped_zone_id, online_status, latest_metrics, last_seen_at FROM perception_hot_states ORDER BY last_seen_at DESC LIMIT 50',
        );

  return { content: JSON.stringify(res.rows), orbType: 'PERCEPTION', productive: false };
}

async function scanSkill(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const skillId = String(args['skillId'] ?? '');
  const markdown = String(args['markdown'] ?? '');
  if (!skillId || !markdown) {
    return { content: 'ERROR: skillId and markdown are required', productive: false };
  }

  const outcome = await quarantineAndStore(deps, skillId, markdown);
  return {
    content:
      `skill ${skillId} scanned as ${outcome.severity} -> ${outcome.state}` +
      (outcome.flags.length > 0 ? `; flags: ${outcome.flags.join(', ')}` : ''),
    orbType: 'PLAYBOOK',
    productive: true,
  };
}

async function probeModel(
  deps: MunicipalDeps,
  args: Record<string, unknown>,
): Promise<MunicipalToolResult> {
  const modelId = String(args['modelId'] ?? '');
  if (!modelId) return { content: 'ERROR: modelId is required', productive: false };
  const result = await probeApiModel(deps, modelId);
  return { content: JSON.stringify(result), orbType: 'INSPECTION', productive: false };
}
