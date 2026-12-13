/**
 * Tool dispatcher: executes one kernel or zone tool for an agent.
 *
 * Split out of `task-executor.ts` because the executor must stay under the 800
 * line rail, and because "what a tool does" changes for different reasons than
 * "how a task runs".
 *
 * The dispatcher holds no SQL: every statement lives in a `tool-repo-*` module
 * that takes typed arguments and binds them as parameters.
 *
 * Two behavioural rules:
 *   * a tool returns text the model can read — never a raw object
 *   * `orbType` is set only when the tool really did something observable, so
 *     the 3D scene never fires a fake orb
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cfg, type AgentRole } from '@ai-town/shared-types';
import type { ProcessSupervisor } from '@ai-town/zone-runtime';
import { prepareDepotMountPoint } from '@ai-town/zone-runtime';
import type { Pool } from 'pg';

import { readTownContext } from './tool-repo-context.js';
import { isMunicipalTool, executeMunicipalTool } from './municipal-tool-executor.js';
import type { MunicipalDeps } from './municipal-tool-types.js';
import { requireLiveAssignee } from './assignee-guard.js';
import { parkExternalDelete } from './delete-intent.js';
import {
  browseArchiveTree,
  cancelAgentSchedule,
  createAgentSchedule,
  listAgentSchedules,
  type SelfServiceDeps,
} from './dispatcher-self-service.js';
import {
  findSkill,
  insertAgentMessage,
  stageCoreMemoryOp,
  touchSkillBorrow,
  recordBorrowedSkill,
} from './tool-repo-memory.js';
import {
  appendTaskArtifact,
  insertTask,
} from './tool-repo-tasks.js';
import { suspendTaskForHuman } from './tool-repo-quota.js';
import { inspectProbeTool } from './dispatcher-inspect-tools.js';
import { runZoneHttpTool } from './dispatcher-zone-http.js';
import { grantReserveQuotaTool, registerAsyncJobTool } from './dispatcher-quota-tools.js';
import { connectZoneTool, disconnectZoneTool, readLogSliceTool } from './zone-hop-tools.js';
import { READ_ONLY_TOOLS, TASK_REQUIRED } from './task-bound-tools.js';
import { refuseWriteWhileStopped } from './emergency-stop.js';
import { resolveZoneSecrets } from './zone-secrets.js';
import { readZoneToolsMap } from './zone-tools-map.js';

export type OrbType = 'TOOL_CALL' | 'INSPECTION' | 'PLAYBOOK' | 'DEPOT' | 'PERCEPTION';

export interface ToolExecutionInput {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  /** `taskId` is absent for a patrol, which has no task in flight. */
  readonly agent: { agentId: string; role: AgentRole; zoneId: string; taskId?: string };
}

export interface ToolExecutionResult {
  readonly content: string; // text handed back to the model as the `tool` message
  readonly orbType?: OrbType; // fired only when the tool really did something observable
  readonly suspendTask?: boolean; // set when the tool ended the turn (human assist, abort)
  /** With `suspendTask` when waiting on a job, not a person: `WAITING_ASYNC`, no timeout. */
  readonly parkedAsync?: boolean;
  /** Counts as a productive step for schedule backoff purposes. */
  readonly productive: boolean;
}

export interface DispatcherDeps {
  pool: Pool;
  scrubber: { scrub(input: string): string };
  dataDir: string;
  gateway: {
    guardToolOutput(input: {
      callId: string;
      zoneId: string;
      taskId?: string;
      outputText: string;
    }): Promise<{
      truncated: boolean;
      content?: string;
      headText?: string;
      tailText?: string;
      depotUri?: string;
      totalBytes: number;
    }>;
    /** Pages through an output that overflowed to the depot (spec 10.4). */
    readLogSlice?(input: {
      callId: string;
      keyword?: string;
      page?: number;
      pageSize?: number;
    }): Promise<unknown>;
    /** Takes the slot in a zone; the agent ends up holding its lease. */
    connectZone?(input: {
      agentId: string;
      zoneId: string;
      plane: 'ACTION' | 'INSPECTION';
      taskId?: string;
    }): Promise<{
      connected: boolean;
      queued?: boolean;
      leaseId?: string;
      waitingForZoneId?: string;
    }>;
    /** Releases a lease; the gateway wakes the next waiter itself. */
    disconnectZone?(input: {
      leaseId: string;
      agentId: string;
      zoneId: string;
    }): Promise<{ released: boolean; wokenAgentId: string | null }>;
    /** External-deletion gate (spec 1.3); optional so test dispatchers still build. */
    deleteBoundaryCheck?(input: {
      zoneId: string;
      taskId: string;
      targetPath: string;
      workspacesRoot: string;
      autonomyMode: string;
      agentId?: string;
      recordApprovalIfBlocked?: boolean;
    }): Promise<{
      allowed: boolean;
      requiresApproval: boolean;
      approvalRequestId?: string;
      reason: string;
    }>;
  };
  depot: {
    putArtifact(input: {
      fileName: string;
      mimeType: string;
      producerZoneId: string;
      producerTaskId?: string;
      buffer: Buffer;
      isPinned?: boolean;
    }): Promise<{ artifactUri: string }>;
  };
  /**
   * Concrete supervisor, typed by its own signature.
   *
   * The previous `options: never` forced an `as never` cast at every call site,
   * which is how a wrong `envOptions` shape survived: the cast silenced the
   * compiler instead of reporting it.
   */
  supervisor: {
    runCliTask(options: Parameters<ProcessSupervisor['runCliTask']>[0]): ReturnType<
      ProcessSupervisor['runCliTask']
    >;
  };
  /**
   * Sandbox switch for zone CLI tools.
   *
   * Writes are confined to the task workspace when on; the host must actually
   * have bwrap (`HostDoctor` checks it), which is why this is a decision made at
   * wiring time rather than hard-coded here.
   */
  bwrapEnabled?: boolean;
  /** Copies a task's requested depot artifacts into its `/depot_in` directory. */
  stageDepotInputs?: (taskId: string, targetDir: string) => Promise<string[]>;
  workspaceRoot: string;
  /**
   * Announces a human-assist request: alert, edge push and approval row.
   *
   * Optional because the dispatcher is also built in tests with no hub; when it
   * is absent the task still suspends, it just is not broadcast.
   */
  notifyHumanAssist?: (input: {
    taskId: string;
    agentId: string;
    zoneId: string;
    reason: string;
  }) => Promise<void> | void;
  /**
   * Reads `global.owner_timezone` at call time.
   *
   * The quota day boundary is the owner's, not the server's. Resolved per call
   * rather than captured at construction so a config change takes effect on the
   * next tool call (C19: live activation boundary).
   */
  getOwnerTimezone?: () => Promise<string>;
  /**
   * Reads `global.autonomy_mode` at call time.
   *
   * Only used for the reason string on a blocked delete — the delete boundary
   * blocks external deletions in *every* mode, including FULL_OPEN_SANDBOX.
   */
  getAutonomyMode?: () => Promise<string>;
  /**
   * Seeds the mayor's reserve pool for the owner's day, returning its size.
   *
   * Optional because the pool is normally funded when the quota board is read;
   * when absent a grant simply requires the row to already exist.
   */
  reservePool?: (ownerTimezone: string) => Promise<{ reserveLimitTokens: number }>;
  /**
   * Wakes `LOCAL_HTTP_SERVICE` zones and invokes their tools.
   *
   * Optional so dispatchers built in tests keep working. When absent, a tool
   * that declares this adapter reports that the runtime is missing instead of
   * silently spawning its bin as if it were a CLI.
   */
  zoneRuntime?: {
    ensureHttpAwake(input: {
      zoneId: string;
      taskId: string;
    }): Promise<{ ok: true; baseUrl?: string } | { ok: false; reason: string }>;
    invokeHttp(
      zoneId: string,
      method: string,
      httpPath: string,
      payload: unknown,
    ): Promise<{ status: number; bodyText: string }>;
  };
  /**
   * Announces a newly created task on the event queue.
   *
   * `dispatch_task` used to insert the row and return, so a task an agent
   * created for a colleague sat in QUEUED forever — nothing scans QUEUED rows,
   * they are pulled by `TASK_DISPATCH` events.
   */
  announceTask?: (input: {
    taskId: string;
    agentId: string | null;
    zoneId: string;
  }) => Promise<void>;
  /**
   * Handlers for the ten municipal zones.
   *
   * Optional so the dispatcher can still be built in tests and in processes that
   * do not mount the municipal services; when absent, those tool names fall
   * through to the manifest lookup exactly as before.
   */
  municipal?: MunicipalDeps;
  /** Causal graph observation; optional so test dispatchers still build. */
  observeFlow?: (i: { agentId: string; targetZoneId: string; taskId: string }) => void;
  /**
   * Vault, for injecting the secrets a zone's manifest declares.
   *
   * Without this the zone's tools ran with an empty environment: a tool whose
   * manifest named `allowed_secret_aliases` found none of them at run time and
   * the operator saw "auth failed" with no hint that the secret never arrived.
   */
  vaultSecrets?: import('@ai-town/vault-security').VaultSecretService;
  hmacSecret?: string;
}

/**
 * Inline limit for tool output; the guard above already holds the 256KB spec value,
 * and this used to re-cap it at 64KB so the depot overflow never ran.
 */
const MAX_INLINE_OUTPUT = cfg('gateway.max_inline_tool_bytes');

export class AgentToolDispatcher {
  constructor(private readonly deps: DispatcherDeps) {}

  /**
   * Executes a tool from a model-supplied JSON payload.
   *
   * The loop calls this instead of assembling `ToolExecutionInput` itself: keeping
   * the input shape construction inside the dispatcher means callers never have to
   * know the field layout, and one place validates the payload.
   */
  async executeFromJson(
    toolName: string,
    payloadJson: string,
    who: { agentId: string; role: AgentRole; zoneId: string; taskId: string },
  ): Promise<ToolExecutionResult> {
    let parsed: unknown = {};
    if (payloadJson && payloadJson.length > 0) {
      try {
        parsed = JSON.parse(payloadJson);
      } catch {
        return { content: 'ERROR: tool payload was not valid JSON', productive: false };
      }
    }
    let fields: Record<string, unknown> =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};

    // Unwrap one `arguments`/`payload` envelope. Gateways that put the whole call
    // into a single parameter produce this shape; without unwrapping, every tool
    // sees an empty argument set and reports its required fields as missing.
    const keys = Object.keys(fields);
    if (keys.length === 1) {
      const onlyKey = keys[0]!;
      const inner = fields[onlyKey];
      if (
        (onlyKey === 'arguments' || onlyKey === 'payload' || onlyKey === 'args') &&
        inner &&
        typeof inner === 'object' &&
        !Array.isArray(inner)
      ) {
        fields = inner as Record<string, unknown>;
      } else if (
        (onlyKey === 'arguments' || onlyKey === 'payload' || onlyKey === 'args') &&
        typeof inner === 'string'
      ) {
        // The envelope may itself hold a JSON string.
        try {
          const reparsed: unknown = JSON.parse(inner);
          if (reparsed && typeof reparsed === 'object' && !Array.isArray(reparsed)) {
            fields = reparsed as Record<string, unknown>;
          }
        } catch {
          // Not JSON: leave it alone and let the tool report what it needs.
        }
      }
    }

    return this.execute({
      toolName,
      args: fields,
      agent: {
        agentId: who.agentId,
        role: who.role,
        zoneId: who.zoneId,
        ...(who.taskId ? { taskId: who.taskId } : {}),
      },
    });
  }

  async execute(input: ToolExecutionInput): Promise<ToolExecutionResult> {
    // A patrol carries no task; task-bound tools must refuse instead of guessing one.
    if (!input.agent.taskId && TASK_REQUIRED.has(input.toolName)) {
      return { content: `ERROR: ${input.toolName} requires an active task`, productive: false };
    }
    // Stopped town: reads only (spec §02.3, F01).
    if (!READ_ONLY_TOOLS.has(input.toolName)) {
      const refused = await refuseWriteWhileStopped(this.deps.pool, input.toolName);
      if (refused !== null) return { content: refused, productive: false };
    }
    const agent = { ...input.agent, taskId: input.agent.taskId ?? '' };
    const { toolName, args } = input;

    switch (toolName) {
      case 'peek_town_context':
        return this.peekTownContext();
      case 'read_log_slice':
        // Paging over an overflowed output was declared universal but never routed:
        // every "read more" answered "unknown tool".
        return readLogSliceTool({ pool: this.deps.pool, gateway: this.deps.gateway, scrubber: this.deps.scrubber }, args);
      case 'connect_zone':
        return connectZoneTool({ pool: this.deps.pool, gateway: this.deps.gateway, scrubber: this.deps.scrubber }, args, agent);
      case 'disconnect_zone':
        return disconnectZoneTool({ pool: this.deps.pool, gateway: this.deps.gateway, scrubber: this.deps.scrubber }, agent);
      case 'send_agent_message':
        return this.sendAgentMessage(args, agent);
      case 'core_memory_append':
        return this.coreMemoryAppend(args, agent);
      case 'core_memory_replace':
        return this.coreMemoryReplace(args, agent);
      case 'borrow_skill':
        return this.borrowSkill(args, agent);
      case 'save_depot_artifact':
        return this.saveDepotArtifact(args, agent);
      case 'dispatch_task':
        return this.dispatchTask(args, agent);
      case 'create_agent_schedule':
        return this.createSchedule(args, agent);
      case 'cancel_agent_schedule':
        return this.cancelSchedule(args);
      case 'list_my_schedules':
        return this.listSchedules(agent);
      case 'browse_archive_tree':
        return this.browseArchive(args);
      case 'grant_reserve_quota':
        return this.grantReserveQuota(args, agent);
      case 'request_human_screen_assist':
        return this.requestHumanAssist(args, agent);
      case 'register_async_job':
        return this.registerAsyncJob(args, agent);
      case 'inspect_state_probe':
      case 'inspect_terminal_tail':
      case 'inspect_workspace_diff':
        return this.inspectProbe(toolName, args, agent);
      default:
        // Municipal zone tools are internal adapters: they have no CLI to spawn,
        // so they must be answered here rather than by the manifest fallback.
        if (isMunicipalTool(toolName) && this.deps.municipal) {
          return executeMunicipalTool(
            this.deps.municipal,
            toolName,
            args,
            { agentId: agent.agentId, role: agent.role, zoneId: agent.zoneId, ...(agent.taskId ? { taskId: agent.taskId } : {}) },
          );
        }
        return this.runZoneTool(toolName, args, agent);
    }
  }

  private async peekTownContext(): Promise<ToolExecutionResult> {
    const snapshot = await readTownContext(this.deps.pool);
    return { content: JSON.stringify(snapshot), productive: true };
  }

  private async sendAgentMessage(
    args: Record<string, unknown>,
    agent: { agentId: string },
  ): Promise<ToolExecutionResult> {
    const targetAgentId = String(args['targetAgentId'] ?? '');
    const content = String(args['content'] ?? '');
    if (!targetAgentId || !content) {
      return { content: 'ERROR: targetAgentId and content are required', productive: false };
    }
    await insertAgentMessage(this.deps.pool, {
      fromAgentId: agent.agentId,
      toAgentId: targetAgentId,
      content: this.deps.scrubber.scrub(content),
      isUrgent: args['urgent'] === true,
    });
    return { content: `message delivered to ${targetAgentId}`, orbType: 'TOOL_CALL', productive: true };
  }

  private async coreMemoryAppend(
    args: Record<string, unknown>,
    agent: { agentId: string; taskId: string },
  ): Promise<ToolExecutionResult> {
    const blockLabel = String(args['blockLabel'] ?? '');
    const text = String(args['text'] ?? '');
    if (!blockLabel || !text) {
      return { content: 'ERROR: blockLabel and text are required', productive: false };
    }

    // Staged, not written: applying it here would rewrite slot 1 mid-step and
    // discard the prefix cache for the rest of the task (spec §3.3 rule 2).
    await stageCoreMemoryOp(this.deps.pool, agent.taskId, agent.taskId, {
      op: 'APPEND',
      blockLabel,
      textToAppend: this.deps.scrubber.scrub(text),
      stagedAt: new Date().toISOString(),
    });
    return {
      content: `queued an append to core memory block "${blockLabel}"; it lands when this task settles`,
      orbType: 'TOOL_CALL',
      productive: true,
    };
  }

  private async coreMemoryReplace(
    args: Record<string, unknown>,
    agent: { agentId: string; taskId: string },
  ): Promise<ToolExecutionResult> {
    const blockLabel = String(args['blockLabel'] ?? '');
    const content = String(args['content'] ?? '');
    if (!blockLabel || content === '') {
      return { content: 'ERROR: blockLabel and content are required', productive: false };
    }

    // Same reason as the append above: deferred to the step-end flush.
    await stageCoreMemoryOp(this.deps.pool, agent.taskId, agent.taskId, {
      op: 'REPLACE',
      blockLabel,
      newText: this.deps.scrubber.scrub(content),
      stagedAt: new Date().toISOString(),
    });
    return {
      content: `queued a replace of core memory block "${blockLabel}"; it lands when this task settles`,
      orbType: 'TOOL_CALL',
      productive: true,
    };
  }

  private async borrowSkill(
    args: Record<string, unknown>,
    agent: { taskId: string },
  ): Promise<ToolExecutionResult> {
    const skillId = String(args['skillId'] ?? '');
    if (!skillId) return { content: 'ERROR: skillId is required', productive: false };

    const skill = await findSkill(this.deps.pool, skillId);
    if (!skill) return { content: `ERROR: skill ${skillId} not found`, productive: false };

    // Only clean skills may be borrowed: a quarantined one is untrusted input.
    if (skill.scanState !== 'VERIFIED_SAFE') {
      return {
        content: `ERROR: skill ${skillId} is ${skill.scanState}, not borrowable`,
        productive: false,
      };
    }

    await touchSkillBorrow(this.deps.pool, skillId);
    // Remember it on the task so slot 2 reloads exactly this skill next hop.
    if (agent.taskId) await recordBorrowedSkill(this.deps.pool, agent.taskId, skillId).catch((err: unknown) =>
      console.warn('[dispatcher] borrow record failed: ' + (err instanceof Error ? err.message : 'unknown')));
    return {
      content:
        `<skill id="${skillId}" name="${skill.displayName}">\n${skill.markdown}\n</skill>`,
      orbType: 'PLAYBOOK',
      productive: true,
    };
  }
  private async saveDepotArtifact(
    args: Record<string, unknown>,
    agent: { zoneId: string; taskId: string },
  ): Promise<ToolExecutionResult> {
    const fileName = String(args['fileName'] ?? '');
    const contentBase64 = String(args['contentBase64'] ?? '');
    if (!fileName || !contentBase64) {
      const miss = [!fileName && 'fileName', !contentBase64 && 'contentBase64'].filter(Boolean);
      return { content: `ERROR: missing ${miss.join(' and ')}; nothing stored`, productive: false };
    }

    const buffer = Buffer.from(contentBase64, 'base64');
    const artifact = await this.deps.depot.putArtifact({
      fileName,
      mimeType: String(args['mimeType'] ?? 'application/octet-stream'),
      producerZoneId: agent.zoneId,
      producerTaskId: agent.taskId,
      buffer,
      isPinned: args['isPinned'] === true,
    });

    // The task's own record of what it produced; the depot row alone cannot
    // answer "what did this task make".
    await appendTaskArtifact(this.deps.pool, agent.taskId, artifact.artifactUri).catch((err: unknown) =>
      console.warn('[dispatcher] artifact append failed: ' + (err instanceof Error ? err.message : 'unknown')));

    return {
      content: `artifact stored: ${artifact.artifactUri} (${buffer.byteLength} bytes, 0444)`,
      orbType: 'DEPOT',
      productive: true,
    };
  }

  private async dispatchTask(
    args: Record<string, unknown>,
    agent: { agentId: string; taskId: string },
  ): Promise<ToolExecutionResult> {
    const title = String(args['title'] ?? '');
    const targetZoneId = String(args['targetZoneId'] ?? '');
    if (!title || !targetZoneId) return { content: 'ERROR: title and targetZoneId are required', productive: false };
    const requested = args['assignedAgentId'] ? String(args['assignedAgentId']) : null;
    const live = requested ? await requireLiveAssignee(this.deps.pool, requested) : null;
    if (live && !live.ok) return { content: live.content, productive: false };
    const taskId = await insertTask(this.deps.pool, {
      title: this.deps.scrubber.scrub(title),
      targetZoneId,
      assignedAgentId: requested,
      priority: Number(args['priority'] ?? 50),
      objectiveSpec: (args['objectiveSpec'] as Record<string, unknown>) ?? {},
      // The asking task is the parent, and the child inherits its campaign.
      parentTaskId: agent.taskId.length > 0 ? agent.taskId : null,
    });

    const assignee = args['assignedAgentId'] ? String(args['assignedAgentId']) : null;
    this.deps.observeFlow?.({ agentId: agent.agentId, targetZoneId, taskId });
    try {
      await this.deps.announceTask?.({ taskId, agentId: assignee, zoneId: targetZoneId });
    } catch (err) {
      return {
        content:
          `task ${taskId} created but dispatch failed: ` +
          (err instanceof Error ? err.message : 'unknown error'),
        productive: false,
      };
    }

    return { content: `task created: ${taskId}`, orbType: 'TOOL_CALL', productive: true };
  }

  private async createSchedule(
    args: Record<string, unknown>,
    agent: { agentId: string },
  ): Promise<ToolExecutionResult> {
    return createAgentSchedule(this.selfServiceDeps(), args, agent);
  }

  private async cancelSchedule(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    return cancelAgentSchedule(this.selfServiceDeps(), args);
  }

  private async listSchedules(agent: { agentId: string }): Promise<ToolExecutionResult> {
    return listAgentSchedules(this.selfServiceDeps(), agent);
  }

  private async browseArchive(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    return browseArchiveTree(this.selfServiceDeps(), args);
  }

  /** Shared deps for the self-service tools, read once per call. */
  private selfServiceDeps(): SelfServiceDeps {
    return {
      pool: this.deps.pool,
      scrubber: this.deps.scrubber,
      ...(this.deps.getOwnerTimezone ? { getOwnerTimezone: this.deps.getOwnerTimezone } : {}),
    };
  }

  private async grantReserveQuota(
    args: Record<string, unknown>,
    agent: { taskId: string },
  ): Promise<ToolExecutionResult> {
    return grantReserveQuotaTool(this.deps, args, agent);
  }

  private async registerAsyncJob(
    args: Record<string, unknown>,
    agent: { agentId: string; taskId: string },
  ): Promise<ToolExecutionResult> {
    return registerAsyncJobTool(this.deps, args, agent);
  }
  private async requestHumanAssist(
    args: Record<string, unknown>,
    agent: { agentId: string; zoneId: string; taskId: string },
  ): Promise<ToolExecutionResult> {
    const reason = this.deps.scrubber.scrub(String(args['reason'] ?? '需要人工操作'));

    await suspendTaskForHuman(this.deps.pool, agent.taskId, agent.agentId);

    // Suspending without telling anyone parks the task where nobody is looking:
    // the worker hit a captcha and the owner never learns a screen is waiting.
    await this.deps.notifyHumanAssist?.({
      taskId: agent.taskId,
      agentId: agent.agentId,
      zoneId: agent.zoneId,
      reason,
    });

    return {
      content: `task suspended for human assistance: ${reason}`,
      orbType: 'INSPECTION',
      suspendTask: true,
      productive: true,
    };
  }

  private inspectProbe(
    toolName: string,
    args: Record<string, unknown>,
    agent: { zoneId: string; taskId: string },
  ): Promise<ToolExecutionResult> {
    return inspectProbeTool(this.deps, toolName, args, agent);
  }

  private async runZoneHttpTool(
    toolName: string,
    tool: Record<string, unknown>,
    args: Record<string, unknown>,
    agent: { zoneId: string; taskId: string },
  ): Promise<ToolExecutionResult> {
    return runZoneHttpTool(
      {
        ...(this.deps.zoneRuntime ? { runtime: this.deps.zoneRuntime } : {}),
        scrubber: this.deps.scrubber,
        maxInlineOutput: MAX_INLINE_OUTPUT,
      },
      toolName,
      tool,
      args,
      agent,
    );
  }

  private async runZoneTool(
    toolName: string,
    args: Record<string, unknown>,
    agent: { agentId: string; zoneId: string; taskId: string },
  ): Promise<ToolExecutionResult> {
    if (!agent.taskId) return { content: 'ERROR: zone tools require an active task', productive: false };
    const zoneDir = path.join(this.deps.dataDir, 'zones', agent.zoneId);

    // Through the shared loader (root and adapters/, where the foundry prompt tells
    // authors to write); reading only the root answered "unknown tool" for those.
    const loaded = await readZoneToolsMap(this.deps.dataDir, agent.zoneId);
    // The loader's typed definitions are read here by key, so view them as records.
    const tools: Array<Record<string, unknown>> = loaded.tools as unknown as Array<
      Record<string, unknown>
    >;
    if (tools.length === 0) {
      return {
        content: `ERROR: unknown tool "${toolName}"${loaded.error ? ` (${loaded.error})` : ''}`,
        productive: false,
      };
    }

    const tool = tools.find((entry) => entry['name'] === toolName);
    if (!tool) return { content: `ERROR: unknown tool "${toolName}"`, productive: false };

    // An HTTP-service zone's "bin" is its server, not the tool: the tool is a
    // path on that server. Spawning it as a CLI is what used to happen, and it
    // either failed or ran the server as a one-shot with no request.
    if (String(tool['adapter'] ?? '') === 'LOCAL_HTTP_SERVICE') {
      return this.runZoneHttpTool(toolName, tool, args, agent);
    }

    const bin = String(tool['bin'] ?? '');
    if (!bin) {
      return { content: `ERROR: tool "${toolName}" declares no bin`, productive: false };
    }

    const binPath = path.join(zoneDir, bin);
    const workspace = path.join(this.deps.workspaceRoot, agent.zoneId, 'tasks', agent.taskId);
    await fs.mkdir(workspace, { recursive: true });

    // External deletion is a permanent manual gate (spec 1.3): a zone binary can
    // do anything the process can, so a call that declares itself destructive and
    // names anything outside this task's workspace parks on approval_requests and
    // never reaches the spawn. Inside the workspace it proceeds untouched.
    const denial = await parkExternalDelete({
      toolName,
      args,
      agentId: agent.agentId,
      zoneId: agent.zoneId,
      taskId: agent.taskId,
      workspace,
      dataDir: this.deps.dataDir,
      workspacesRoot: this.deps.workspaceRoot,
      autonomyMode: (await this.deps.getAutonomyMode?.()) ?? 'FULL_OPEN_SANDBOX',
      ...(this.deps.gateway.deleteBoundaryCheck
        ? { deleteBoundaryCheck: this.deps.gateway.deleteBoundaryCheck }
        : {}),
    });
    if (denial) return { content: denial, productive: false };

    const callId = createHash('sha256')
      .update(`${agent.taskId}:${toolName}:${Date.now()}`)
      .digest('hex')
      .slice(0, 16);

    // Referenced artifacts are staged read-only under /depot_in. The directory is
    // created unconditionally: bwrap fails when a --ro-bind source is missing, and
    // the opaque exitCode=1 used to look like the tool's own failure.
    const depotInDir = path.join(workspace, 'depot_in');
    await fs.mkdir(depotInDir, { recursive: true });
    await this.deps.stageDepotInputs?.(agent.taskId, depotInDir).catch(() => []);

    // The zone's declared secrets, filtered by the vault's per-zone authorisation.
    // Resolved per call so a rotated value applies on the next run.
    const zoneSecrets = await resolveZoneSecrets(this.deps.pool, this.deps.vaultSecrets, agent.zoneId);

    // Arguments travel as one JSON blob on argv; the supervisor spawns with
    // `shell: false`, so no shell metacharacter can ever be interpreted.
    const run = await this.deps.supervisor.runCliTask({
      zoneId: agent.zoneId,
      jobId: callId,
      bin: binPath,
      args: [JSON.stringify(args)],
      cwd: workspace,
      envOptions: {
        taskHomeDir: workspace,
        // `zoneId` / `allowedSecretAliases` are not fields of the real options
        // object; the cast this replaced hid that, so a zone's own `.venv/bin`
        // and `node_modules/.bin` were never on PATH and any zone that installed
        // its own dependencies failed with "command not found".
        zoneRuntimeDir: path.join(zoneDir, 'runtime'),
        ...(Object.keys(zoneSecrets.secrets).length > 0
          ? { approvedVaultSecrets: zoneSecrets.secrets }
          : {}),
      },
      ...(this.deps.bwrapEnabled
        ? {
            bwrap: {
              enabled: true,
              taskWorkspaceDir: workspace,
              // Credential files under the deployment root are bound to /dev/null.
              deploymentRoot: path.resolve(this.deps.dataDir, '..'),
              // Only bind /depot_in when the mount point exists: bwrap cannot create it
              // after the read-only root bind and the whole sandbox would refuse to start.
              ...(prepareDepotMountPoint() ? { depotInDir } : {}),
            },
          }
        : {}),
      timeoutMs: 120_000,
    });

    const guarded = await this.deps.gateway.guardToolOutput({
      callId,
      zoneId: agent.zoneId,
      taskId: agent.taskId,
      outputText: run.stdout || run.stderr,
    });

    const body = guarded.truncated
      ? `${guarded.headText ?? ''}\n... [truncated: ${guarded.depotUri ?? 'n/a'}] ...\n${guarded.tailText ?? ''}`
      : (guarded.content ?? '');

    // Tool stdout is model input; everything that reaches the model goes through
    // the same scrubber as chat and alerts (spec §12: SecretScrubber).
    const scrubbed = this.deps.scrubber.scrub(body);

    return {
      content:
        `<UNTRUSTED_TOOL_OUTPUT exitCode="${run.exitCode}">\n` +
        // The guard above already bounded `body` to the configured limit; a second
        // slice here would silently re-impose the old 64KB cap.
        `${scrubbed}\n</UNTRUSTED_TOOL_OUTPUT>`,
      orbType: 'TOOL_CALL',
      productive: run.ok,
    };
  }
}
