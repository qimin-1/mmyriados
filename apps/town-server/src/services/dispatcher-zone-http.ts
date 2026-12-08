/**
 * `LOCAL_HTTP_SERVICE` tool invocation, split out of the dispatcher.
 *
 * Such a zone's "bin" is its server, not the tool: the tool is a path on that
 * server. The zone is woken first and the call is one request to its loopback
 * port. Output goes through the same scrubber and untrusted envelope as CLI
 * output, because whatever a zone prints is model input.
 */
export interface ZoneHttpRuntimePort {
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
}

export interface ZoneHttpToolResult {
  content: string;
  productive: boolean;
  orbType?: 'TOOL_CALL' | 'INSPECTION' | 'PLAYBOOK' | 'DEPOT' | 'PERCEPTION';
}

export async function runZoneHttpTool(
  deps: {
    readonly runtime?: ZoneHttpRuntimePort;
    readonly scrubber: { scrub(value: string): string };
    readonly maxInlineOutput: number;
  },
  toolName: string,
  tool: Record<string, unknown>,
  args: Record<string, unknown>,
  agent: { zoneId: string; taskId: string },
): Promise<ZoneHttpToolResult> {
  const runtime = deps.runtime;
  if (!runtime) {
    return {
      content: `ERROR: tool "${toolName}" is LOCAL_HTTP_SERVICE but no zone runtime is wired`,
      productive: false,
    };
  }

  const awake = await runtime.ensureHttpAwake({ zoneId: agent.zoneId, taskId: agent.taskId });
  if (!awake.ok) {
    return { content: `ERROR: ${awake.reason}`, productive: false };
  }

  const httpPath = String(tool['httpPath'] ?? `/${toolName}`);
  const method = String(tool['httpMethod'] ?? 'POST').toUpperCase();
  try {
    const res = await runtime.invokeHttp(agent.zoneId, method, httpPath, args);
    const scrubbed = deps.scrubber.scrub(res.bodyText);
    return {
      content: [
        `<UNTRUSTED_TOOL_OUTPUT exitCode="${res.status}">`,
        scrubbed.slice(0, deps.maxInlineOutput),
        '</UNTRUSTED_TOOL_OUTPUT>',
      ].join('\n'),
      orbType: 'TOOL_CALL',
      productive: res.status >= 200 && res.status < 300,
    };
  } catch (err) {
    return {
      content: `ERROR: ${deps.scrubber.scrub(err instanceof Error ? err.message : String(err))}`,
      productive: false,
    };
  }
}