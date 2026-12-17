/**
 * V7.2 §16.1 unified HTTP protocol guard:
 * - Idempotency-Key persistence and replay/conflict checks backed by `dedup_receipts` (D51)
 * - Optimistic concurrency (`If-Match` / `expectedVersion` -> 428 / 409) & `ETag` emission
 * - Error payload sanitization (never leak stack traces or master keys)
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TownServerContext } from '../context.js';

interface IdempotencyTrack {
  readonly consumerId: string;
  readonly businessKey: string;
  readonly payloadHash: string;
  replayed?: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    v72Idempotency?: IdempotencyTrack;
  }
}

interface VersionedResourceRule {
  readonly pattern: RegExp;
  readonly table: string;
  readonly pkColumn: string;
  readonly versionColumn: string;
}

const VERSIONED_PATCH_RULES: ReadonlyArray<VersionedResourceRule> = [
  { pattern: /^\/api\/tasks\/([^/]+)$/, table: 'tasks', pkColumn: 'task_id', versionColumn: 'version' },
  { pattern: /^\/api\/campaigns\/([^/]+)$/, table: 'campaigns', pkColumn: 'campaign_id', versionColumn: 'version' },
  { pattern: /^\/api\/agents\/([^/]+)$/, table: 'agents', pkColumn: 'agent_id', versionColumn: 'version' },
  { pattern: /^\/api\/schedules\/([^/]+)$/, table: 'agent_schedules', pkColumn: 'schedule_id', versionColumn: 'version' },
  { pattern: /^\/api\/concierge\/([^/]+)$/, table: 'life_concierge_items', pkColumn: 'item_id', versionColumn: 'version' },
  { pattern: /^\/api\/sensor-rules\/([^/]+)$/, table: 'sensor_rules', pkColumn: 'rule_id', versionColumn: 'version' },
  { pattern: /^\/api\/spend-mandates\/([^/]+)$/, table: 'model_spend_mandates', pkColumn: 'mandate_id', versionColumn: 'revision' },
  { pattern: /^\/api\/library\/playbooks\/([^/]+)$/, table: 'experience_playbooks', pkColumn: 'playbook_id', versionColumn: 'revision' },
  { pattern: /^\/api\/library\/docs\/([^/]+)$/, table: 'knowledge_documents', pkColumn: 'document_id', versionColumn: 'revision' },
  { pattern: /^\/api\/library\/memories\/([^/]+)$/, table: 'memories', pkColumn: 'memory_id', versionColumn: 'version' },
  { pattern: /^\/api\/horizons\/([^/]+)$/, table: 'strategic_horizons', pkColumn: 'horizon_id', versionColumn: 'version' },
  { pattern: /^\/api\/prompts\/([^/]+)$/, table: 'prompt_templates', pkColumn: 'template_key', versionColumn: 'version_num' },
  { pattern: /^\/api\/zones\/([^/]+)$/, table: 'zones', pkColumn: 'zone_id', versionColumn: 'version' },
  { pattern: /^\/api\/restore-cases\/([^/]+)$/, table: 'restore_cases', pkColumn: 'restore_id', versionColumn: 'version' },
  { pattern: /^\/api\/intakes\/([^/]+)$/, table: 'service_intakes', pkColumn: 'intake_id', versionColumn: 'version' },
  { pattern: /^\/api\/decision-items\/([^/]+)$/, table: 'decision_items', pkColumn: 'decision_id', versionColumn: 'revision' },
];

const IDEMPOTENCY_SKIP_PREFIXES = [
  '/api/auth/setup',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/change-password',
  '/api/ws-ticket',
  '/api/im/callback/',
];

function canonicalJson(val: unknown): string {
  if (val === null || val === undefined) return 'null';
  if (Buffer.isBuffer(val)) return `buf:${val.toString('base64')}`;
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',') + '}';
}

function hashRequestBody(body: unknown): string {
  if (Buffer.isBuffer(body)) {
    return createHash('sha256').update(body).digest('hex');
  }
  return createHash('sha256').update(canonicalJson(body ?? {})).digest('hex');
}

export function parseIfMatchVersion(rawHeader: unknown): number | null | 'INVALID' {
  if (rawHeader === undefined || rawHeader === null) return null;
  const raw = Array.isArray(rawHeader) ? String(rawHeader[0] ?? '') : String(rawHeader);
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*') return null;
  const unwrapped = trimmed.replace(/^W\//i, '').replace(/^"+|"+$/g, '').replace(/^v/i, '').trim();
  if (!/^\d+$/.test(unwrapped)) return 'INVALID';
  const n = Number(unwrapped);
  return Number.isSafeInteger(n) && n >= 0 ? n : 'INVALID';
}

function stripQuery(url: string | undefined): string {
  return (url ?? '').split('?')[0] ?? '';
}

function isV1RawUrl(request: FastifyRequest): boolean {
  if (request.headers['x-v72-api-version'] === 'v1') return true;
  const rawPath = stripQuery(request.raw?.url ?? request.url);
  return rawPath === '/api/v1' || rawPath.startsWith('/api/v1/');
}

function findObjectVersion(value: unknown, depth = 0): number | null {
  if (!value || typeof value !== 'object' || depth > 2) return null;
  if (Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  for (const field of ['version', 'revision', 'versionNum', 'version_num']) {
    const raw = obj[field];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw);
  }
  for (const nested of Object.values(obj)) {
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const found = findObjectVersion(nested, depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
}

function sendProtocolError(
  reply: FastifyReply,
  request: FastifyRequest,
  statusCode: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  return reply.code(statusCode).send({
    requestId: request.id,
    error: {
      code,
      message,
      fieldErrors: [],
      retryable: false,
      ...extra,
    },
  });
}

function redactText(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/(TOWN_MASTER_KEY\s*=\s*)[^\s"']+/gi, '$1[REDACTED]');
}

export function registerV72HttpProtocol(app: FastifyInstance, ctx: TownServerContext): void {
  app.addHook('preHandler', async (request, reply) => {
    const method = request.method.toUpperCase();
    const pathname = stripQuery(request.url);
    if (!pathname.startsWith('/api/')) return;

    // 1. Optimistic concurrency check on versioned PATCH mutations.
    if (method === 'PATCH') {
      const ifMatchVer = parseIfMatchVersion(request.headers['if-match']);
      if (ifMatchVer === 'INVALID') {
        return sendProtocolError(reply, request, 400, 'INVALID_IF_MATCH', 'If-Match 版本头格式无效');
      }
      const bodyObj =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : null;
      const expectedRaw = bodyObj?.['expectedVersion'];
      const expectedVer =
        typeof expectedRaw === 'number' && Number.isInteger(expectedRaw) && expectedRaw >= 0
          ? expectedRaw
          : typeof expectedRaw === 'string' && /^\d+$/.test(expectedRaw.trim())
            ? Number(expectedRaw.trim())
            : null;

      if (ifMatchVer !== null && expectedVer !== null && ifMatchVer !== expectedVer) {
        return sendProtocolError(
          reply,
          request,
          409,
          'VERSION_HEADER_BODY_MISMATCH',
          'If-Match 请求头与 expectedVersion 不一致',
        );
      }

      const targetVersion = ifMatchVer ?? expectedVer;
      const requirePrecondition =
        (isV1RawUrl(request) && request.headers['x-legacy-compat'] !== '1') ||
        request.headers['x-require-precondition'] === '1';

      if (pathname === '/api/config') {
        if (requirePrecondition && targetVersion === null) {
          return sendProtocolError(
            reply,
            request,
            428,
            'PRECONDITION_REQUIRED',
            '修改版本化配置必须提供 If-Match 或 expectedVersion',
          );
        }
        // Snapshot conflict itself is checked against live store right away.
        if (targetVersion !== null) {
          const snap = await ctx.configStore.getSnapshot();
          if (snap.version !== targetVersion) {
            return sendProtocolError(reply, request, 409, 'VERSION_CONFLICT', '配置版本已过时，请刷新后重试', {
              currentVersion: snap.version,
            });
          }
        }
      } else {
        for (const rule of VERSIONED_PATCH_RULES) {
          const match = rule.pattern.exec(pathname);
          if (!match) continue;
          const id = decodeURIComponent(match[1] ?? '');
          const res = await ctx.pool
            .query<Record<string, unknown>>(
              `SELECT ${rule.versionColumn} AS ver FROM ${rule.table} WHERE ${rule.pkColumn} = $1 LIMIT 1`,
              [id],
            )
            .catch(() => null);
          const row = res?.rows[0];
          if (row && row['ver'] != null) {
            const currentVersion = Number(row['ver']);
            if (requirePrecondition && targetVersion === null) {
              return sendProtocolError(
                reply,
                request,
                428,
                'PRECONDITION_REQUIRED',
                '修改版本化资源必须提供 If-Match 或 expectedVersion',
                { currentVersion },
              );
            }
            if (targetVersion !== null && Number.isFinite(currentVersion) && currentVersion !== targetVersion) {
              return sendProtocolError(reply, request, 409, 'VERSION_CONFLICT', '资源版本已过时，请刷新后重试', {
                currentVersion,
              });
            }
          }
          break;
        }
      }
    }

    // 2. Idempotency-Key deduplication for mutating requests (D51 dedup_receipts).
    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) return;
    if (IDEMPOTENCY_SKIP_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return;

    const rawIdem = request.headers['idempotency-key'];
    const businessKey = typeof rawIdem === 'string' ? rawIdem.trim().slice(0, 128) : '';
    if (!businessKey) return;

    const principal = request.townUser?.userId ?? 'anon';
    const consumerId = `${principal}:${method}:${pathname}`;
    const payloadHash = hashRequestBody(request.body);

    const existing = await ctx.pool
      .query<{ payload_hash: string; result_ref: string; state: string }>(
        `SELECT payload_hash, result_ref, state
           FROM dedup_receipts
          WHERE consumer_id = $1
            AND business_key = $2
            AND (expires_at IS NULL OR expires_at > NOW())
          LIMIT 1`,
        [consumerId, businessKey],
      )
      .catch(() => null);

    const hit = existing?.rows[0];
    if (hit) {
      if (hit.payload_hash !== payloadHash) {
        return sendProtocolError(
          reply,
          request,
          409,
          'IDEMPOTENCY_KEY_CONFLICT',
          '相同的 Idempotency-Key 提交了不同的请求参数',
        );
      }
      if (hit.state === 'COMMITTED' && hit.result_ref) {
        try {
          const cached = JSON.parse(hit.result_ref) as {
            statusCode?: number;
            contentType?: string;
            body?: string;
          };
          request.v72Idempotency = { consumerId, businessKey, payloadHash, replayed: true };
          reply.header('X-Idempotent-Replayed', 'true');
          return reply
            .code(cached.statusCode ?? 200)
            .type(cached.contentType ?? 'application/json; charset=utf-8')
            .send(cached.body ?? '{}');
        } catch {
          // Malformed cached receipt falls through to fresh execution.
        }
      }
    }

    request.v72Idempotency = { consumerId, businessKey, payloadHash, replayed: false };
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const pathname = stripQuery(request.url);
    if (!pathname.startsWith('/api/')) return payload;

    let outPayload = payload;
    const isJsonPayload =
      typeof outPayload === 'string' &&
      (String(reply.getHeader('content-type') ?? '').includes('json') || outPayload.trimStart().startsWith('{'));

    // Emit ETag when GET returns a versioned entity.
    if (request.method.toUpperCase() === 'GET' && reply.statusCode >= 200 && reply.statusCode < 300 && isJsonPayload) {
      try {
        const parsed = JSON.parse(outPayload as string) as unknown;
        const ver = findObjectVersion(parsed);
        if (ver !== null && !reply.hasHeader('ETag')) {
          reply.header('ETag', `"v${ver}"`);
        }
      } catch {
        // Non-JSON response ignored.
      }
    }

    // Sanitize error payloads & ensure requestId on /api/v1/* errors.
    if (reply.statusCode >= 400 && isJsonPayload) {
      try {
        const parsed = JSON.parse(outPayload as string) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          delete parsed['stack'];
          if (!parsed['requestId']) parsed['requestId'] = request.id;
          if (typeof parsed['message'] === 'string') parsed['message'] = redactText(parsed['message']);
          outPayload = JSON.stringify(parsed);
        }
      } catch {
        // Ignore parse failure.
      }
    }

    // Persist committed idempotency receipt into dedup_receipts (D51).
    const idem = request.v72Idempotency;
    if (idem && !idem.replayed && reply.statusCode < 500) {
      const bodyStr = typeof outPayload === 'string' ? outPayload : '';
      const storedBody = bodyStr.length <= 65_536 ? bodyStr : JSON.stringify({ truncated: true, statusCode: reply.statusCode });
      const resultRef = JSON.stringify({
        statusCode: reply.statusCode,
        contentType: String(reply.getHeader('content-type') ?? 'application/json; charset=utf-8'),
        body: storedBody,
      });
      const policy = await ctx.runtimeConfig?.getHttpProtocolPolicy().catch(() => null);
      const graceHours = policy?.idempotencyGraceHours ?? 24;
      await ctx.pool
        .query(
          `INSERT INTO dedup_receipts (consumer_id, business_key, payload_hash, result_ref, state, expires_at)
           VALUES ($1, $2, $3, $4, 'COMMITTED', NOW() + ($5::int * INTERVAL '1 hour'))
           ON CONFLICT (consumer_id, business_key)
           DO UPDATE SET payload_hash = EXCLUDED.payload_hash,
                         result_ref = EXCLUDED.result_ref,
                         state = 'COMMITTED',
                         expires_at = EXCLUDED.expires_at`,
          [idem.consumerId, idem.businessKey, idem.payloadHash, resultRef, graceHours],
        )
        .catch(() => undefined);
    }

    return outPayload;
  });
}
