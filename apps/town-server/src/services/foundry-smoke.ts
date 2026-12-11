/**
 * Package checks run before a zone is published.
 *
 * Two independent gates, because each catches a different failure:
 *
 *   * `validateToolsMap` — the package declares at least one runnable tool, and
 *     every declared bin actually exists. A zone with `tools: []` is a shell, and
 *     a zone whose bin path is wrong cannot be called even though validation
 *     passed. This is the check the spec calls out as a hard assertion.
 *
 *   * `smokeTestTool` — the declared tool really runs: exit code 0 and non-empty
 *     stdout. Static validation cannot see a syntax error or a missing
 *     interpreter, and "it validated" has never meant "it works".
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export interface ToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly bin: string;
  readonly adapter: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface ToolsMapCheck {
  readonly ok: boolean;
  readonly tools: readonly ToolDeclaration[];
  readonly errors: readonly string[];
}

/**
 * Reads and structurally validates `tools.map.json`.
 *
 * Specification §6.1 puts it at `adapters/tools.map.json`. The root location is still
 * accepted, second, because packages built before this rule exist on disk — but a new
 * package is held to the spec, and the error names the path it wanted.
 */
export async function validateToolsMap(zoneDir: string): Promise<ToolsMapCheck> {
  const candidates = [
    path.join(zoneDir, 'adapters', 'tools.map.json'),
    path.join(zoneDir, 'tools.map.json'),
  ];

  let raw: string | null = null;
  for (const file of candidates) {
    raw = await fs.readFile(file, 'utf8').catch(() => null);
    if (raw !== null) break;
  }
  if (raw === null) {
    return {
      ok: false,
      tools: [],
      errors: ['adapters/tools.map.json is missing (spec §6.1)'],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, tools: [], errors: [`tools.map.json is not valid JSON: ${detail}`] };
  }

  const list = (parsed as { tools?: unknown }).tools;
  if (!Array.isArray(list)) {
    return { ok: false, tools: [], errors: ['tools.map.json has no tools array'] };
  }
  if (list.length === 0) {
    // The spec's hard assertion: an empty array means the zone does nothing.
    return { ok: false, tools: [], errors: ['tools array is empty (needs at least 1)'] };
  }

  const tools: ToolDeclaration[] = [];
  const errors: string[] = [];

  for (const [index, entry] of list.entries()) {
    if (!entry || typeof entry !== 'object') {
      errors.push(`tools[${index}] is not an object`);
      continue;
    }
    const record = entry as Record<string, unknown>;
    const name = typeof record['name'] === 'string' ? record['name'].trim() : '';
    const bin = typeof record['bin'] === 'string' ? record['bin'].trim() : '';

    if (!name) {
      errors.push(`tools[${index}].name is missing`);
      continue;
    }
    if (!/^[a-z][a-z0-9_]*$/.test(name)) {
      errors.push(`tools[${index}].name "${name}" is not snake_case`);
    }
    if (!bin) {
      errors.push(`tools[${index}].bin is missing`);
      continue;
    }

    // The bin must resolve inside the zone: an absolute path or a `..` escape
    // would let a generated package reference files outside its own directory.
    const resolved = path.resolve(zoneDir, bin);
    const root = path.resolve(zoneDir);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      errors.push(`tools[${index}].bin "${bin}" escapes the zone directory`);
      continue;
    }

    const exists = await fs
      .stat(resolved)
      .then((stat) => stat.isFile())
      .catch(() => false);
    if (!exists) {
      errors.push(`tools[${index}].bin "${bin}" does not exist`);
      continue;
    }

    tools.push({
      name,
      description: typeof record['description'] === 'string' ? record['description'] : '',
      bin,
      adapter: typeof record['adapter'] === 'string' ? record['adapter'] : 'LOCAL_CLI',
      inputSchema:
        record['inputSchema'] && typeof record['inputSchema'] === 'object'
          ? (record['inputSchema'] as Record<string, unknown>)
          : { type: 'object', properties: {} },
    });
  }

  return { ok: errors.length === 0 && tools.length > 0, tools, errors };
}

/** Builds the smallest input a tool's schema will accept. */
export function minimalInputFor(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = (schema['properties'] as Record<string, unknown> | undefined) ?? {};
  const required = Array.isArray(schema['required']) ? (schema['required'] as string[]) : [];

  const input: Record<string, unknown> = {};
  for (const key of required) {
    const spec = (properties[key] as Record<string, unknown> | undefined) ?? {};
    const type = String(spec['type'] ?? 'string');
    if (type === 'number' || type === 'integer') input[key] = 1;
    else if (type === 'boolean') input[key] = false;
    else if (type === 'array') input[key] = [];
    else if (type === 'object') input[key] = {};
    else if (Array.isArray(spec['enum']) && spec['enum'].length > 0) input[key] = spec['enum'][0];
    else input[key] = 'test';
  }
  return input;
}

export interface SmokeResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly reason?: string;
}

export interface SmokeOptions {
  readonly zoneDir: string;
  readonly tool: ToolDeclaration;
  readonly timeoutMs: number;
  /** Runs a process with argv only — never a shell string. */
  readonly run: (
    bin: string,
    args: readonly string[],
    cwd: string,
    timeoutMs: number,
  ) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
}

/** Interpreter for a tool file, chosen by extension. */
function interpreterFor(file: string): { bin: string; args: string[] } | null {
  if (file.endsWith('.py')) return { bin: 'python3', args: [] };
  if (file.endsWith('.mjs') || file.endsWith('.js')) return { bin: 'node', args: [] };
  if (file.endsWith('.sh')) return { bin: 'bash', args: [] };
  if (file.endsWith('.ts')) return { bin: 'node', args: [] };
  return null;
}

/**
 * Runs the tool once with minimal input.
 *
 * Success means: it started, exited 0, and printed something. A tool that exits
 * non-zero or prints nothing would fail at call time, so it must fail here.
 */
export async function smokeTestTool(options: SmokeOptions): Promise<SmokeResult> {
  const binPath = path.resolve(options.zoneDir, options.tool.bin);
  const interpreter = interpreterFor(binPath);

  const payload = JSON.stringify(minimalInputFor(options.tool.inputSchema));
  const execBin = interpreter ? interpreter.bin : binPath;
  const execArgs = interpreter ? [...interpreter.args, binPath, payload] : [payload];

  let result: { exitCode: number | null; stdout: string; stderr: string };
  try {
    result = await options.run(execBin, execArgs, options.zoneDir, options.timeoutMs);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: detail,
      reason: `failed to start ${options.tool.bin}: ${detail}`,
    };
  }

  if (result.exitCode !== 0) {
    return {
      ok: false,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      reason: `exit code ${String(result.exitCode)}`,
    };
  }

  if (result.stdout.trim().length === 0) {
    return {
      ok: false,
      exitCode: result.exitCode,
      stdout: '',
      stderr: result.stderr,
      reason: 'printed nothing on stdout',
    };
  }

  return { ok: true, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}
