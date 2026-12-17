/**
 * Self-service tools: schedules the agent sets for itself, and reading the
 * archive tree.
 *
 * Split out of `agent-tool-dispatcher.ts` because that file sits on the
 * 800-line rail and every new tool call would push it over. These four share a
 * shape: read one `args` value, call one repository function, return a small
 * result. Nothing here decides policy — the guardrails live in the kernel.
 */
import type { Pool } from 'pg';
import { assertScheduleGuardrails, nextCronRunAfter } from '@ai-town/kernel-core';

import {
  archiveChildren,
  archiveRoots,
  countActiveZoneTimers,
  disableSchedule,
  insertSchedule,
  listMySchedules,
} from './tool-repo-tasks.js';

/** The slice of the result shape these tools produce. */
export interface SelfServiceResult {
  readonly content: string;
  readonly productive: boolean;
  readonly orbType?: 'TOOL_CALL';
}

export interface SelfServiceDeps {
  pool: Pool;
  scrubber: { scrub(value: string): string };
  /** Read per call so a config edit applies to the very next timer. */
  getOwnerTimezone?: () => Promise<string>;
}

export async function createAgentSchedule(
  deps: SelfServiceDeps,
  args: Record<string, unknown>,
  agent: { agentId: string },
): Promise<SelfServiceResult> {
  /*
   * The tool schema used to advertise CRON_RECURRING while this handler and the
   * kernel both use CRON_REPEAT, so a model following the schema created a
   * one-shot timer instead of a recurring schedule. Accept both spellings.
   */
  const rawMode = String(args['triggerMode'] ?? '');
  const triggerMode =
    rawMode === 'CRON_REPEAT' || rawMode === 'CRON_RECURRING' ? 'CRON_REPEAT' : 'DELAY_ONCE';
  const now = new Date();
  const cronExpr = args['cronExpr'] ? String(args['cronExpr']) : null;
  const delayMinutes = Number(args['delayMinutes'] ?? 30);
  const zoneId = String(args['zoneId'] ?? 'zone.citadel');
  const timezone = (await deps.getOwnerTimezone?.()) ?? 'Asia/Shanghai';

  // Spec §2.4: timers an agent creates for itself are capped at 30 minutes for
  // recurring, 5 minutes for a one-shot, and 10 live timers per zone. Only the
  // REST path enforced this, so a model could schedule itself a 1-minute loop.
  try {
    assertScheduleGuardrails(
      { scheduleKind: 'AI_SELF_TIMER', triggerMode, cronExpr, delayMinutes, now },
      await countActiveZoneTimers(deps.pool, zoneId),
      timezone,
    );
  } catch (err) {
    return {
      content: `ERROR: ${err instanceof Error ? err.message : 'schedule rejected'}`,
      productive: false,
    };
  }

  const nextRunAt =
    triggerMode === 'CRON_REPEAT' && cronExpr
      ? nextCronRunAfter(cronExpr, timezone, now)
      : new Date(now.getTime() + delayMinutes * 60_000);

  const scheduleId = await insertSchedule(deps.pool, {
    creatorAgentId: agent.agentId,
    targetAgentId: String(args['targetAgentId'] ?? agent.agentId),
    zoneId,
    triggerMode,
    cronExpr,
    baseIntervalSec: cronExpr ? null : Math.max(300, delayMinutes * 60),
    wakeReason: deps.scrubber.scrub(String(args['wakeReason'] ?? 'agent timer')),
    maxRuns: args['maxRuns'] ? Number(args['maxRuns']) : null,
    perRunTokenBudget: Number(args['perRunTokenBudget'] ?? 50_000),
    nextRunAt,
  });

  return {
    content: `schedule created: ${scheduleId} (next ${nextRunAt.toISOString()})`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

export async function cancelAgentSchedule(
  deps: SelfServiceDeps,
  args: Record<string, unknown>,
): Promise<SelfServiceResult> {
  const scheduleId = String(args['scheduleId'] ?? '');
  if (!scheduleId) return { content: 'ERROR: scheduleId is required', productive: false };

  const found = await disableSchedule(deps.pool, scheduleId);
  return {
    content: found
      ? `schedule cancelled: ${scheduleId}`
      : `ERROR: schedule ${scheduleId} not found`,
    productive: found,
  };
}

export async function listAgentSchedules(
  deps: SelfServiceDeps,
  agent: { agentId: string },
): Promise<SelfServiceResult> {
  const rows = await listMySchedules(deps.pool, agent.agentId);
  return { content: JSON.stringify(rows), productive: false };
}

export async function browseArchiveTree(
  deps: SelfServiceDeps,
  args: Record<string, unknown>,
): Promise<SelfServiceResult> {
  const parentId = args['parentId'] ? String(args['parentId']) : null;
  const rows = parentId
    ? await archiveChildren(deps.pool, parentId)
    : await archiveRoots(deps.pool);
  return { content: JSON.stringify(rows), productive: false };
}