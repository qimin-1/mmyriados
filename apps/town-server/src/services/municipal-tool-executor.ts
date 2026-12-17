/**
 * Server-side handlers for the municipal zone tools.
 *
 * The ten municipal zones declare 35 tools. Until now only the kernel's own
 * eighteen had an implementation; everything else fell through to
 * `runZoneTool`, which reads `data/zones/<zone>/tools.map.json` and spawns a CLI.
 * Municipal zones are INTERNAL adapters that ship no such file, so every call
 * from a manager agent came back `ERROR: unknown tool`. War rooms, tidal clones,
 * archive appends, playbook ingestion and the nexus cascade were reachable over
 * REST but not by an agent — which is the half the spec cares about.
 *
 * This module is the missing half: each handler validates its arguments, calls
 * the same service the REST route calls, and returns text a model can read.
 * Handlers are total — a bad argument comes back as `productive: false` with an
 * `ERROR:` line, because a thrown error reaches the model as an empty result and
 * makes the agent retry the identical call.
 */
import { ingestExperienceCandidate, selectPreTaskPlaybooks } from '@ai-town/municipal-zones';

import type { MunicipalAgent, MunicipalDeps, MunicipalToolResult } from './municipal-tool-types.js';
import { handleZonedTool } from './municipal-tool-zoned.js';

export type { MunicipalAgent, MunicipalDeps, MunicipalToolResult } from './municipal-tool-types.js';

/** Tools this module implements — the municipal set that had no handler. */
export const MUNICIPAL_TOOL_NAMES = [
  'append_archive_event',
  'approve_or_reject_task',
  'run_daily_audit_cleanup',
  'open_war_room',
  'upsert_life_concierge_item',
  'spawn_tidal_clones',
  'update_agent_schedule',
  'update_strategic_horizon',
  'update_town_config',
  'read_log_slice',
  'foundry_import_repo',
  'foundry_wish_zone',
  'ingest_experience_candidate',
  'select_pre_task_playbooks',
  'read_campaign_blackboard',
  'write_campaign_blackboard',
  'cascade_nexus_sync',
  'preview_nexus_blast_radius',
  'emit_world_weather_digest',
  'inspect_perception_hot_states',
  'quarantine_scan_skill',
  'probe_api_model',
] as const;

export type MunicipalToolName = (typeof MUNICIPAL_TOOL_NAMES)[number];

const MUNICIPAL_TOOL_SET: ReadonlySet<string> = new Set(MUNICIPAL_TOOL_NAMES);

/** True when this module owns the tool, so the CLI fallback is not consulted. */
export function isMunicipalTool(toolName: string): toolName is MunicipalToolName {
  return MUNICIPAL_TOOL_SET.has(toolName);
}

/** Runs one municipal tool; see the file header for why nothing throws. */
export async function executeMunicipalTool(
  deps: MunicipalDeps,
  toolName: MunicipalToolName,
  args: Record<string, unknown>,
  agent: MunicipalAgent,
): Promise<MunicipalToolResult> {
  try {
    return await runTool(deps, toolName, args, agent);
  } catch (err) {
    // A service refusing the call is information: the model needs the reason to
    // fix its arguments, and `productive: false` is what tells the loop so.
    const detail = deps.scrubber.scrub(err instanceof Error ? err.message : String(err));
    return { content: `ERROR: ${detail.slice(0, 400)}`, productive: false };
  }
}

async function runTool(
  deps: MunicipalDeps,
  toolName: MunicipalToolName,
  args: Record<string, unknown>,
  agent: MunicipalAgent,
): Promise<MunicipalToolResult> {
  switch (toolName) {
    // ---- zone.library ----------------------------------------------------
    case 'ingest_experience_candidate': {
      const scopeZoneId = String(args['scopeZoneId'] ?? '');
      const whenScenario = String(args['whenScenario'] ?? '');
      const pitfallWarning = String(args['pitfallWarning'] ?? '');
      const provenSolution = String(args['provenSolution'] ?? '');
      if (!scopeZoneId || !whenScenario || !pitfallWarning || !provenSolution) {
        return {
          content:
            'ERROR: scopeZoneId, whenScenario, pitfallWarning and provenSolution are required',
          productive: false,
        };
      }

      const requestedIronLaw = args['isPinnedIronLaw'] === true;
      const result = await ingestExperienceCandidate(
        deps.pool,
        deps.sanitizer,
        {
          scopeZoneId,
          whenScenario,
          pitfallWarning,
          provenSolution,
          // Iron-law pinning is an owner act (REST PATCH on
          // /api/knowledge/playbooks/:id). An agent that could pin its own
          // lesson would make a self-written rule unremovable by the very
          // ranking it drives, so the flag is forced here and the refusal is
          // stated rather than silently dropped.
          isPinnedIronLaw: false,
          sourceTaskIds: agent.taskId ? [agent.taskId] : [],
        },
        {
          scrubber: deps.scrubber,
          ...(deps.embedText ? { embed: deps.embedText } : {}),
        },
      );

      // A flagged card is still stored, but parked — say which flags, because
      // whoever reads this line decides whether to rewrite it.
      return {
        content:
          `playbook ${result.playbook.playbookId} stored as ${result.playbook.status} ` +
          `(${result.totalTokens} tokens)` +
          (result.flags.length > 0 ? `; flags: ${result.flags.join(', ')}` : '') +
          (requestedIronLaw ? '; isPinnedIronLaw ignored (owner-only)' : ''),
        orbType: 'PLAYBOOK',
        productive: true,
      };
    }

    case 'select_pre_task_playbooks': {
      const scopeZoneId = String(args['scopeZoneId'] ?? '');
      const queryText = String(args['queryText'] ?? '');
      if (!scopeZoneId || !queryText) {
        return { content: 'ERROR: scopeZoneId and queryText are required', productive: false };
      }
      const requested = args['topK'] === undefined ? undefined : Number(args['topK']);
      const cards = await selectPreTaskPlaybooks(
        deps.pool,
        scopeZoneId,
        queryText,
        Number.isFinite(requested) ? requested : undefined,
      );
      if (cards.length === 0) {
        /*
         * "No match" had no explanation: the curator could not tell an empty
         * shelf from cards parked in DRAFT/PENDING, so it re-ran the same query
         * five times. Say why, with counts and a few inactive samples.
         */
        const statusCounts: Record<string, number> = {};
        let reason = 'NO_CARD';
        let inactiveSamples: Array<Record<string, unknown>> = [];
        try {
          const diag = await deps.pool.query<{ status: string; n: number }>(
            `SELECT status, COUNT(*)::int AS n
               FROM experience_playbooks
              WHERE scope_zone_id = $1 OR scope_zone_id = 'global' OR scope_zone_id LIKE 'adapter:%'
              GROUP BY status ORDER BY status`,
            [scopeZoneId],
          );
          for (const row of diag.rows ?? []) {
            statusCounts[String(row.status)] = Number(row.n ?? 0);
          }
          const total = Object.values(statusCounts).reduce((sum, n) => sum + n, 0);
          if (total === 0) reason = 'NO_CARD';
          else if ((statusCounts['ACTIVE'] ?? 0) === 0) reason = 'STATUS_FILTERED';
          else reason = 'QUERY_RETURNED_EMPTY';
          if (reason === 'STATUS_FILTERED') {
            const sample = await deps.pool.query<Record<string, unknown>>(
              `SELECT playbook_id, status, scope_zone_id, when_scenario
                 FROM experience_playbooks
                WHERE (scope_zone_id = $1 OR scope_zone_id = 'global' OR scope_zone_id LIKE 'adapter:%')
                  AND status <> 'ACTIVE'
                ORDER BY updated_at DESC LIMIT 5`,
              [scopeZoneId],
            );
            inactiveSamples = sample.rows ?? [];
          }
        } catch {
          // Diagnostics are optional; an empty match is still a valid answer.
        }
        return {
          content: JSON.stringify({
            matches: [],
            reason,
            statusCounts,
            inactiveSamples,
          }),
          orbType: 'PLAYBOOK',
          productive: false,
        };
      }
      return {
        content: JSON.stringify(
          cards.map((card) => ({
            playbookId: card.playbookId,
            when: card.whenScenario,
            pitfall: card.pitfallWarning,
            solution: card.provenSolution,
            confidence: card.confidenceScore,
            pinned: card.isPinnedIronLaw,
          })),
        ),
        orbType: 'PLAYBOOK',
        productive: false,
      };
    }

    // ---- zone.depot ------------------------------------------------------
    case 'read_log_slice': {
      const callId = String(args['callId'] ?? '');
      if (!callId) return { content: 'ERROR: callId is required', productive: false };
      const slice = await deps.gateway.readLogSlice({
        callId,
        ...(args['keyword'] ? { keyword: String(args['keyword']) } : {}),
        ...(args['page'] ? { page: Number(args['page']) } : {}),
        ...(args['pageSize'] ? { pageSize: Number(args['pageSize']) } : {}),
      });
      const pages = Math.max(1, Math.ceil(slice.totalMatchedLines / slice.pageSize));
      return {
        content:
          `page ${slice.page}/${pages} of ${slice.totalMatchedLines} matching line(s)\n` +
          slice.lines.join('\n'),
        orbType: 'INSPECTION',
        productive: false,
      };
    }

    // ---- everything else -------------------------------------------------
    default:
      return handleZonedTool(deps, toolName, args, agent);
  }
}
