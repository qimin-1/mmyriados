import type { FastifyInstance } from 'fastify';
import type { TownServerContext } from '../context.js';

/**
 * Owner-side session management.
 *
 * `auth_sessions` grows silently: every login inserts a row and nothing ever
 * reads the table except the auth hook. A long-running instance accumulated 159
 * live sessions before anyone noticed, which is both a review problem (no way
 * to see who is signed in) and a security problem (a leaked token stays valid
 * until its seven-day expiry with no way to cut it off).
 *
 * These routes expose that table to the owner. The token hash is never
 * returned: it is the credential, and the console has no use for it.
 */

interface SessionRow {
  session_id: string;
  user_id: string;
  username: string;
  role: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  expired: boolean;
}

const MAX_LIMIT = 200;

export function registerSessionAdminRoutes(
  app: FastifyInstance,
  ctx: TownServerContext,
): void {
  /**
   * Every session, newest first, with a computed `expired` flag so the client
   * does not have to compare timestamps against its own clock.
   */
  app.get('/api/sessions', async (request) => {
    const query = request.query as { limit?: string; status?: string };
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(query.limit ?? 100) || 100));
    const status = query.status === 'active' || query.status === 'ended' ? query.status : 'all';

    const where =
      status === 'active'
        ? 'WHERE s.revoked_at IS NULL AND s.expires_at > NOW()'
        : status === 'ended'
          ? 'WHERE s.revoked_at IS NOT NULL OR s.expires_at <= NOW()'
          : '';

    const res = await ctx.pool.query<SessionRow>(
      `SELECT s.session_id, s.user_id, u.username, u.role,
              s.created_at, s.expires_at, s.revoked_at,
              (s.expires_at <= NOW()) AS expired
         FROM auth_sessions s
         JOIN users u ON u.user_id = s.user_id
         ${where}
        ORDER BY s.created_at DESC
        LIMIT $1`,
      [limit],
    );

    const counts = await ctx.pool.query<{
      active: string;
      ended: string;
      total: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE revoked_at IS NULL AND expires_at > NOW())::text AS active,
         COUNT(*) FILTER (WHERE revoked_at IS NOT NULL OR expires_at <= NOW())::text AS ended,
         COUNT(*)::text AS total
       FROM auth_sessions`,
    );

    const row = counts.rows[0];
    return {
      sessions: res.rows.map((entry) => ({
        sessionId: String(entry.session_id),
        userId: String(entry.user_id),
        username: entry.username,
        role: entry.role,
        createdAt: entry.created_at,
        expiresAt: entry.expires_at,
        revokedAt: entry.revoked_at,
        expired: entry.expired,
        // True when this is the session making the request, so the console can
        // label it instead of inviting the owner to log themselves out.
        current: entry.session_id === request.townUser?.sessionId,
      })),
      counts: {
        active: Number(row?.active ?? '0'),
        ended: Number(row?.ended ?? '0'),
        total: Number(row?.total ?? '0'),
      },
    };
  });

  /**
   * Revoke one session.
   *
   * Revoking an already-revoked row is a no-op rather than an error: the caller
   * sees the same end state either way, and a double click should not produce a
   * failure toast.
   */
  app.post('/api/sessions/:id/revoke', async (request, reply) => {
    const { id } = request.params as { id: string };

    /*
     * Scoped to the caller's own sessions.
     *
     * The statement matched any session id, so any authenticated account could log
     * the operator — or every user — out by id. An OWNER may still act on another
     * user's session, which is the only legitimate cross-user case.
     */
    const isOwner = request.townUser?.role === 'OWNER';
    const res = await ctx.pool.query<{ session_id: string; revoked_at: string | null }>(
      `UPDATE auth_sessions
          SET revoked_at = COALESCE(revoked_at, NOW())
        WHERE session_id = $1
          AND ($2::boolean OR user_id = $3)
        RETURNING session_id, revoked_at`,
      [id, isOwner, request.townUser?.userId ?? null],
    );

    const updated = res.rows[0];
    if (!updated) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'No such session' });
    }

    const self = updated.session_id === request.townUser?.sessionId;
    return { ok: true, sessionId: String(updated.session_id), revokedAt: updated.revoked_at, self };
  });

  /**
   * Revoke every session except the one making the request.
   *
   * This is the "someone may have my token" button: one click ends all other
   * access without logging the owner out of the console they are standing in.
   */
  app.post('/api/sessions/revoke-others', async (request, reply) => {
    const currentId = request.townUser?.sessionId;
    if (!currentId) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'No session' });
    }

    /*
     * "Revoke others" means the caller's own other sessions, not everyone's.
     *
     * Without the user_id filter this button logged out every user in the town.
     */
    const res = await ctx.pool.query(
      `UPDATE auth_sessions
          SET revoked_at = NOW()
        WHERE revoked_at IS NULL
          AND expires_at > NOW()
          AND session_id <> $1
          AND ($2::boolean OR user_id = $3)`,
      [currentId, request.townUser?.role === 'OWNER', request.townUser?.userId ?? null],
    );

    return { ok: true, revokedCount: res.rowCount ?? 0, keptSessionId: currentId };
  });

  /**
   * Delete rows that can no longer authenticate anything.
   *
   * Only ended sessions are removed — revoked, or past their expiry. A live
   * session is never touched, so this cannot log anyone out.
   */
  app.post('/api/sessions/prune', async () => {
    const res = await ctx.pool.query(
      `DELETE FROM auth_sessions
        WHERE revoked_at IS NOT NULL OR expires_at <= NOW()`,
    );
    return { ok: true, deletedCount: res.rowCount ?? 0 };
  });
}
