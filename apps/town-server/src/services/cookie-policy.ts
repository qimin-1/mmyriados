/**
 * Session cookie attributes, decided per request instead of per build.
 *
 * The same build is served over HTTPS on the public domain and over plain HTTP
 * on the LAN. A cookie marked `Secure` is silently dropped by the browser on the
 * plain-HTTP origin, so deriving the flag from `NODE_ENV` alone breaks one of
 * the two deployments: with `NODE_ENV=production` the LAN login never sticks,
 * and with anything else the public session travels without `Secure`.
 *
 * The request protocol is therefore the primary signal — behind the relay the
 * proxy reports `X-Forwarded-Proto: https`, which Fastify exposes as
 * `request.protocol` once `trustProxy` is set. `TOWN_COOKIE_SECURE` overrides
 * both directions for an operator who knows better than the heuristics.
 */
export function sessionCookieSecure(protocol: string | undefined): boolean {
  const override = (process.env['TOWN_COOKIE_SECURE'] ?? '').trim().toLowerCase();
  if (override === 'true' || override === '1') return true;
  if (override === 'false' || override === '0') return false;
  if (protocol === 'https') return true;
  return process.env['NODE_ENV'] === 'production';
}

/**
 * Session lifetime. Seven days is a deliberate middle ground: long enough that
 * the owner is not re-authenticating every morning, short enough that a stolen
 * token stops working without a revocation round-trip.
 */
export const SESSION_TTL_DAYS = 7;
