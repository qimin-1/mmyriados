import { hashToken } from '@ai-town/vault-security';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TownServerContext } from './context.js';

export const SESSION_COOKIE_NAME = 'town_session';

/**
 * Prefix of a WebSocket ticket minted by `POST /api/ws-ticket`.
 *
 * A socket handshake carries its credential in the URL, which every proxy and
 * access log records, so the long-lived session token must not go there. A
 * ticket is a real `auth_sessions` row with a 90-second life that the handshake
 * revokes on first use; the prefix is what lets the REST hook refuse it (a
 * ticket is not a REST session) without a schema change.
 */
export const WS_TICKET_PREFIX = 'wst_';

export interface AuthenticatedTownUser {
  readonly userId: string;
  readonly username: string;
  readonly role: string;
  readonly sessionId: string;
  /** True when this caller authenticated with a paired device credential. */
  readonly isPairedDevice?: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    townUser?: AuthenticatedTownUser;
  }
}

/** Inbound IM callbacks; authenticated by provider HMAC, not by session. */
const IM_CALLBACK_PREFIX = '/api/im/callback/';

const EXEMPT_EXACT_PATHS = new Set<string>([
  '/api/health',
  '/api/auth/setup',
  '/api/auth/login',
  /*
   * Read-only first-run probe.
   *
   * The console asks "does an owner exist yet?" before it can show either the login
   * form or the setup form. This route sat behind the hook, answered 401 pre-auth,
   * the console treated that as "needsUserSetup !== true" and rendered login only —
   * so a fresh install could never create its first OWNER. It returns only counts.
   */
  '/api/bootstrap/status',
  // Pairing is the one call an unpaired device must be able to make: it has no
  // session by definition. The short code plus IP rate limiting is the guard.
  '/api/edge/pair',
  '/api/devices/exchange',
]);

export function extractSessionToken(request: FastifyRequest): string | null {
  const cookieToken = request.cookies?.[SESSION_COOKIE_NAME];
  if (typeof cookieToken === 'string' && cookieToken.trim().length > 0) {
    return cookieToken.trim();
  }

  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer.length > 0) {
      return bearer;
    }
  }

  return null;
}

export async function verifySessionToken(
  ctx: TownServerContext,
  rawToken: string,
): Promise<AuthenticatedTownUser | null> {
  const tokenHash = hashToken(rawToken);
  const res = await ctx.pool.query<Record<string, unknown>>(
    `SELECT s.session_id, s.user_id, u.username, u.role
     FROM auth_sessions s
     JOIN users u ON u.user_id = s.user_id
     WHERE s.token_hash = $1
       AND s.revoked_at IS NULL
       AND s.expires_at > NOW()
     LIMIT 1`,
    [tokenHash],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }
  return {
    sessionId: String(row['session_id']),
    userId: String(row['user_id']),
    username: String(row['username']),
    role: String(row['role']),
  };
}

/**
 * Paths a paired device may reach.
 *
 * A phone holds `deviceId:clientSecret`, which is an edge credential, not a town
 * session — before this the approval tab called `/api/approvals` with it and got
 * 401 every time. The device is allowed exactly what a phone needs: see and
 * decide approvals, and mint a socket ticket. Everything else stays closed, so a
 * lost phone cannot rewrite configuration.
 */
const DEVICE_ALLOWED_PREFIXES = [
  '/api/approvals',
  '/api/ws-ticket',
  /*
   * Read-only projection of the town: the same zones and agents the socket
   * pushes. The phone's socket ticket is single-use and never made it into the
   * mobile client, so a reconnecting screen had no way to redraw itself. This
   * path exposes nothing that a paired phone could not already see over the
   * socket, and it is GET-only at the route.
   */
  '/api/world',
  /*
   * Renewing its own credential. A paired secret was permanent: if a phone was
   * lost the credential could only be killed by un-pairing the device, which
   * also stopped it reporting anything. Rotating gives the owner a way to cut
   * off a copy without losing the device.
   */
  '/api/edge/device',
  /*
   * The console's health strip. `TelemetryApi.kt` polls it on the pairing screen, and the
   * device got 403 DEVICE_SCOPE on every poll while a browser saw it fine. Read-only
   * aggregate counters — no key material, no configuration.
   */
  '/api/telemetry/overview',
];

/**
 * Screen-relay read paths, as a narrow pattern rather than a prefix.
 *
 * `GET /api/screen/:zoneId/latest` returns the frame the edge already pushed over the
 * socket, so it grants the phone nothing it did not have. Matched exactly — the sibling
 * `POST /api/screen/:zoneId/frame` is an *edge* upload and must stay closed to a phone
 * credential, which a `'/api/screen'` prefix would have opened.
 */
const DEVICE_SCREEN_LATEST = /^\/api\/screen\/[^/]+\/latest$/;

/**
 * One tap on the relayed screen (`Gap 11`).
 *
 * The phone's whole purpose in a human-assist handoff is to look at the frame and touch
 * it. The route records the coordinates on the parked task and dispatches its executor, so
 * it grants no power the act of pairing did not already imply.
 */
const DEVICE_SCREEN_TAP = /^\/api\/screen\/[^/]+\/tap$/;

/**
 * Ending a human-assist handoff, which is the owner's action on the relay screen.
 *
 * The only write in this list, and it is narrow: the route itself only moves a task out
 * of `SUSPENDED_HUMAN_ASSIST` and closes the matching approval. A phone that can watch a
 * screen but not say "done" is a phone that cannot finish the one flow the screen exists
 * for.
 */
const DEVICE_HANDOFF_DONE = /^\/api\/tasks\/[^/]+\/screen-handoff-done$/;

/**
 * One agent's message channel, for the phone's chat sheet.
 *
 * The pixel app lets the owner tap a building or a character and send a
 * directive; every such tap POSTs `/api/agents/<id>/messages`. The whitelist had
 * no agent path at all, so the console allowed the write and the paired phone got
 * 403 on a feature the UI offered — measured live before this entry existed.
 *
 * The path is matched narrowly (exactly one agent id, then `messages`) and the
 * method is pinned: a paired device may post a directive or read that agent's
 * recent history, nothing else.
 */
const DEVICE_AGENT_MESSAGES = /^\/api\/agents\/[^/]+\/messages$/;

/**
 * Exported for the device-scope test.
 *
 * It is a pure predicate over the path and method, so a test can walk the whole allow list
 * without minting a token or standing up a server — and the list is exactly the thing that
 * has to stay closed.
 */
export function deviceMayReach(rawPathname: string, method?: string): boolean {
  /*
   * Normalise before matching.
   *
   * The value arrives from the raw request URL with the query removed, not from Fastify's
   * already-normalised route, so `/api/approvals/../config` reached this function intact
   * and passed the prefix check. `path.posix.resolve` collapses it to `/api/config`,
   * which is then refused.
   */
  const pathname = path.posix.resolve('/', rawPathname);
  const verb = (method ?? 'GET').toUpperCase();
  if (DEVICE_AGENT_MESSAGES.test(pathname)) {
    return verb === 'GET' || verb === 'POST';
  }
  if (DEVICE_SCREEN_LATEST.test(pathname)) {
    // Read-only: the frame was already pushed to this device over the socket.
    return verb === 'GET';
  }
  if (DEVICE_SCREEN_TAP.test(pathname)) {
    // A tap is the owner's action on the relay; the route itself only touches a task that
    // is already parked in SUSPENDED_HUMAN_ASSIST.
    return verb === 'POST';
  }
  if (DEVICE_HANDOFF_DONE.test(pathname)) {
    // The one write: finishing the relay is the owner's action, and it is confined to
    // tasks sitting in SUSPENDED_HUMAN_ASSIST by the route itself.
    return verb === 'POST';
  }
  return DEVICE_ALLOWED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(prefix + '/'),
  );
}

/**
 * Verifies a paired device's `deviceId:clientSecret` and returns a pseudo user.
 *
 * The role is `DEVICE`; the preHandler refuses any path outside the whitelist.
 */
export async function verifyDeviceCredential(
  ctx: TownServerContext,
  rawToken: string,
): Promise<AuthenticatedTownUser | null> {
  const separator = rawToken.indexOf(':');
  if (separator <= 0) return null;
  const deviceId = rawToken.slice(0, separator);
  const secret = rawToken.slice(separator + 1);
  if (!deviceId || !secret) return null;

  const res = await ctx.pool.query<{ token_id: string }>(
    `SELECT token_id FROM edge_pairing_tokens
      WHERE device_id = $1 AND client_secret_hash = $2 AND status = 'PAIRED'
      LIMIT 1`,
    [deviceId, hashToken(secret)],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    sessionId: String(row.token_id),
    userId: `device:${deviceId}`,
    username: deviceId,
    role: 'DEVICE',
    isPairedDevice: true,
  };
}

export function registerAuthHook(app: FastifyInstance, ctx: TownServerContext): void {
  app.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    const rawUrl = request.url ?? '';
    const pathname = rawUrl.split('?')[0] ?? rawUrl;

    if (!pathname.startsWith('/api/')) {
      return;
    }

    if (EXEMPT_EXACT_PATHS.has(pathname)) {
      return;
    }

    /*
     * IM callbacks are exempt from the session gate.
     *
     * A chat platform cannot hold the owner's session cookie: it POSTs on its own
     * behalf when a button is tapped. The endpoint is not open though — it
     * verifies the provider's HMAC over the raw body against that channel's own
     * vault secret, and an unconfigured provider is refused outright. Without
     * this exemption the route could never be reached at all.
     */
    if (pathname.startsWith(IM_CALLBACK_PREFIX)) {
      return;
    }

    const token = extractSessionToken(request);
    if (!token || token.startsWith(WS_TICKET_PREFIX)) {
      return reply.code(401).send({
        error: 'UNAUTHORIZED',
        message: token ? 'A WebSocket ticket is not an API session' : 'Authentication required',
      });
    }

    const user = (await verifySessionToken(ctx, token)) ?? (await verifyDeviceCredential(ctx, token));
    if (!user) {
      return reply.code(401).send({
        error: 'UNAUTHORIZED',
        message: 'Session invalid or expired',
      });
    }

    if (user.isPairedDevice && !deviceMayReach(pathname, request.method)) {
      return reply.code(403).send({
        error: 'DEVICE_SCOPE',
        message:
          'A paired device may reach approvals, its own socket ticket, the town snapshot, ' +
          'its credential, and one agent message channel',
      });
    }

    request.townUser = user;
  });
}
