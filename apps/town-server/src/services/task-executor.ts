/**
 * Task executor: turns a `TASK_DISPATCH` event into real work.
 *
 * Scope: one dispatch = own the zone slot, run one agent inference step, record
 * the outcome, emit the visual frames the 3D console subscribes to.
 *
 * Deliberately narrow. Foundry construction, skill hunting and multi-step tool
 * loops live in their own services; this module only guarantees that a queued
 * task actually advances and that its progress is observable.
 */
import type { Pool } from 'pg';
import type { ModelRouter } from '@ai-town/model-router';
import type { QueuedEventRecord } from '@ai-town/kernel-core';
import {
  assembleAgentContext,
  type CoreMemoryBlock,
  type PlaybookCardInput,
} from '@ai-town/memory-engine';
import type { AgentRole } from '@ai-town/shared-types';
import type { TownWebSocketHub } from '../ws/town-hub.js';

import type { FoundryOrchestrator } from './foundry-orchestrator.js';

export interface TaskExecutorDeps {
  pool: Pool;
  modelRouter: ModelRouter;
  wsHub: TownWebSocketHub;
  scrubber: { scrub(input: string): string };
  /** Hard stop honoured between tasks. */
  isEmergencyStopped: () => boolean;
  /** Present when the foundry path is available; foundry tasks need it. */
  foundryOrchestrator?: FoundryOrchestrator;
  /** Owner timezone for the dynamic tail slot (spec 2.4). */
  ownerTimezone?: string;
}

interface TaskRow {
  task_id: string;
  title: string;
  target_zone_id: string;
  assigned_agent_id: string | null;
  reviewer_agent_id: string | null;
  status: string;
  objective_spec: Record<string, unknown>;
  virtual_token_limit: string | number;
}

interface AgentRow {
  agent_id: string;
  display_name: string;
  role: string;
  current_zone_id: string;
  routing_tag: string;
}

/** Physical context window assumed when the endpoint does not declare one. */
const DEFAULT_PHYSICAL_CONTEXT_LIMIT = 128_000;

async function loadCoreMemoryBlocks(
  pool: Pool,
  agentId: string,
): Promise<CoreMemoryBlock[]> {
  const res = await pool.query<{
    block_label: string;
    block_content: string;
    max_tokens: number;
  }>(
    `SELECT block_label, block_content, max_tokens
       FROM agent_core_memory_blocks
      WHERE agent_id = $1
      ORDER BY block_label ASC`,
    [agentId],
  );
  return res.rows.map((row) => ({
    agentId,
    blockLabel: row.block_label,
    blockContent: row.block_content,
    maxTokens: Number(row.max_tokens),
  }));
}

/**
 * Pre-task Top-6: iron laws first, then by confidence (spec 3.4).
 *
 * Zone-scoped only — a playbook learned in one zone is not automatically advice
 * for another.
 */
async function loadZonePlaybooks(pool: Pool, zoneId: string): Promise<PlaybookCardInput[]> {
  const res = await pool.query<{
    playbook_id: string;
    when_scenario: string;
    pitfall_warning: string;
    proven_solution: string;
    confidence_score: string | number;
    is_pinned_iron_law: boolean;
  }>(
    `SELECT playbook_id, when_scenario, pitfall_warning, proven_solution,
            confidence_score, is_pinned_iron_law
       FROM experience_playbooks
      WHERE scope_zone_id = $1
        AND status = 'ACTIVE'
      ORDER BY is_pinned_iron_law DESC, confidence_score DESC
      LIMIT 20`,
    [zoneId],
  );
  return res.rows.map((row) => ({
    playbookId: row.playbook_id,
    whenScenario: row.when_scenario,
    pitfallWarning: row.pitfall_warning,
    provenSolution: row.proven_solution,
    confidenceScore: Number(row.confidence_score),
    isPinnedIronLaw: row.is_pinned_iron_law,
  }));
}


export class TaskExecutor {
  constructor(private readonly deps: TaskExecutorDeps) {}

  /** Handle a claimed batch; each event is marked DONE only after processing. */
  async handleBatch(events: QueuedEventRecord[]): Promise<void> {
    for (const event of events) {
      if (this.deps.isEmergencyStopped()) {
        // Leave the event pending-never: mark done so a residual queue cannot
        // re-fire after resume; the task row keeps its QUEUED state for later.
        continue;
      }

      try {
        if (event.eventType === 'TASK_DISPATCH') {
          await this.runTask(event);
        } else {
          this.deps.wsHub.pushCyberPulse({
            kind: 'MATRIX',
            data: {
              lane: 'KERNEL',
              level: 'INFO',
              text: `Event ${event.eventType} -> ${event.targetAgentId ?? 'broadcast'}`,
            },
          });
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.deps.wsHub.publishAlert('TOAST_ERROR', {
          reason: this.deps.scrubber.scrub(`task dispatch failed: ${reason}`),
          eventId: event.eventId,
        });
      }
    }
  }

  private async runTask(event: QueuedEventRecord): Promise<void> {
    const payload = event.payload as { taskId?: string; targetZoneId?: string };
    const taskId = payload.taskId;
    if (!taskId) return;

    const taskRes = await this.deps.pool.query<TaskRow>(
      `SELECT task_id, title, target_zone_id, assigned_agent_id, reviewer_agent_id,
              status, objective_spec, virtual_token_limit
         FROM tasks WHERE task_id = $1`,
      [taskId],
    );
    const task = taskRes.rows[0];
    if (!task) return;
    // Idempotency: a re-delivered event must not restart a finished task.
    if (task.status !== 'QUEUED') return;

    const agentRes = await this.deps.pool.query<AgentRow>(
      `SELECT agent_id, display_name, role, current_zone_id, routing_tag
         FROM agents WHERE agent_id = $1`,
      [task.assigned_agent_id],
    );
    const agent = agentRes.rows[0];
    if (!agent) {
      await this.failTask(task, 'assigned agent missing');
      return;
    }

    const fromZone = agent.current_zone_id;
    const toZone = task.target_zone_id;

    // Foundry tasks build a zone instead of running a normal inference step.
    const objectiveKind = String(
      (task.objective_spec as Record<string, unknown>)['kind'] ?? '',
    );
    if (objectiveKind === 'FOUNDRY_WISH' || objectiveKind === 'FOUNDRY_IMPORT_REPO') {
      await this.runFoundryTask(task, agent, fromZone, toZone, objectiveKind);
      return;
    }

    // ---- claim the slot: visual + lifecycle --------------------------------
    await this.deps.pool.query(
      `UPDATE tasks SET status = 'RUNNING' WHERE task_id = $1 AND status = 'QUEUED'`,
      [task.task_id],
    );
    await this.deps.pool.query(
      `UPDATE agents
          SET current_zone_id = $2,
              pinned_zone_id = $2,
              lifecycle_state = 'ACTIVE_STEP',
              active_task_id = $3,
              last_active_at = NOW()
        WHERE agent_id = $1`,
      [agent.agent_id, toZone, task.task_id],
    );

    if (fromZone !== toZone) {
      this.deps.wsHub.publishVisual('SESSION_CONNECTING', {
        agentId: agent.agent_id,
        fromZoneId: fromZone,
        toZoneId: toZone,
        plane: 'ACTION',
        bridgeColor: '#38bdf8',
      });
    }
    this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      agentId: agent.agent_id,
      lifecycleState: 'ACTIVE_STEP',
      zoneId: toZone,
      taskId: task.task_id,
    });

    // ---- thinking pulse so the scene never looks frozen -------------------
    this.deps.wsHub.pushCyberPulse({
      kind: 'THINKING',
      data: {
        agentId: agent.agent_id,
        zoneId: toZone,
        stageText: '执行工单中',
        reasoningTokensDelta: 0,
        rateTps: 0,
      },
    });

    // ---- one inference step ----------------------------------------------
    const objective = this.deps.scrubber.scrub(
      JSON.stringify(task.objective_spec).slice(0, 1200),
    );
    let replyText = '';
    let tokensUsed = 0;

    try {
      // Spec 3.3/3.4: the six slots go out as separate system messages in a
      // fixed order. Slot 1 (tools + role prompt + core memory) is byte-stable
      // across turns, which is what lets the upstream prefix cache hit; putting
      // the objective first would invalidate the prefix on every task.
      const [coreMemoryBlocks, playbooks] = await Promise.all([
        loadCoreMemoryBlocks(this.deps.pool, agent.agent_id).catch(() => []),
        loadZonePlaybooks(this.deps.pool, toZone).catch(() => []),
      ]);

      const assembled = assembleAgentContext({
        role: agent.role as AgentRole,
        physicalContextLimit: DEFAULT_PHYSICAL_CONTEXT_LIMIT,
        tools: [],
        rolePromptText:
          `你是 ${agent.display_name}（${agent.role}），正在区域 ${toZone} 执行工单。` +
          `请用一到三句话说明你完成了什么、产出是什么。`,
        coreMemoryBlocks,
        playbooks,
        taskObjective: objective,
        ownerTimezone: this.deps.ownerTimezone,
      });

      const res = await this.deps.modelRouter.chatCompletion({
        routingTag: agent.routing_tag,
        messages: [
          ...assembled.systemPromptMessages.map((content) => ({
            role: 'system' as const,
            content,
          })),
          { role: 'user' as const, content: objective },
        ],
        maxTokens: 300,
        quotaContext: {
          zoneId: toZone,
          agentId: agent.agent_id,
          isSystemOverhead: false,
        },
      });
      replyText = this.deps.scrubber.scrub(res.message.content ?? '');
      tokensUsed = res.usage.totalTokens;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await this.failTask(task, reason);
      return;
    }

    // ---- tool-call orb (the 3D scene binds ENERGY_ORB_FIRED) -------------
    this.deps.wsHub.publishVisual('ENERGY_ORB_FIRED', {
      orbType: 'TOOL_CALL',
      fromZoneId: toZone,
      toZoneId: toZone,
      label: task.title.slice(0, 48),
    });

    // ---- settle ----------------------------------------------------------
    await this.deps.pool.query(
      `UPDATE tasks
          SET status = 'VERIFY_PENDING',
              tokens_consumed = tokens_consumed + $2
        WHERE task_id = $1`,
      [task.task_id, tokensUsed],
    );
    await this.deps.pool.query(
      `UPDATE agents
          SET lifecycle_state = 'VERIFY_PENDING', last_active_at = NOW()
        WHERE agent_id = $1`,
      [agent.agent_id],
    );
    this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      agentId: agent.agent_id,
      lifecycleState: 'VERIFY_PENDING',
      zoneId: toZone,
      taskId: task.task_id,
    });

    // The reviewer closes the task; without a reviewer we self-close so the
    // queue cannot deadlock while the review UI is still being built.
    if (!task.reviewer_agent_id) {
      await this.deps.pool.query(
        `UPDATE tasks SET status = 'COMPLETED', completed_at = NOW() WHERE task_id = $1`,
        [task.task_id],
      );
      await this.deps.pool.query(
        `UPDATE agents
            SET lifecycle_state = 'IDLE',
                pinned_zone_id = NULL,
                active_task_id = NULL,
                current_zone_id = home_zone_id
          WHERE agent_id = $1`,
        [agent.agent_id],
      );
      if (fromZone !== toZone) {
        this.deps.wsHub.publishVisual('SESSION_DISCONNECTED', {
          agentId: agent.agent_id,
          fromZoneId: toZone,
          toZoneId: fromZone,
          plane: 'ACTION',
        });
      }
    }

    this.deps.wsHub.pushCyberPulse({
      kind: 'MATRIX',
      data: {
        lane: 'CODE_FLOW',
        level: 'INFO',
        text: `${agent.display_name} -> ${replyText.slice(0, 120) || 'no output'}`,
      },
    });
  }

  private async runFoundryTask(
    task: TaskRow,
    agent: AgentRow,
    fromZone: string,
    toZone: string,
    kind: string,
  ): Promise<void> {
    const orchestrator = this.deps.foundryOrchestrator;
    if (!orchestrator) {
      await this.failTask(task, 'foundry orchestrator not configured');
      return;
    }

    const spec = task.objective_spec as Record<string, unknown>;
    const wishText = String(spec['wishText'] ?? task.title);
    const zoneSlugRaw = String(spec['targetZoneSlug'] ?? spec['displayName'] ?? task.task_id);
    const zoneSlug =
      zoneSlugRaw.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || task.task_id.slice(0, 8);

    if (fromZone !== toZone) {
      this.deps.wsHub.publishVisual('SESSION_CONNECTING', {
        agentId: agent.agent_id,
        fromZoneId: fromZone,
        toZoneId: toZone,
        plane: 'ACTION',
        bridgeColor: '#fb923c',
      });
    }
    this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      agentId: agent.agent_id,
      lifecycleState: 'ACTIVE_STEP',
      zoneId: toZone,
      taskId: task.task_id,
    });

    const result = await orchestrator.runWish({
      taskId: task.task_id,
      title: task.title,
      zoneSlug,
      wishText,
      kind,
    });

    if (!result.ok) {
      await this.failTask(task, result.reason ?? 'foundry failed');
      return;
    }

    await this.deps.pool.query(
      `UPDATE tasks SET status = 'COMPLETED', completed_at = NOW() WHERE task_id = $1`,
      [task.task_id],
    );
    await this.deps.pool.query(
      `UPDATE agents
          SET lifecycle_state = 'IDLE',
              pinned_zone_id = NULL,
              active_task_id = NULL,
              current_zone_id = home_zone_id
        WHERE agent_id = $1`,
      [agent.agent_id],
    );
    this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      agentId: agent.agent_id,
      lifecycleState: 'IDLE',
      zoneId: toZone,
      taskId: task.task_id,
    });
    if (fromZone !== toZone) {
      this.deps.wsHub.publishVisual('SESSION_DISCONNECTED', {
        agentId: agent.agent_id,
        fromZoneId: toZone,
        toZoneId: fromZone,
        plane: 'ACTION',
      });
    }
  }

  private async failTask(task: TaskRow, reason: string): Promise<void> {
    // Persist the reason: without it a FAILED_ESCALATED row is undiagnosable.
    const scrubbed = this.deps.scrubber.scrub(reason).slice(0, 2000);
    await this.deps.pool.query(
      `UPDATE tasks
          SET status = 'FAILED_ESCALATED',
              objective_spec = COALESCE(objective_spec, '{}'::jsonb)
                               || jsonb_build_object('failureReason', $2::text)
        WHERE task_id = $1`,
      [task.task_id, scrubbed],
    );
    if (task.assigned_agent_id) {
      await this.deps.pool.query(
        `UPDATE agents
            SET lifecycle_state = 'IDLE',
                active_task_id = NULL,
                pinned_zone_id = NULL,
                current_zone_id = home_zone_id
          WHERE agent_id = $1`,
        [task.assigned_agent_id],
      );
      this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
        agentId: task.assigned_agent_id,
        lifecycleState: 'IDLE',
        zoneId: task.target_zone_id,
        taskId: task.task_id,
      });
    }
    this.deps.wsHub.publishAlert('TOAST_ERROR', {
      reason: this.deps.scrubber.scrub(`task failed: ${reason}`),
    });
  }
}
