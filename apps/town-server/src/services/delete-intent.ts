/**
 * Which zone-tool calls are allowed to touch files outside the task workspace.
 *
 * Spec 1.3 makes external deletion a permanent manual gate: deleting real
 * platform data, files outside the sandbox workspace, or a whole zone must park
 * on `approval_requests` in every autonomy mode. The boundary check for that
 * existed (`checkDeleteBoundary`) but nothing ever called it, so a zone tool was
 * free to `rm` anything the process could reach.
 *
 * The hard part is knowing a call is destructive. A zone tool is an opaque
 * binary that receives one JSON blob, so intent has to come from the tool's own
 * declaration: either a name that says what it does, or an explicit
 * `delete`/`remove`/`purge` argument. Reading a file outside the workspace is
 * not a deletion and must not be blocked.
 */
import path from 'node:path';

/** Tool names that promise a destructive effect. */
const DESTRUCTIVE_NAME = /(delete|remove|purge|unlink|truncate|wipe|destroy|erase)/i;

/** Argument names that carry something the tool is about to remove. */
const DESTRUCTIVE_ARG = /^(delete|remove|purge|wipe|erase)\w*$/i;

/** Argument names that carry a filesystem location. */
const PATH_ARG = /^(path|paths|file|files|filepath|filepaths|target|targets|dir|directory|directories|source|sources|src|dest|destination|output|outputs|outputpath|from|to|oldpath|newpath)$/i;

/** Absolute or explicitly relative path tokens inside a free-form command string. */
const PATH_TOKEN = /^(\.{0,2}\/|\/)/;

function addStrings(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) into.add(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) addStrings(item, into);
  }
}

/**
 * True when this call declares that it removes something.
 *
 * Deliberately conservative: only the tool name or an explicit destructive
 * argument triggers the gate, so ordinary readers keep working.
 */
export function isDestructiveTool(toolName: string, args: Record<string, unknown>): boolean {
  if (DESTRUCTIVE_NAME.test(toolName)) return true;
  return Object.keys(args).some((key) => DESTRUCTIVE_ARG.test(key));
}

/**
 * Every filesystem path a destructive call is about to touch.
 *
 * Paths come from path-shaped arguments, plus any absolute or `./` token in a
 * free-form `command` argument (some zone tools shell out to their own runner).
 */
export function collectDeletionTargets(args: Record<string, unknown>): string[] {
  const targets = new Set<string>();

  for (const [key, value] of Object.entries(args)) {
    if (PATH_ARG.test(key)) addStrings(value, targets);
  }

  const command = args['command'];
  if (typeof command === 'string') {
    for (const token of command.split(/\s+/)) {
      if (PATH_TOKEN.test(token)) targets.add(token);
    }
  }

  return [...targets];
}

/** What `checkDeleteBoundary` answers; kept structural so this module stays free of the gateway package. */
export interface DeleteBoundaryVerdict {
  readonly allowed: boolean;
  readonly approvalRequestId?: string;
  readonly reason: string;
}

export interface ExternalDeleteGateInput {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly agentId: string;
  readonly zoneId: string;
  readonly taskId: string;
  /** The task workspace; relative targets are resolved against it. */
  readonly workspace: string;
  /** Zone data root; used as the probe when a destructive call names no path. */
  readonly dataDir: string;
  readonly workspacesRoot: string;
  readonly autonomyMode: string;
  readonly deleteBoundaryCheck?: (input: {
    zoneId: string;
    taskId: string;
    targetPath: string;
    workspacesRoot: string;
    autonomyMode: string;
    agentId?: string;
    recordApprovalIfBlocked?: boolean;
  }) => Promise<DeleteBoundaryVerdict>;
}

/**
 * Parks a destructive call that reaches outside the task workspace.
 *
 * Returns `null` when the call may proceed, else the refusal text for the model.
 */
export async function parkExternalDelete(
  input: ExternalDeleteGateInput,
): Promise<string | null> {
  if (!isDestructiveTool(input.toolName, input.args)) return null;

  const check = input.deleteBoundaryCheck;
  if (!check) {
    // Refusing is the safe direction: a destructive tool with no gate wired is
    // exactly the hole this check exists to close.
    return (
      `ERROR: "${input.toolName}" declares a deletion but no delete-boundary checker is ` +
      'wired in this process; refusing rather than running it unguarded'
    );
  }

  const targets = collectDeletionTargets(input.args);
  // A destructive call naming no path at all is removing platform data rather
  // than temp files; probing the data dir puts it outside the workspace
  // boundary, which is what the guard must judge.
  const probes = targets.length > 0 ? targets : [input.dataDir];

  for (const target of probes) {
    const resolved = path.isAbsolute(target)
      ? target
      : path.resolve(input.workspace, target);
    const verdict = await check({
      zoneId: input.zoneId,
      taskId: input.taskId,
      targetPath: resolved,
      workspacesRoot: input.workspacesRoot,
      autonomyMode: input.autonomyMode,
      agentId: input.agentId,
      recordApprovalIfBlocked: true,
    });
    if (!verdict.allowed) {
      return (
        'DELETE_OP parked for owner approval' +
        (verdict.approvalRequestId ? ` (approval ${verdict.approvalRequestId})` : '') +
        `: ${verdict.reason}. Nothing was deleted.`
      );
    }
  }
  return null;
}