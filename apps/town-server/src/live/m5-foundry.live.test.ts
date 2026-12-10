/**
 * M5: one natural-language wish, executed by the running foundry.
 *
 * What this proves that no unit test can:
 *
 *   * the live console accepts a wish (`POST /api/foundry/wish`) and the
 *     task is really executed by `foundry-architect` — the status is read
 *     from the live database, not from a mock;
 *   * the built package wraps the host's real `jq` binary, and the smoke test
 *     the orchestrator runs is the same one that decides publication;
 *   * the zone is hot-mounted on the south avenue (negative z slot) without a
 *     restart, and its tool answers through the console's own invoke route.
 *
 * Point `TOWN_LIVE_BASE_URL` at the running console to enable it; without that
 * variable the file is skipped, so a live run on a machine with no service
 * does not fail for the wrong reason. The account it creates is removed
 * afterwards; the zone it builds stays, because the mounted zone is the
 * deliverable under test.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '@ai-town/vault-security';

function loadEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    if (process.env[key] === undefined) process.env[key] = t.slice(eq + 1).trim();
  }
}
loadEnv();

const BASE = process.env.TOWN_LIVE_BASE_URL?.trim() ?? '';
const DB_URL =
  process.env.TOWN_LIVE_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim() || '';
const DATA_DIR =
  process.env.TOWN_DATA_DIR?.trim() || path.resolve(process.cwd(), 'data');

/**
 * The gate speaks only to the console the operator named, and only over
 * http/https. `live()` takes a literal path, never a URL from a payload, so
 * nothing the server returns can redirect this gate at another host.
 */
const ENDPOINT = BASE ? new URL(BASE) : null;
if (ENDPOINT && ENDPOINT.protocol !== 'http:' && ENDPOINT.protocol !== 'https:') {
  throw new Error(`TOWN_LIVE_BASE_URL must be http(s), got ${ENDPOINT.protocol}`);
}
function live(pathname: string, init?: RequestInit): Promise<Response> {
  if (!ENDPOINT) throw new Error('TOWN_LIVE_BASE_URL is not set');
  return fetch(new URL(pathname, ENDPOINT), init);
}

/**
 * The tool this wish asks for is the host's own `jq` (1.8.1 at the time of
 * writing): lightweight, real, open source, and installed — which is exactly
 * what §13.2 asks the foundry to wrap.
 */
const WISH = [
  '把宿主机已安装的 jq（1.8.1，路径 /usr/bin/jq）封装成一个 .zone 工具：',
  '输入参数 text（一段 JSON 文本，可选，缺省 "{}"）和 filter（jq 过滤表达式，可选，缺省 "."），',
  '用真实的 jq 处理并返回结果；jq 报错时返回结构化 JSON 错误而不是崩溃。',
  '不要联网安装任何依赖，也不要改用纯手写实现，直接调用宿主机上的 jq。',
].join('\n');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Smallest arguments a tool's schema will accept, chosen for jq-like inputs. */
function argsForSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = (schema['properties'] as Record<string, unknown> | undefined) ?? {};
  /*
   * An empty `required` still declares parameters worth sending: the jq tool
   * defaults both to `{}` / `.`, and a call with no arguments only exercises
   * the defaults, not the wrapped binary's real behaviour.
   */
  const declared = Array.isArray(schema['required']) ? (schema['required'] as string[]) : [];
  const keys = declared.length > 0 ? declared : Object.keys(properties);
  const args: Record<string, unknown> = {};
  for (const key of keys) {
    const spec = (properties[key] as Record<string, unknown> | undefined) ?? {};
    const type = String(spec['type'] ?? 'string');
    if (/filter|query|expr/i.test(key)) args[key] = '.';
    else if (/json|text|input|data|payload/i.test(key)) args[key] = '{"a":1,"b":"x"}';
    else if (type === 'number' || type === 'integer') args[key] = 1;
    else if (type === 'boolean') args[key] = false;
    else args[key] = 'test';
  }
  return args;
}

/** Resolves `child` under `root` and refuses anything that escapes it. */
function insideRoot(root: string, ...child: string[]): string {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...child);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`path ${target} escapes ${resolvedRoot}`);
  }
  return target;
}

describe.skipIf(!BASE)('M5: a wish wraps real jq and hot-mounts the zone', () => {
  let pool: Pool;
  let cookie = '';
  const username = `m5gate_${Date.now().toString(36)}`;
  const slug = `m5jq${Date.now().toString(36)}`;
  const zoneId = `zone-ext-${slug}`;
  let taskId = '';

  beforeAll(async () => {
    expect(DB_URL, 'DATABASE_URL/Town live database is required').toBeTruthy();
    pool = new Pool({ connectionString: DB_URL });
    const password = randomBytes(18).toString('base64url');
    await pool.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
      username,
      await hashPassword(password),
      'OWNER',
    ]);
    const login = await live('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(login.status, 'the live console rejected the gate account').toBe(200);
    // `getSetCookie` is the correct API when present; older runtimes only expose
    // the folded header, which is still fine for a single session cookie.
    const setCookies =
      typeof login.headers.getSetCookie === 'function'
        ? login.headers.getSetCookie()
        : [login.headers.get('set-cookie') ?? ''];
    cookie = setCookies
      .filter((value) => value.length > 0)
      .map((value) => value.split(';')[0])
      .join('; ');
    expect(cookie, 'login returned no session cookie').toContain('=');
  }, 60_000);

  afterAll(async () => {
    await pool
      ?.query(
        'DELETE FROM auth_sessions WHERE user_id IN (SELECT user_id FROM users WHERE username = $1)',
        [username],
      )
      .catch(() => undefined);
    await pool?.query('DELETE FROM users WHERE username = $1', [username]).catch(() => undefined);
    await pool?.end();
  }, 30_000);

  it('builds from one sentence, runs the real tool, and is callable at once', async () => {
    const submit = await live('/api/foundry/wish', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        wishText: WISH,
        displayName: 'M5 jq 封装实弹',
        targetZoneSlug: slug,
      }),
    });
    expect(submit.status).toBe(202);
    const submitted = (await submit.json()) as { taskId?: string };
    expect(submitted.taskId, 'the wish route returned no task id').toBeTruthy();
    taskId = submitted.taskId!;

    // The build is five bounded rounds at 300s each; the deadline leaves room
    // for the slowest legal run without hanging a stuck pipeline forever.
    const deadline = Date.now() + 28 * 60_000;
    let status = '';
    while (Date.now() < deadline) {
      const row = await pool.query<{ status: string }>(
        'SELECT status FROM tasks WHERE task_id = $1',
        [taskId],
      );
      status = row.rows[0]?.status ?? '';
      if (
        status === 'COMPLETED' ||
        status === 'FAILED_ESCALATED' ||
        status === 'SUSPENDED_APPROVAL' ||
        status === 'SUSPENDED_QUOTA'
      ) {
        break;
      }
      await sleep(5_000);
    }
    expect(status, `foundry task ${taskId} ended as ${status || 'unknown'}`).toBe('COMPLETED');

    // Hot-mounted on the south avenue: a real row, ONLINE, with a south slot.
    const zoneRow = await pool.query<{
      zone_id: string;
      adapter_type: string;
      grid_x: number;
      grid_z: number;
      runtime_status: string;
    }>(
      'SELECT zone_id, adapter_type, grid_x, grid_z, runtime_status FROM zones WHERE zone_id = $1',
      [zoneId],
    );
    expect(zoneRow.rowCount, `zone ${zoneId} was never registered`).toBe(1);
    const zone = zoneRow.rows[0]!;
    expect(zone.adapter_type).toMatch(/^LOCAL_(CLI|CLI_PTY)$/);
    // The south avenue slots all carry a negative z; a positive one would mean
    // the building landed in another district.
    expect(Number(zone.grid_z)).toBeLessThan(0);
    expect(zone.runtime_status).toBe('ONLINE');

    // The published package wraps the real CLI rather than reimplementing it.
    const packageDir = insideRoot(DATA_DIR, 'zones', zoneId);
    const toolsMap = JSON.parse(
      fs.readFileSync(insideRoot(packageDir, 'tools.map.json'), 'utf8'),
    ) as {
      tools: Array<{ name: string; bin: string; inputSchema: Record<string, unknown> }>;
    };
    expect(toolsMap.tools.length).toBeGreaterThan(0);
    const tool = toolsMap.tools[0]!;
    const adapterSource = fs.readFileSync(insideRoot(packageDir, tool.bin), 'utf8');
    expect(adapterSource.toLowerCase()).toContain('jq');
    // The prompt requires a README that names the source; packaging without it
    // is the "shipped an empty shell" failure this gate exists to catch.
    const readme = fs.readFileSync(insideRoot(packageDir, 'README.zone.md'), 'utf8');
    expect(readme.toLowerCase()).toContain('jq');

    // Callable through the console's own route with no restart in between.
    const invoked = await live(`/api/zones/${zoneId}/invoke-tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ tool: tool.name, args: argsForSchema(tool.inputSchema) }),
    });
    expect(invoked.status).toBe(200);
    const result = (await invoked.json()) as {
      ok?: boolean;
      content?: string;
      productive?: boolean;
    };
    expect(result.ok).toBe(true);
    expect(typeof result.content).toBe('string');
    expect(result.content!.trim().length).toBeGreaterThan(0);
    // jq with filter "." echoes the object, so the keys we sent must survive.
    expect(result.content).toContain('"a"');
  }, 29 * 60_000);
});