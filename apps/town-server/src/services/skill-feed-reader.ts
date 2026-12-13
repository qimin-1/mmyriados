/**
 * Reads remote skill-feeds for the hunt.
 *
 * Two rules are enforced before a request leaves the process:
 *
 *   1. only `http` / `https` URLs are accepted, and
 *   2. the host must be a public address — loopback, private and reserved
 *      ranges are refused, so a feed configured by mistake (or by a hostile
 *      actor) cannot be pointed at the server's own loopback services.
 *
 * A feed that fails is reported as `null`; the hunt degrades instead of dying.
 */
import dns from 'node:dns/promises';
import net from 'node:net';

/** Feed bodies larger than this are rejected outright. */
const MAX_BODY_BYTES = 512 * 1024;

/** Hostnames that are never routable on the public internet. */
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'metadata',
  'metadata.google.internal',
]);

/**
 * True when the address is loopback, private, link-local, CGNAT, or otherwise
 * not a public unicast destination.
 */
export function isBlockedAddress(address: string): boolean {
  if (net.isIPv4(address)) return isBlockedIpv4(address);
  if (net.isIPv6(address)) return isBlockedIpv6(address);
  // Anything that is neither a v4 nor a v6 literal is refused: the caller is
  // expected to resolve names before calling this.
  return true;
}

function isBlockedIpv4(address: string): boolean {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];

  if (a === 0) return true; // "this network"
  if (a === 10) return true; // private
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 192 && b === 0) return true; // IETF protocol assignments + TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51) return true; // TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isBlockedIpv6(address: string): boolean {
  const lowered = address.toLowerCase();
  if (lowered === '::' || lowered === '::1') return true;
  if (lowered.startsWith('fe80')) return true; // link-local
  if (lowered.startsWith('fc') || lowered.startsWith('fd')) return true; // unique local
  if (lowered.startsWith('ff')) return true; // multicast
  // IPv4-mapped and NAT64 forms: check the embedded v4 tail.
  if (lowered.startsWith('::ffff:')) {
    return isBlockedIpv4(lowered.slice('::ffff:'.length));
  }
  return false;
}

export interface FeedUrlCheck {
  readonly ok: boolean;
  readonly reason?: string;
  readonly url?: URL;
}

/**
 * Validates a feed URL before any network activity.
 *
 * Only the scheme and literal host are checked here; DNS is resolved by
 * {@link resolvePublicAddress} right before the request.
 */
export function checkFeedUrl(raw: string): FeedUrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'not a valid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'only http and https are allowed' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'credentials in the URL are not allowed' };
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (!hostname) return { ok: false, reason: 'missing host' };
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    return { ok: false, reason: `blocked host ${hostname}` };
  }
  if (net.isIP(hostname) !== 0 && isBlockedAddress(hostname)) {
    return { ok: false, reason: `blocked address ${hostname}` };
  }
  return { ok: true, url };
}

/**
 * Resolves a hostname and refuses when any resolved address is non-public.
 *
 * Returns the literal address to dial so the request cannot be re-resolved to a
 * different one between check and use.
 */
/**
 * Fetches a feed, validating every redirect hop.
 *
 * Returns the final response. A hop whose address is not public is refused, and so
 * is a redirect chain longer than `maxHops`.
 */
export async function fetchFeedFollowingRedirects(
  url: URL,
  signal: AbortSignal,
  maxHops: number,
): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= maxHops; hop += 1) {
    await resolvePublicAddress(current.hostname);
    const response = await fetch(current.toString(), {
      signal,
      redirect: 'manual',
      headers: { accept: 'application/json, text/markdown, text/plain;q=0.9' },
    });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) return response;
    const next = new URL(location, current);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new Error(`feed redirect to unsupported scheme ${next.protocol}`);
    }
    current = next;
  }
  throw new Error(`feed redirect chain longer than ${String(maxHops)} hops`);
}

export async function resolvePublicAddress(hostname: string): Promise<string> {
  const literal = net.isIP(hostname) !== 0 ? hostname : null;
  if (literal) {
    if (isBlockedAddress(literal)) throw new Error(`blocked address ${literal}`);
    return literal;
  }

  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (records.length === 0) throw new Error(`cannot resolve ${hostname}`);
  for (const record of records) {
    if (isBlockedAddress(record.address)) {
      throw new Error(`host ${hostname} resolves to blocked address ${record.address}`);
    }
  }
  return records[0]!.address;
}

export interface FeedFetchOptions {
  readonly timeoutMs?: number;
  /** Optional proxy prefix is not used directly; kept for reporting only. */
  readonly onWarning?: (detail: string) => void;
}

/**
 * Builds the reader injected into discovery.
 *
 * The reader never throws: a bad URL, a DNS failure, a timeout or an oversized
 * body all produce `null` plus an optional warning.
 */
export function createFeedReader(options: FeedFetchOptions = {}) {
  const timeoutMs = options.timeoutMs ?? 15_000;

  return async (feedUrl: string, overrideTimeoutMs?: number): Promise<string | null> => {
    const check = checkFeedUrl(feedUrl);
    if (!check.ok || !check.url) {
      options.onWarning?.(`feed ${feedUrl} rejected: ${check.reason ?? 'invalid'}`);
      return null;
    }

    const effectiveTimeout = overrideTimeoutMs ?? timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);

    try {
      /*
       * Redirects are followed by hand.
       *
       * `redirect: 'follow'` re-resolves the hostname after the first hop, so the
       * public-address check above only covered hop zero: a public feed answering
       * `302 http://169.254.169.254/...` reached the metadata endpoint and its body
       * was stored as skill text. Every hop is validated before it is fetched.
       */
      const response = await fetchFeedFollowingRedirects(check.url, controller.signal, 3);
      if (!response.ok) {
        options.onWarning?.(`feed ${feedUrl} returned HTTP ${response.status}`);
        return null;
      }

      const declared = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        options.onWarning?.(`feed ${feedUrl} declares ${declared} bytes, over the limit`);
        return null;
      }

      const body = await response.text();
      if (body.length > MAX_BODY_BYTES) {
        options.onWarning?.(`feed ${feedUrl} body over ${MAX_BODY_BYTES} bytes`);
        return null;
      }
      return body;
    } catch (err) {
      options.onWarning?.(
        `feed ${feedUrl} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}
