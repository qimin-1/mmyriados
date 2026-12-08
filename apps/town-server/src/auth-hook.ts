import { hashToken } from '@ai-town/vault-security';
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
}

declare module 'fastify' {
  interface FastifyRequest {
    townUser?: AuthenticatedTownUser;
  }
}

const EXEMPT_EXACT_PATHS = new Set<string>([
  '/api/health',
  '/api/auth/setup',
  '/api/auth/login',
  // Pairing is the one call an unpaired device must be able to make: it has no
  // session by definition. The short code plus IP rate limiting is the guard.
  '/api/edge/pair',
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

    const token = extractSessionToken(request);
    if (!token || token.startsWith(WS_TICKET_PREFIX)) {
      return reply.code(401).send({
        error: 'UNAUTHORIZED',
        message: token ? 'A WebSocket ticket is not an API session' : 'Authentication required',
      });
    }

    const user = await verifySessionToken(ctx, token);
    if (!user) {
      return reply.code(401).send({
        error: 'UNAUTHORIZED',
        message: 'Session invalid or expired',
      });
    }

    request.townUser = user;
  });
}
