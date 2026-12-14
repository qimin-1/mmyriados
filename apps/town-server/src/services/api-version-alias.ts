/**
 * `/api/v1/**` aliases for the existing `/api/**` handlers (V7.2 §16).
 *
 * The versioned contract is required, but the thirteen route files already declare
 * their paths and duplicating them would create two copies that drift. Fastify runs
 * `rewriteUrl` before routing, so a request for `/api/v1/tasks` reaches the
 * `/api/tasks` handler — same auth hook, same body limit, same handler. The old
 * unversioned path keeps working as the compatibility period the spec allows.
 */
const VERSION_PREFIX = '/api/v1';

export function rewriteApiVersionUrl(url: string): string {
  if (
    url === VERSION_PREFIX ||
    url.startsWith(`${VERSION_PREFIX}/`) ||
    url.startsWith(`${VERSION_PREFIX}?`)
  ) {
    // Keep the query string and fragment untouched; only the prefix moves.
    return `/api${url.slice(VERSION_PREFIX.length)}`;
  }
  return url;
}
