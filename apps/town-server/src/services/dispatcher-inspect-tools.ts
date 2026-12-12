/**
 * Read-only inspection tools, split out of the dispatcher (800-line rail).
 *
 * They share one shape: gather evidence from the task workspace or the task row
 * and hand it back scrubbed. None of them mutate anything, which is why they can
 * live apart from the execution path.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';

import { taskSnapshot } from './tool-repo-tasks.js';

export interface InspectToolResult {
  content: string;
  productive: boolean;
  orbType?: 'TOOL_CALL' | 'INSPECTION' | 'PLAYBOOK' | 'DEPOT' | 'PERCEPTION';
}

export interface InspectToolDeps {
  readonly pool: Pool;
  readonly workspaceRoot: string;
  readonly scrubber: { scrub(value: string): string };
}

/** Largest evidence blob handed back to the model. */
const MAX_EVIDENCE = 4000;

export async function inspectProbeTool(
  deps: InspectToolDeps,
  toolName: string,
  args: Record<string, unknown>,
  agent: { zoneId: string; taskId: string },
): Promise<InspectToolResult> {
  /*
   * A patrol has no task, and that is not an error.
   *
   * `agent.taskId` arrives as `''` for a wake, and `taskSnapshot` then asked PostgreSQL for
   * `WHERE task_id = $1` with an empty string — `invalid input syntax for type uuid: ""`.
   * The live mayor wake recorded this as `inspect_state_probe: failed` on every patrol.
   */
  const targetTaskId = String(args['taskId'] ?? agent.taskId ?? '').trim();
  if (targetTaskId.length === 0) {
    return {
      content: '(no task in flight: this is a patrol, so there is no task state to inspect)',
      orbType: 'INSPECTION',
      // The tool worked and found nothing to report; "productive" is about changing the town.
      productive: false,
    };
  }
  const workspaceRoot = path.resolve(deps.workspaceRoot);
  const workspace = path.resolve(workspaceRoot, agent.zoneId, 'tasks', targetTaskId);

  // The task id can arrive from the model, so the probe must not read outside
  // the workspace root it was given.
  const inside = workspace.startsWith(workspaceRoot + path.sep);

  let evidence = '';
  if (toolName === 'inspect_workspace_diff') {
    if (!inside) {
      evidence = '(task id resolves outside the workspace root)';
    } else {
      try {
        const entries = await fs.readdir(workspace, { withFileTypes: true });
        evidence = entries.map((e) => `${e.isDirectory() ? 'd' : 'f'} ${e.name}`).join('\n');
      } catch {
        evidence = '(workspace empty or absent)';
      }
    }
  } else if (toolName === 'inspect_terminal_tail') {
    if (!inside) {
      evidence = '(task id resolves outside the workspace root)';
    } else {
      try {
        const raw = await fs.readFile(path.join(workspace, 'stdout.log'), 'utf8');
        evidence = raw.slice(-MAX_EVIDENCE);
      } catch {
        evidence = '(no stdout.log in workspace)';
      }
    }
  } else {
    evidence = JSON.stringify(await taskSnapshot(deps.pool, targetTaskId));
  }

  return {
    content: deps.scrubber.scrub(evidence).slice(0, MAX_EVIDENCE),
    orbType: 'INSPECTION',
    productive: true,
  };
}