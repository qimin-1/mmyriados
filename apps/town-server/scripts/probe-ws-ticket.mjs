/* eslint-disable no-undef -- standalone Node probe, run with `node scripts/probe-ws-ticket.mjs` */
/**
 * Live probe for the WebSocket ticket flow.
 *
 * Run on the host after a restart:
 *   node apps/town-server/scripts/probe-ws-ticket.mjs <sessionToken>
 *
 * Asserts four things against the running server, because the interesting
 * failures here are all silent: a ticket that never works, a ticket that works
 * twice, a session token still accepted in a URL, and a device credential (with
 * a colon) still accepted in a URL.
 */
import { WebSocket } from 'ws';

const base = process.env['TOWN_BASE'] ?? 'http://127.0.0.1:18700';
const wsBase = base.replace(/^http/, 'ws');
const session = process.argv[2];
if (!session) {
  console.error('usage: probe-ws-ticket.mjs <sessionToken>');
  process.exit(2);
}

async function mint() {
  const res = await fetch(`${base}/api/ws-ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session}` },
  });
  if (!res.ok) throw new Error(`mint failed: ${res.status}`);
  return (await res.json()).ticket;
}

/** Resolves with `open` (and the first frame type) or `closed:<code>`. */
function handshake(query) {
  return new Promise((resolve) => {
    const socket = new WebSocket(`${wsBase}/ws/town?${query}`);
    let firstFrame = null;
    const done = (outcome) => {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve(outcome);
    };
    socket.on('message', (raw) => {
      if (firstFrame === null) {
        try {
          firstFrame = JSON.parse(String(raw)).type ?? 'UNKNOWN';
        } catch {
          firstFrame = 'UNPARSEABLE';
        }
        setTimeout(() => done({ outcome: 'open', firstFrame }), 150);
      }
    });
    socket.on('close', (code) => done({ outcome: 'closed', code }));
    socket.on('error', () => undefined);
    setTimeout(() => done({ outcome: 'timeout' }), 5000);
  });
}

const ticket = await mint();
const first = await handshake(`client=web3d&ticket=${encodeURIComponent(ticket)}`);
console.log('ticket first use  ->', JSON.stringify(first));

const second = await handshake(`client=web3d&ticket=${encodeURIComponent(ticket)}`);
console.log('ticket second use ->', JSON.stringify(second));

const sessionInUrl = await handshake(`client=web3d&token=${encodeURIComponent(session)}`);
console.log('session in URL    ->', JSON.stringify(sessionInUrl));

const deviceShaped = await handshake('client=web3d&token=fake-device%3Afake-secret');
console.log('device cred shape ->', JSON.stringify(deviceShaped));

const ok =
  first.outcome === 'open' &&
  first.firstFrame === 'WORLD_SNAPSHOT' &&
  second.outcome === 'closed' &&
  second.code === 4001 &&
  sessionInUrl.outcome === 'closed' &&
  sessionInUrl.code === 4001 &&
  deviceShaped.outcome === 'closed' &&
  // /ws/town answers an unknown device credential with 4001 ("invalid or
  // expired"); 4003 belongs to /ws/edge's pairing lookup.
  deviceShaped.code === 4001;
console.log(ok ? 'RESULT PASS' : 'RESULT FAIL');
process.exit(ok ? 0 : 1);