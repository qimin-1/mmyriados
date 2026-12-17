/**
 * Task executor, slot lifecycle half.
 *
 * One dispatch = own the zone slot, run the loop, settle or suspend, release.
 * The loop itself lives in `executor-loop.ts` so each file stays reviewable and
 * under the 800-line rail.
 *
 * The order that matters:
 *   1. a full slot queues at the door and returns WITHOUT calling the model
 *   2. the slot is released in `finally`, and the released waiter is woken
 *   3. a paused zone holds the task without spending a token
 *   4. a transient error goes to the healing ladder, never to FAILED_ESCALATED
 */
import { QuotaBlockedError } from '@ai-town/model-router';
import type { QueuedEventRecord } from '@ai-town/kernel-core';
import type { AgentRole } from '@ai-town/shared-types';
import type { Pool } from 'pg';
import {
  hasRoutableChatModel,
  isNoHealthyModelError,
  parkTaskForModel,
  releaseAgentForModel,
} from './model-park.js';
import { recordFoundryTaskTokens, recordTaskStartV72 } from './v72-engine-hooks.js';

/**
 * Parks a task and its worker in `SUSPENDED_QUOTA`.
 *
 * Two writes because the two rows answer different questions: `tasks.status` is
 * what the resume query looks at, and `agents.lifecycle_state` is what the 3D
 * scene and the scheduler read to show the worker as waiting on budget rather
 * than busy. The checkpoint is untouched, so resume continues mid-task.
 */
async function suspendTaskForQuota(
  pool: Pool,
  taskId: string,
  agentId: string,
): Promise<void> {
  await pool.query("UPDATE tasks SET status = 'SUSPENDED_QUOTA' WHERE task_id = $1", [taskId]);
  await pool.query(
    "UPDATE agents SET lifecycle_state = 'SUSPENDED_QUOTA' WHERE agent_id = $1",
    [agentId],
  );
}

import type { AgentToolDispatcher } from './agent-tool-dispatcher.js';
import { runAssembledLoop, type AssemblyDeps } from './executor-assembly.js';
import type { LoopOutcome } from './executor-loop.js';
import {
  completeTask,
  releaseAgent,
  claimTask,
  enterZone,
  heartbeatLease,
  loadAgent,
  loadTask,
  markAgentRunning,
  markAgentWaiting,
  nextQueuedTaskFor,
  parkTaskAtDoor,
  recordTaskTokens,
  zoneStatus,
  type AgentIdentityRow,
  type TaskIdentityRow,
} from './task-executor-repo.js';

/** Lease renewal cadence; the gateway TTL is 3x this. */
const HEARTBEAT_MS = 15_000;

export interface TaskExecutorDeps {
  pool: Pool;
  dispatcher: AgentToolDispatcher;
  gateway: {
    connectZone(input: {
      agentId: string;
      zoneId: string;
      plane: 'ACTION';
      taskId: string;
    }): Promise<{
      connected: boolean;
      queued: boolean;
      leaseId?: string;
      expiresAt?: string;
      waitingForZoneId?: string;
    }>;
    disconnectZone(input: {
      leaseId: string;
      agentId: string;
      zoneId: string;
      nextState?: string;
    }): Promise<{ released: boolean; wokenAgentId: string | null }>;
  };
  modelRouter: AssemblyDeps['modelRouter'];
  factExtractor: AssemblyDeps['factExtractor'];
  selfHealing: { heal(taskId: string): Promise<unknown> };
  wsHub: {
    publishVisual(kind: string, frame: Record<string, unknown>): void;
    publishAlert(kind: string, frame: Record<string, unknown>): void;
    pushCyberPulse(item: {
      kind: 'THINKING' | 'TRAFFIC' | 'MATRIX';
      data: Record<string, unknown>;
    }): void;
  };
  eventQueue: {
    enqueueEvent(
      pool: Pool,
      input: {
        eventType: string;
        targetAgentId?: string;
        coalesceKey?: string;
        priority?: number;
        urgent?: boolean;
        payload: Record<string, unknown>;
      },
    ): Promise<{ eventId: string | number }>;
  };
  scrubber: { scrub(input: string): string };
  isEmergencyStopped: () => boolean;
  ownerTimezone?: string;
  /** Drives zone construction; foundry tasks go here instead of the tool loop. */
  foundry?: {
    runWish(task: {
      taskId: string;
      title: string;
      zoneSlug: string;
      wishText: string;
      kind: string;
      repoUrl?: string;
    }): Promise<{
      ok: boolean;
      zoneId?: string;
      reason?: string;
      rounds: number;
      /** Set when the registration waits on a NEW_ZONE_INSTALL approval. */
      pendingApprovalId?: string;
    }>;
  };
  /** Abort controllers keyed by agent, so the abort route can cancel a live call. */
  activeAbortControllers: Map<string, AbortController>;
  /** Long-term recall ports: without them `memories` is written and never read. */
  memorySearch?: AssemblyDeps['memorySearch'];
  embedQuery?: AssemblyDeps['embedQuery'];
  activeEmbeddingDim?: number | null;
  contextLimitFor?: AssemblyDeps['contextLimitFor'];
  /** Zone packages root: a dynamic zone declares its tools on disk. */
  dataDir: string;
  /** Town-wide ambient digest for slot 6; built per step from live rows. */
  worldDigest?: AssemblyDeps['worldDigest'];
}

export class TaskExecutor {
  private readonly assembly: AssemblyDeps;

  constructor(private readonly deps: TaskExecutorDeps) {
    this.assembly = {
      pool: deps.pool,
      dispatcher: deps.dispatcher,
      modelRouter: deps.modelRouter,
      factExtractor: deps.factExtractor,
      eventQueue: deps.eventQueue,
      scrubber: deps.scrubber,
      isEmergencyStopped: deps.isEmergencyStopped,
      publishPulse: (item) => deps.wsHub.pushCyberPulse(item),
      publishVisual: (kind, frame) => deps.wsHub.publishVisual(kind, frame),
      publishAlert: (kind, frame) => deps.wsHub.publishAlert(kind, frame),
      ...(deps.ownerTimezone ? { ownerTimezone: deps.ownerTimezone } : {}),
      ...(deps.memorySearch ? { memorySearch: deps.memorySearch } : {}),
      ...(deps.embedQuery ? { embedQuery: deps.embedQuery } : {}),
      ...(deps.activeEmbeddingDim !== undefined
        ? { activeEmbeddingDim: deps.activeEmbeddingDim }
        : {}),
      ...(deps.contextLimitFor ? { contextLimitFor: deps.contextLimitFor } : {}),
      dataDir: deps.dataDir,
      ...(deps.worldDigest ? { worldDigest: deps.worldDigest } : {}),
    };
  }

  async handleBatch(events: QueuedEventRecord[]): Promise<void> {
    for (const event of events) {
      if (this.deps.isEmergencyStopped()) continue;
      if (event.eventType !== 'TASK_DISPATCH') continue;

      const payload = event.payload as { taskId?: string };
      if (!payload.taskId) continue;

      try {
        await this.runTask(payload.taskId);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.deps.wsHub.publishAlert('TOAST_ERROR', {
          reason: this.deps.scrubber.scrub('task dispatch failed: ' + reason).slice(0, 240),
          taskId: payload.taskId,
        });
      }
    }
  }

  async runTask(taskId: string): Promise<void> {
    const task = await loadTask(this.deps.pool, taskId);
    if (!task) return;
    // Idempotency: a re-delivered event must not restart a finished task.
    if (task.status !== 'QUEUED' && task.status !== 'DISPATCHED') {
      return;
    }

    const agent = await this.resolveAgent(task);
    if (!agent) return;

    // A foundry task builds a zone rather than occupying one, so it is handed to
    // the orchestrator before any slot logic. Without this branch a wish task
    // would sit in QUEUED forever (the regression this restores).
    const kind = String((task.objective_spec as Record<string, unknown>)['kind'] ?? '');
    if (
      (kind === 'FOUNDRY_WISH' || kind === 'FOUNDRY_IMPORT_REPO') &&
      this.deps.foundry
    ) {
      await this.runFoundryTask(task, agent, kind);
      return;
    }

    // A paused zone holds the task without spending a token (chain #3).
    const status = await zoneStatus(this.deps.pool, task.target_zone_id);
    if (status === 'DISABLED') {
      this.announceParked(agent, task, 'zone paused; task stays queued');
      return;
    }
    /*
     * Municipal zones run in-process: their tools are dispatcher functions, not
     * a child process, so there is no workstation for a lease to serialise.
     * The gateway's RBAC matrix hard-blocks every supervisory role (MAYOR,
     * CURATOR, SENTINEL, …) from the ACTION plane — correct for external zones,
     * but it made a directive to the mayor create a task that died at the
     * gateway and left no visible result. Internal zones therefore run without
     * a lease; external zones still go through the four-step handshake.
     */
    const zoneKind = await this.deps.pool.query<{ adapter_type: string | null }>(
      'SELECT adapter_type FROM zones WHERE zone_id = $1',
      [task.target_zone_id],
    );
    const internalZone = (zoneKind.rows[0]?.adapter_type ?? '') === 'INTERNAL';

    let leaseId: string | null = null;
    if (!internalZone) {
      const claim = await this.deps.gateway.connectZone({
        agentId: agent.agent_id,
        zoneId: task.target_zone_id,
        plane: 'ACTION',
        taskId: task.task_id,
      });

      // Full slot: park at the door and return before any model call.
      if (!claim.connected && claim.queued) {
        await parkTaskAtDoor(this.deps.pool, task.task_id);
        await markAgentWaiting(this.deps.pool, agent.agent_id, task.target_zone_id);
        this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
          agentId: agent.agent_id,
          lifecycleState: 'DISPATCHED',
          waitingForZoneId: task.target_zone_id,
          zoneId: task.target_zone_id,
          taskId: task.task_id,
        });
        return;
      }
      leaseId = claim.leaseId ?? null;
      if (!leaseId) {
        await this.failTask(task, 'gateway returned no lease');
        return;
      }
    }

    const heartbeat = leaseId ? this.startHeartbeat(leaseId) : { stop: () => undefined };
    // Held for the whole run so `POST /api/agents/:id/abort` can cancel the hop
    // that is actually in flight, not just the rows describing it.
    const abortController = new AbortController();
    this.deps.activeAbortControllers.set(agent.agent_id, abortController);

    let nextState = 'IDLE';
    /*
     * The loop reports its running total after every hop. `settleTask` credits it on
     * the clean path; every other exit has to charge it here, or the row stays at
     * zero and the soft budget never trips for a task that keeps failing.
     */
    let spentThisRun = 0;
    try {
      // A second dispatch for the same task must not run it twice: the claim is
      // where that is decided, not the earlier status read.
      if (!(await claimTask(this.deps.pool, task.task_id))) {
        this.deps.wsHub.publishVisual('TASK_CLAIM_LOST', {
          agentId: agent.agent_id,
          taskId: task.task_id,
        });
        nextState = 'IDLE';
        return;
      }
      await enterZone(this.deps.pool, agent.agent_id, task.target_zone_id, task.task_id);
      await recordTaskStartV72(this.deps.pool, { taskId: task.task_id, agentId: agent.agent_id, zoneId: task.target_zone_id, attempt: (task as { attempt?: number }).attempt ?? 1 }).catch(() => undefined);
      this.deps.wsHub.publishVisual('SESSION_CONNECTING', {
        agentId: agent.agent_id,
        fromZoneId: agent.current_zone_id,
        toZoneId: task.target_zone_id,
        plane: 'ACTION',
        bridgeColor: 'cyan',
      });

      /*
       * `SESSION_CONNECTING` is only the bridge being thrown. Without the
       * matching CONNECTED frame the 3D scene keeps the bridge in its
       * "connecting" state forever — the front end has always listened for
       * both, but only the first was ever published. CONNECTED is emitted once
       * the lease is held and the step loop is about to run, which is exactly
       * when the bridge should settle.
       */
      this.deps.wsHub.publishVisual('SESSION_CONNECTED', {
        agentId: agent.agent_id,
        fromZoneId: agent.current_zone_id,
        toZoneId: task.target_zone_id,
        plane: 'ACTION',
        bridgeColor: 'cyan',
      });

      const outcome: LoopOutcome = await runAssembledLoop(
        this.assembly,
        task,
        agent,
        abortController.signal,
        (soFar) => {
          spentThisRun = soFar;
        },
      );

      if (outcome.suspended) {
        // The run's spend belongs to the task even though it did not settle: a
        // parked task that reports zero usage resumes with its whole budget back.
        await recordTaskTokens(this.deps.pool, task.task_id, outcome.tokensUsed);
        spentThisRun = 0;
        // Two different parks: a person (short lease, captcha) or a background
        // job (slot released, woken by ZONE_JOB_FINISHED).
        nextState = outcome.parkedAsync ? 'WAITING_ASYNC' : 'SUSPENDED_HUMAN_ASSIST';
        return;
      }
      nextState = 'VERIFY_PENDING';
    } catch (err) {
      /*
       * A quota block is not a failure, so it must not enter the healing ladder.
       * Parking the task as QUEUED re-dispatched it straight back into the same
       * exhausted budget, which is a hot loop rather than a retry (spec §5.3).
       * The task parks in SUSPENDED_QUOTA instead, keeping its checkpoint, and
       * `/api/quota/topup` resumes it once the budget is restored.
       */
      if (err instanceof QuotaBlockedError) {
        // `tokensSpent` is set by the loop when the soft budget trips between
        // hops; without this write the parked task looked like it had spent
        // nothing and resumed with a full budget.
        if (typeof err.tokensSpent === 'number') {
          await recordTaskTokens(this.deps.pool, task.task_id, err.tokensSpent);
          spentThisRun = 0;
        }
        await suspendTaskForQuota(this.deps.pool, task.task_id, agent.agent_id);
        // `disconnectZone` writes whatever `nextState` says, unconditionally. It
        // used to stay 'IDLE' here, so the release overwrote SUSPENDED_QUOTA a
        // moment after it was written and `/api/quota/topup` — whose resume
        // statement matches only SUSPENDED_QUOTA — could never find the task.
        nextState = 'SUSPENDED_QUOTA';
        this.deps.wsHub.publishAlert('QUOTA_SOFT_STOP', {
          reason: err.reason,
          scopeType: err.scopeType ?? null,
          scopeId: err.scopeId ?? null,
          taskId: task.task_id,
          message: this.deps.scrubber.scrub(err.message).slice(0, 200),
        });
        return;
      }

      // The owner cancelled this run. The abort route already closed the task and
// released the lease, so parking it back in the queue would resurrect work the
// owner just killed.
      if (abortController.signal.aborted) {
        nextState = 'IDLE';
        return;
      }

      // Never park in FAILED_ESCALATED on a transient error: the healing ladder
      // gets first refusal (spec 7.1 L1..L4).
      await parkTaskAtDoor(this.deps.pool, task.task_id);
      const reason = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? (err.stack ?? '').split('\n').slice(0, 6).join(' | ') : '';
      console.log('[runTask:error]', reason, '||', stack);
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: this.deps.scrubber
          .scrub('task failed, entering healing: ' + reason)
          .slice(0, 240),
        taskId: task.task_id,
      });
      /*
       * An unroutable model is an infrastructure outage, not a defect in the work.
       * The ladder tries to *repair* work, so feeding it "no healthy CHAT model"
       * burned every retry and then asked foundry for a repair that failed for the
       * same reason — measured as 107 unassigned repair tasks under one parent.
       * Parks instead, and the ticker resumes when a model is routable again.
       *
       * Matched by name as well as by class: the router is loaded from its built
       * `dist` under the server and from `src` under tests, and `instanceof` does
       * not hold across those two copies of the same class.
       */
      if (isNoHealthyModelError(err)) {
        await parkTaskForModel(this.deps.pool, task.task_id, reason).catch(() => null);
        await releaseAgentForModel(this.deps.pool, agent.agent_id).catch(() => null);
        nextState = 'IDLE';
        return;
      }
      await this.deps.selfHealing.heal(task.task_id).catch(() => null);
    } finally {
      heartbeat.stop();
      this.deps.activeAbortControllers.delete(agent.agent_id);
      /*
       * Anything settlement and the quota path did not already credit. Both clear
       * the accumulator, so this charges a run exactly once and only when it ended
       * without either of them.
       */
      if (spentThisRun > 0) {
        await recordTaskTokens(this.deps.pool, task.task_id, spentThisRun).catch(() => null);
      }

      // Internal zones hold no lease, so there is nothing to release and no
      // waiter to wake; the bridge still has to close.
      const released = leaseId
        ? await this.deps.gateway
            .disconnectZone({
              leaseId,
              agentId: agent.agent_id,
              zoneId: task.target_zone_id,
              nextState,
            })
            .catch(() => ({ released: false, wokenAgentId: null }))
        : { released: false, wokenAgentId: null };

      /*
       * Closes the bridge opened above. Emitted for every exit path — clean
       * finish, suspension, and failure — because the scene must not keep a
       * glowing bridge for an agent that is no longer in the zone. `nextState`
       * tells the viewer where the agent went.
       */
      this.deps.wsHub.publishVisual('SESSION_DISCONNECTED', {
        agentId: agent.agent_id,
        fromZoneId: task.target_zone_id,
        toZoneId: agent.current_zone_id,
        plane: 'ACTION',
        nextState,
      });

      // A waiter was woken by the release: hand it its task at highest priority.
      if (released.wokenAgentId) {
        await this.wakeWaiter(released.wokenAgentId, task.target_zone_id);
      }
    }
  }

  /**
   * Runs one foundry task: hand the wish to the orchestrator, record the outcome.
   *
   * The task is set RUNNING first so a concurrent wake cannot start it twice, and
   * the result is written back verbatim — a failed build must leave a readable
   * reason rather than a bare status.
   */
  private async runFoundryTask(
    task: TaskIdentityRow,
    agent: AgentIdentityRow,
    kind: string,
  ): Promise<void> {
    /*
     * A build needs a model before it needs a zone. Checking here rather than
     * letting the run fail five rounds deep is what separates "the town is out of
     * model capacity" from "this wish cannot be built": the former parks, the
     * latter goes to the healing ladder. Measured as 116 restarts of one wish in
     * ten minutes while every CHAT model was disabled.
     */
    if (!(await hasRoutableChatModel(this.deps.pool))) {
      await parkTaskForModel(this.deps.pool, task.task_id, 'no routable CHAT model at dispatch');
      await releaseAgentForModel(this.deps.pool, agent.agent_id);
      this.deps.wsHub.publishAlert('MODEL_UNAVAILABLE', {
        taskId: task.task_id,
        reason: 'build parked: no routable CHAT model',
      });
      return;
    }

    const spec = task.objective_spec as Record<string, unknown>;
    const wishText = String(spec['wishText'] ?? spec['goal'] ?? spec['wish'] ?? '');
    const repoUrl = spec['repoUrl'] ? String(spec['repoUrl']) : undefined;

    // The route stores the operator's slug (or null); when absent, derive a stable
    // one from the task id so an unnamed wish still gets a valid zone id.
    const declaredSlug = spec['targetZoneSlug'] ?? spec['zoneSlug'];
    const zoneSlug =
      typeof declaredSlug === 'string' && declaredSlug.trim().length > 0
        ? declaredSlug.trim().toLowerCase()
        : 'wish-' + task.task_id.slice(0, 8);

    if (!(await claimTask(this.deps.pool, task.task_id))) return;
    await markAgentRunning(this.deps.pool, agent.agent_id, task.task_id, task.target_zone_id);
    this.deps.wsHub.publishVisual('SESSION_CONNECTING', {
      agentId: agent.agent_id,
      fromZoneId: agent.current_zone_id,
      toZoneId: task.target_zone_id,
      plane: 'ACTION',
      bridgeColor: 'amber',
    });
    this.deps.wsHub.publishVisual('SESSION_CONNECTED', {
      agentId: agent.agent_id,
      fromZoneId: agent.current_zone_id,
      toZoneId: task.target_zone_id,
      plane: 'ACTION',
      bridgeColor: 'amber',
    });

    try {
      const result = await this.deps.foundry!.runWish({
        taskId: task.task_id,
        title: task.title,
        zoneSlug,
        wishText,
        kind,
        ...(repoUrl ? { repoUrl } : {}),
      });
      // The author's model calls are metered to this task through the proxy;
      // mirror that settled spend onto the task row before settling it.
      await recordFoundryTaskTokens(this.deps.pool, task.task_id).catch(() => 0);
      if (result.ok) {
        await completeTask(this.deps.pool, task.task_id);
        await releaseAgent(this.deps.pool, agent.agent_id);
        this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
          agentId: agent.agent_id,
          lifecycleState: 'IDLE',
          zoneId: task.target_zone_id,
          taskId: task.task_id,
          zoneId2: result.zoneId,
        });
        return;
      }

      /*
       * A parked registration is an outcome, not a failure: the package is
       * built and staged and an owner decision finishes it. Feeding it to the
       * heal ladder would rebuild the same zone and file a second request.
       */
      if (result.pendingApprovalId) {
        await this.deps.pool
          .query("UPDATE tasks SET status = 'SUSPENDED_APPROVAL' WHERE task_id = $1", [
            task.task_id,
          ])
          .catch(() => undefined);
        this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
          agentId: agent.agent_id,
          lifecycleState: 'SUSPENDED_APPROVAL',
          taskId: task.task_id,
          approvalId: result.pendingApprovalId,
        });
        return;
      }

      // A failed build is a real failure. The healing ladder gets first refusal;
      // if it schedules a retry the task goes back in the queue (and the L1 branch
      // dispatches it), and if the ladder is exhausted the task is already
      // isolated as FAILED_ESCALATED. What it must never do is leave the task in
      // QUEUED with nothing coming to fetch it.
      //
      // A build that failed because there is no routable model is an outage, not a
      // bad build: it parks for resume instead of entering the ladder.
      //
      // The reason is also written to the log: the alert only lives on the
      // socket, so a failed build used to leave nothing an operator could read
      // after the fact.
      console.log(
        '[foundry]',
        task.task_id,
        'failed after',
        String(result.rounds),
        'round(s):',
        this.deps.scrubber.scrub(result.reason ?? 'unknown').slice(0, 1500),
      );
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: this.deps.scrubber
          .scrub('foundry failed: ' + (result.reason ?? 'unknown'))
          .slice(0, 240),
        taskId: task.task_id,
      });
      if (/no healthy chat model/i.test(result.reason ?? '')) {
        await parkTaskForModel(this.deps.pool, task.task_id, result.reason ?? '').catch(() => null);
        await releaseAgentForModel(this.deps.pool, agent.agent_id).catch(() => undefined);
        return;
      }
      const healedRaw: unknown = await this.deps.selfHealing
        .heal(task.task_id)
        .catch(() => null);
      const escalated =
        typeof healedRaw === 'object' &&
        healedRaw !== null &&
        (healedRaw as { escalated?: unknown }).escalated === true;
      if (!escalated) {
        await parkTaskAtDoor(this.deps.pool, task.task_id);
      }
    } finally {
      await releaseAgent(this.deps.pool, agent.agent_id).catch(() => undefined);
      // Same closure as the step-loop path: the foundry bridge must not stay lit.
      this.deps.wsHub.publishVisual('SESSION_DISCONNECTED', {
        agentId: agent.agent_id,
        fromZoneId: task.target_zone_id,
        toZoneId: agent.current_zone_id,
        plane: 'ACTION',
        nextState: 'IDLE',
      });
    }
  }

  private async resolveAgent(task: TaskIdentityRow): Promise<AgentIdentityRow | null> {
    if (!task.assigned_agent_id) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: 'task has no assigned agent',
        taskId: task.task_id,
      });
      return null;
    }

    const agent = await loadAgent(this.deps.pool, task.assigned_agent_id);
    if (!agent) {
      await this.failTask(task, 'assigned agent missing');
      return null;
    }
    return agent;
  }

  private announceParked(agent: AgentIdentityRow, task: TaskIdentityRow, note: string): void {
    this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      agentId: agent.agent_id,
      lifecycleState: 'DISPATCHED',
      zoneId: task.target_zone_id,
      note,
    });
  }

  private startHeartbeat(leaseId: string): { stop(): void } {
    const timer = setInterval(() => {
      void heartbeatLease(this.deps.pool, leaseId).catch(() => undefined);
    }, HEARTBEAT_MS);
    timer.unref?.();
    return { stop: () => clearInterval(timer) };
  }

  /** Hands a woken waiter its queued task at highest priority. */
  private async wakeWaiter(agentId: string, zoneId: string): Promise<void> {
    const taskId = await nextQueuedTaskFor(this.deps.pool, agentId, zoneId);
    if (!taskId) return;

    await this.deps.eventQueue.enqueueEvent(this.deps.pool, {
      eventType: 'TASK_DISPATCH',
      targetAgentId: agentId,
      priority: 100,
      urgent: true,
      payload: { taskId, fromSlotRelease: true },
    });
  }

  private async failTask(task: TaskIdentityRow, reason: string): Promise<void> {
    await parkTaskAtDoor(this.deps.pool, task.task_id);
    this.deps.wsHub.publishAlert('TOAST_ERROR', {
      reason: this.deps.scrubber.scrub(reason).slice(0, 200),
      taskId: task.task_id,
    });
    await this.deps.selfHealing.heal(task.task_id).catch(() => null);
  }
}

/** Re-exported so callers import the role type from one place. */
export type { AgentRole };
