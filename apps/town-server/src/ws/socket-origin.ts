/**
 * Whether a browser origin may hold a credentialed websocket.
 *
 * A websocket upgrade carries no CORS preflight, so the browser's same-origin
 * policy does not protect it. Loopback and RFC1918 LAN are same-trust because the
 * console is served from one of them; `TOWN_ALLOWED_ORIGINS` extends the list.
 * Exported so the socket tests can pin the rule.
 */
export function isAllowedSocketOrigin(origin: string): boolean {
  const allowlist = (process.env['TOWN_ALLOWED_ORIGINS'] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (allowlist.includes(origin)) return true;

  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}
