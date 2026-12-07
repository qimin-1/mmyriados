/**
 * Recovers tool calls from providers that emit them as text.
 *
 * Some OpenAI-compatible endpoints (notably DeepSeek-derived ones behind
 * third-party gateways) do not populate `message.tool_calls`. Instead they write
 * the call into the content stream using DSML markers:
 *
 *   <||DSML|| invoke name="peek_town_context">
 *   <||DSML|| parameter name="maxAgents">10</||DSML|| parameter>
 *   </||DSML|| invoke>
 *
 * Important: the delimiter is often the FULL-WIDTH vertical bar U+FF5C, not the
 * ASCII pipe, because the text passes through a Chinese-aware template. The
 * pattern therefore accepts either form.
 *
 * Without this parser the model looks like it never calls a tool: the loop exits
 * on the first hop, the tool never runs, and a reviewer sees only markup — which
 * is the difference between a working agent and a decorative one.
 */

export interface RecoveredToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: { readonly name: string; readonly arguments: string };
}

/** Pipe in either width: ASCII `|` (U+007C) or full-width `｜` (U+FF5C). */
const PIPE = '[|\\uFF5C]';

/** Marker prefix for every DSML element, in either pipe width. */
const MARK = '<' + PIPE + '+\\s*DSML\\s*' + PIPE + '+';

/** Opening of one invoke element, capturing the tool name. */
const INVOKE_OPEN = new RegExp(MARK + '\\s*invoke\\s+name="([^"]+)"\\s*>', 'gi');

/** Closing tag of an invoke element. */
const INVOKE_CLOSE = new RegExp('</' + PIPE + '+\\s*DSML\\s*' + PIPE + '+\\s*invoke\\s*>', 'gi');

/**
 * A complete parameter element with its value.
 *
 * Attributes after the quoted name are tolerated: some gateways emit
 * `name="x" string="true"`, and requiring `>` right after the name made every
 * parameter silently disappear.
 */
const PARAMETER = new RegExp(
  MARK +
    '\\s*parameter\\s+name="([^"]+)"([^>]*)>([\\s\\S]*?)</' +
    PIPE +
    '+\\s*DSML\\s*' +
    PIPE +
    '+\\s*parameter\\s*>',
  'gi',
);

/** Any DSML tag at all, used to sweep leftovers out of visible text. */
const ANY_DSML_TAG = new RegExp('</?' + PIPE + '+\\s*DSML[^>]*>', 'gi');

/** True when the text contains at least one invoke marker. */
export function hasMarkerToolCalls(text: string): boolean {
  if (!text) return false;
  return new RegExp(INVOKE_OPEN.source, 'i').test(text);
}

/** Removes every marker element so leftover prose can be shown to a human. */
export function stripMarkerToolCalls(text: string): string {
  if (!text) return '';

  // Remove whole invoke blocks first so their bodies go with them.
  const withoutInvokes = text.replace(
    new RegExp(MARK + '\\s*invoke\\b[\\s\\S]*?</' + PIPE + '+\\s*DSML\\s*' + PIPE + '+\\s*invoke\\s*>', 'gi'),
    '',
  );

  // Then sweep any remaining marker tag, including the tool_calls wrapper.
  return withoutInvokes.replace(ANY_DSML_TAG, '').trim();
}

/** Coerces a parameter value: numbers/booleans/JSON, else the raw string. */
function coerce(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed.length === 0) return '';
  if (/^true$/i.test(trimmed)) return true;
  if (/^false$/i.test(trimmed)) return false;
  if (/^null$/i.test(trimmed)) return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/** Reads the parameter pairs out of one invoke body. */
function parseParameters(body: string): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const match of body.matchAll(PARAMETER)) {
    const key = match[1];
    if (!key) continue;
    const attributes = match[2] ?? '';
    const raw = match[3] ?? '';
    // When the gateway declares the parameter as a string, keep it verbatim:
    // coercing a base64 blob that happens to look numeric would corrupt it.
    const declaredString = /\bstring\s*=\s*"true"/i.test(attributes);
    params[key] = declaredString ? raw : coerce(raw);
  }
  return params;
}

/**
 * Extracts marker-style tool calls from an assistant message.
 *
 * Returns an empty array when the text has no markers, so callers can apply this
 * to every response without checking first.
 */
export function recoverToolCalls(text: string, idSeed: string): RecoveredToolCall[] {
  if (!text) return [];

  // Split on the closing tag so each segment is one invoke body. The split
  // always yields one more segment than there are closing tags, and that final
  // segment has no terminator: it is a call cut off by the token limit, so its
  // partially-written name and arguments must never be executed.
  const allSegments = text.split(new RegExp(INVOKE_CLOSE.source, 'gi'));
  const segments = allSegments.slice(0, Math.max(0, allSegments.length - 1));

  const calls: RecoveredToolCall[] = [];
  for (const segment of segments) {
    for (const match of segment.matchAll(INVOKE_OPEN)) {
      const name = (match[1] ?? '').trim();
      if (!name) continue;

      const bodyStart = (match.index ?? 0) + match[0].length;
      const body = segment.slice(bodyStart);

      calls.push({
        id: idSeed + '-' + String(calls.length),
        type: 'function',
        function: { name, arguments: JSON.stringify(parseParameters(body)) },
      });
    }
  }
  return calls;
}
