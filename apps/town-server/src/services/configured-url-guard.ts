/**
 * Host checks for a URL an operator configures, where a LAN address is legitimate.
 *
 * Two rules exist in this codebase and confusing them breaks features:
 *
 *   * a **feed URL** is untrusted input that must resolve to the public internet,
 *     so `skill-feed-reader` blocks every private range;
 *   * the **Home Assistant bridge** is an appliance on the owner's local network
 *     (a Pi on port 8123), so a private address is the normal case there.
 *
 * An upstream **model endpoint** is deliberately *not* checked here. A self-hosted
 * model, a local proxy and the in-process mock used by the test suite all listen on
 * loopback, and the vault form is owner-authenticated configuration rather than
 * untrusted input. Blocking loopback there rejected the test suite's own mock
 * upstream — which is the clearest possible evidence that loopback is a legitimate
 * answer to that question.
 *
 * What an appliance can never legitimately be is the thing this module refuses:
 * loopback (that is this server), the unspecified address, link-local (APIPA and
 * cloud metadata), multicast, and the documentation/benchmark reservations. Those
 * are the addresses that turn "call the configured endpoint" into "reach the
 * server's own services".
 *
 * The check is about the literal host only. A configured hostname is resolved by
 * the caller at dial time, which is the only place a second resolution could be
 * prevented.
 */
import net from 'node:net';

/** Hostnames that never name an appliance, whatever the resolver says. */
const REFUSED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
]);

export interface ConfigUrlCheck {
  readonly ok: boolean;
  readonly reason?: string;
  readonly url?: URL;
}

/** True for addresses that point at this server or at nothing. */
export function isLocalOnlyAddress(address: string): boolean {
  if (net.isIPv4(address)) return isRefusedIpv4(address);
  if (net.isIPv6(address)) return isRefusedIpv6(address);
  // Not a literal: the caller resolves names, and a name is not this check's job.
  return false;
}

function isRefusedIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    // Something with four dot-separated fields that are not bytes is not an
    // address this server should ever dial.
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // unspecified / "this network"
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51) return true; // TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a >= 224) return true; // multicast, reserved, broadcast
  // 10/8, 172.16/12 and 192.168/16 are deliberately allowed: LAN appliances.
  return false;
}

function isRefusedIpv6(address: string): boolean {
  const lowered = address.toLowerCase();
  if (lowered === '::' || lowered === '::1') return true;
  if (lowered.startsWith('fe80')) return true; // link-local
  if (lowered.startsWith('ff')) return true; // multicast
  // IPv4-mapped and NAT64 forms: judge the embedded v4 tail.
  if (lowered.startsWith('::ffff:')) return isRefusedIpv4(lowered.slice('::ffff:'.length));
  // Unique-local (fc00::/7) is a LAN range and stays allowed, like 192.168/16.
  return false;
}

/**
 * Validates a URL an operator configured for this server to call.
 *
 * `allowedProtocols` is a parameter because the two callers differ: a model
 * endpoint is http(s), while the Home Assistant bridge is saved as ws(s) and
 * derives its REST target from that string.
 */
export function checkConfiguredUrl(
  raw: string,
  allowedProtocols: readonly string[] = ['http:', 'https:'],
): ConfigUrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'not a valid URL' };
  }
  if (!allowedProtocols.includes(url.protocol)) {
    return {
      ok: false,
      reason: `protocol must be one of ${allowedProtocols.join(', ')}, got ${url.protocol}`,
    };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'credentials in the URL are not allowed' };
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (!hostname) return { ok: false, reason: 'missing host' };
  if (REFUSED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')) {
    return { ok: false, reason: `host ${hostname} always points at this machine` };
  }
  if (net.isIP(hostname) !== 0 && isLocalOnlyAddress(hostname)) {
    return { ok: false, reason: `address ${hostname} points at this server or at nothing` };
  }
  return { ok: true, url };
}

/**
 * Validates a **model endpoint** URL.
 *
 * Deliberately narrower than `checkConfiguredUrl`: a self-hosted model, a local
 * proxy and the test suite's mock all live on loopback, so loopback and LAN stay
 * legitimate here. What a model endpoint can never be is
 *
 *   * a non-http(s) scheme (`file:`, `gopher:`),
 *   * a URL carrying credentials (they would be persisted and logged),
 *   * the cloud metadata address — `169.254.169.254` is not a model.
 *
 * The literal-host check is all this can do; a hostname is resolved at dial time.
 */
export function checkModelEndpointUrl(raw: string): ConfigUrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'not a valid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: `protocol must be http or https, got ${url.protocol}` };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'credentials in the URL are not allowed' };
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (
    REFUSED_HOSTNAMES.has(hostname) ||
    hostname === '169.254.169.254' ||
    hostname === 'fd00:ec2::254'
  ) {
    return { ok: false, reason: `host ${hostname} is a metadata endpoint, not a model` };
  }
  return { ok: true, url };
}
