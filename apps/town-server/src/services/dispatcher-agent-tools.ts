/**
 * Core-memory and Depot-probe tool handlers, split from the dispatcher so the
 * dispatcher stays under the 800-line architecture rail.
 */
import type { Pool } from 'pg';
import { inspectDepotArtifact as probeDepotArtifact } from './depot-probe.js';
import {
  appendCoreMemory,
  replaceCoreMemory,
  stageCoreMemoryOp,
} from './tool-repo-memory.js';

export interface AgentToolDeps {
  readonly pool: Pool;
  readonly scrubber: { scrub(input: string): string };
  readonly dataDir: string;
}

export interface AgentToolResult {
  readonly content: string;
  readonly orbType?: 'TOOL_CALL' | 'INSPECTION';
  readonly productive: boolean;
}

export async function coreMemoryAppendTool(
  deps: AgentToolDeps,
  args: Record<string, unknown>,
  agent: { agentId: string; taskId: string },
): Promise<AgentToolResult> {
  const blockLabel = String(args['blockLabel'] ?? '');
  const text = String(args['text'] ?? '');
  if (!blockLabel || !text) {
    return { content: 'ERROR: blockLabel and text are required', productive: false };
  }
  const scrubbed = deps.scrubber.scrub(text);

  /*
   * A patrol has no task to settle, so there is no step-end flush to wait for.
   * Staging through `task_checkpoints` used to be the only path, which made the
   * tool fail every time a schedule/timer wake tried to write down what it
   * learned (production logs: `core_memory_append: failed`). Write directly in
   * that case; there is no slot-1 prefix cache for a single-hop patrol to keep.
   */
  if (!agent.taskId) {
    await appendCoreMemory(deps.pool, agent.agentId, blockLabel, scrubbed);
    return {
      content: `appended to core memory block "${blockLabel}"`,
      orbType: 'TOOL_CALL',
      productive: true,
    };
  }

  // Staged, not written: applying it here would rewrite slot 1 mid-step and
  // discard the prefix cache for the rest of the task (spec §3.3 rule 2).
  await stageCoreMemoryOp(deps.pool, agent.taskId, agent.taskId, {
    op: 'APPEND',
    blockLabel,
    textToAppend: scrubbed,
    stagedAt: new Date().toISOString(),
  });
  return {
    content: `queued an append to core memory block "${blockLabel}"; it lands when this task settles`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

export async function coreMemoryReplaceTool(
  deps: AgentToolDeps,
  args: Record<string, unknown>,
  agent: { agentId: string; taskId: string },
): Promise<AgentToolResult> {
  const blockLabel = String(args['blockLabel'] ?? '');
  const content = String(args['content'] ?? '');
  if (!blockLabel || content === '') {
    return { content: 'ERROR: blockLabel and content are required', productive: false };
  }
  const scrubbed = deps.scrubber.scrub(content);

  // Same no-task rule as the append above: a patrol writes the block directly.
  if (!agent.taskId) {
    await replaceCoreMemory(deps.pool, agent.agentId, blockLabel, scrubbed);
    return {
      content: `replaced core memory block "${blockLabel}"`,
      orbType: 'TOOL_CALL',
      productive: true,
    };
  }

  // Same reason as the append above: deferred to the step-end flush.
  await stageCoreMemoryOp(deps.pool, agent.taskId, agent.taskId, {
    op: 'REPLACE',
    blockLabel,
    newText: scrubbed,
    stagedAt: new Date().toISOString(),
  });
  return {
    content: `queued a replace of core memory block "${blockLabel}"; it lands when this task settles`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

/** Metadata-only depot probe used by `read_log_slice` with an artifact reference. */
export async function inspectDepotArtifactTool(
  deps: AgentToolDeps,
  ref: string,
): Promise<AgentToolResult> {
  try {
    const probe = await probeDepotArtifact(deps.pool, deps.dataDir, ref);
    if (!probe.found) {
      return {
        content: `ERROR: ${probe.reason ?? 'artifact not found'}`,
        productive: false,
      };
    }
    return {
      content: deps.scrubber.scrub(JSON.stringify(probe)),
      orbType: 'INSPECTION',
      productive: true,
    };
  } catch (err) {
    return {
      content: `ERROR: depot probe failed: ${err instanceof Error ? err.message : String(err)}`,
      productive: false,
    };
  }
}
