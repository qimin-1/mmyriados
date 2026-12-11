/**
 * Keeps credentials out of the HTTP log.
 *
 * Fastify logs the request URL verbatim, and two of this server's routes carry a
 * credential in the query string: `/ws/town?ticket=wst_…` (the single-use socket
 * ticket) and the edge pairing flow. Measured on the live log: `GET:/ws/town?client=web3d&
 * ticket=wst_…` written in clear, so anyone who can read the log — or a log shipped to a
 * collector — holds a working ticket until it is redeemed.
 *
 * Header redaction alone does not help: the value is in the URL, not a header.
 *
 * The rule is the same one `SecretScrubber` applies to model output: replace the VALUE
 * of any query parameter whose name looks like a credential, keep the name so the line
 * still says what the request was.
 */

/** Query-parameter names whose values are credentials, matched case-insensitively. */
const SECRET_PARAM = /^(ticket|token|otp|code|secret|key|password|apikey|api_key|auth|credential)$/i;

/** Header paths Fastify/Pino redact without help. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-town-ticket"]',
  'res.headers["set-cookie"]',
];

/**
 * Replaces credential-looking query values in a URL, leaving everything else intact.
 *
 * Returns the input unchanged when it has no query string, so the common case costs one
 * `indexOf`.
 */
export function redactUrl(raw: string): string {
  const q = raw.indexOf('?');
  if (q < 0) return raw;
  const head = raw.slice(0, q);
  const query = raw.slice(q + 1);
  if (query.length === 0) return raw;

  const parts = query.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq <= 0) return pair;
    const name = pair.slice(0, eq);
    // Decoded name only for the comparison; the emitted name keeps its original form.
    let decodedName = name;
    try {
      decodedName = decodeURIComponent(name);
    } catch {
      // A malformed escape is not a reason to leak: compare the raw form.
    }
    if (!SECRET_PARAM.test(decodedName)) return pair;
    return `${name}=[REDACTED]`;
  });

  return `${head}?${parts.join('&')}`;
}

/**
 * A Pino serializer for `req` that redacts the URL and the headers worth hiding.
 *
 * Written as a plain function rather than a `redact` path list because Pino's path
 * redaction cannot rewrite inside a string: it can delete `req.url` but not replace the
 * ticket value within it, and losing the URL entirely would make the log useless for
 * the one thing it is there for — knowing which route was called.
 */
export function serializeRequest(request: {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  remoteAddress?: string;
}): Record<string, unknown> {
  const headers = request.headers ?? {};
  const out: Record<string, unknown> = {
    method: request.method,
    url: redactUrl(request.url ?? ''),
    remoteAddress: request.remoteAddress,
  };
  // Presence is useful (was this authenticated?), the value never is.
  if (headers['authorization'] !== undefined) out['authorization'] = '[REDACTED]';
  if (headers['cookie'] !== undefined) out['cookie'] = '[REDACTED]';
  if (headers['x-api-key'] !== undefined) out['x-api-key'] = '[REDACTED]';
  const userAgent = headers['user-agent'];
  if (userAgent !== undefined) out['user-agent'] = userAgent;
  return out;
}
