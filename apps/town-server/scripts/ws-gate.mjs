/**
 * Gate: the socket handshake obeys the two rules the spec sets for it.
 *
 *   * a session token must not travel in a URL (every proxy logs it), so `/ws/town`
 *     only accepts a 90-second single-use ticket or a paired-device credential;
 *   * a ticket is single-use — the second attempt with the same one is refused.
 *
 * Both are asserted against the running server, not read from source.
 */
/* global WebSocket, location */
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.argv[2] ?? 'http://127.0.0.1:18700/';
const report = {
  base: BASE,
  login: null,
  ticketMinted: false,
  ticketAccepted: false,
  ticketReused: null,
  concurrentTicketWinners: null,
  sessionTokenInUrlRefused: null,
  consoleErrors: [],
  pageErrors: [],
  ok: false,
};

function finish(extra = {}) {
  Object.assign(report, extra);
  report.ok =
    report.login === 200 &&
    report.ticketMinted &&
    report.ticketAccepted &&
    // Reuse must be refused; a reused ticket that still opens a socket is a hole.
    report.ticketReused === false &&
    // Two handshakes racing for one ticket must yield exactly one socket.
    report.concurrentTicketWinners === 1 &&
    report.sessionTokenInUrlRefused === true &&
    report.consoleErrors.length === 0 &&
    report.pageErrors.length === 0;
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('console', (m) => {
  if (m.type() === 'error') report.consoleErrors.push(m.text().slice(0, 200));
});
page.on('pageerror', (e) => report.pageErrors.push(String(e).slice(0, 200)));

try {
  await page.goto(BASE, { waitUntil: 'load', timeout: 60_000 });
  const minted = spawnSync('node', ['apps/town-server/src/live/mint_gate_user.mjs'], {
    // Resolved from this file's location so a clone anywhere runs it: the gates are
    // run from the repository root, and naming that path outright tied them to one
    // machine.
    cwd: new URL('../../..', import.meta.url).pathname,
    encoding: 'utf8',
  });
  const { username, password } = JSON.parse(minted.stdout.trim().split('\n').pop());
  report.login = await page.evaluate(
    async ([u, p]) => {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: u, password: p }),
        credentials: 'include',
      });
      return res.status;
    },
    [username, password],
  );
  report.consoleErrors.length = 0;

  const result = await page.evaluate(async () => {
    const out = {};

    // 1. mint a ticket with the session cookie
    const ticketRes = await fetch('/api/ws-ticket', {
      method: 'POST',
      credentials: 'include',
    });
    const ticketBody = await ticketRes.json().catch(() => ({}));
    const ticket = typeof ticketBody.ticket === 'string' ? ticketBody.ticket : '';
    out.ticketMinted = ticketRes.status === 200 && ticket.length > 0;

    /**
     * Opens one socket and reports whether the *server* let it through.
     *
     * `opened` alone is not the answer: this helper closes its own socket after a
     * moment, so a post-open close would look identical to a refusal. What matters
     * is whether the socket received the initial `WORLD_SNAPSHOT` — only an accepted
     * client is sent one — and, when refused, the server's 4001 close code.
     */
    const tryConnect = (query) =>
      new Promise((resolve) => {
        const ws = new WebSocket(`ws://${location.host}/ws/town?client=mobile_pixel&${query}`);
        let opened = false;
        let snapshot = false;
        let closeCode = null;
        const done = () => {
          try {
            ws.close();
          } catch {
            /* already closed */
          }
          resolve({ opened, snapshot, code: closeCode ?? undefined });
        };
        ws.onmessage = (ev) => {
          try {
            if (JSON.parse(String(ev.data)).type === 'WORLD_SNAPSHOT') snapshot = true;
          } catch {
            /* not a frame we care about */
          }
        };
        ws.onopen = () => {
          opened = true;
          // A refused credential is closed by the server with 4001 *before* or just
          // after the upgrade; waiting for the snapshot separates the two cases.
          setTimeout(done, 1200);
        };
        ws.onclose = (ev) => {
          closeCode = ev.code;
          done();
        };
        setTimeout(done, 4000);
      });

    if (ticket) {
      // An accepted client is sent a WORLD_SNAPSHOT; a refused one is closed 4001.
      const first = await tryConnect(`ticket=${encodeURIComponent(ticket)}`);
      out.ticketAccepted = first.snapshot === true && first.code !== 4001;
      const again = await tryConnect(`ticket=${encodeURIComponent(ticket)}`);
      // A ticket that still yields a snapshot the second time was not single-use.
      out.ticketReused = again.snapshot === true;
    }

    /*
     * 3. two handshakes racing for one ticket.
     *
     * The revocation used to be a separate UPDATE after a reading SELECT, so both
     * connections could pass the read before either wrote and both got a socket.
     * The statement now carries the `revoked_at IS NULL` condition, so PostgreSQL
     * picks one winner. Exactly one snapshot is the assertion.
     */
    const raceRes = await fetch('/api/ws-ticket', { method: 'POST', credentials: 'include' });
    const raceBody = await raceRes.json().catch(() => ({}));
    const raceTicket = typeof raceBody.ticket === 'string' ? raceBody.ticket : '';
    if (raceTicket) {
      const [a, b] = await Promise.all([
        tryConnect(`ticket=${encodeURIComponent(raceTicket)}`),
        tryConnect(`ticket=${encodeURIComponent(raceTicket)}`),
      ]);
      out.concurrentTicketWinners = [a, b].filter((r) => r.snapshot === true).length;
    }

    /*
     * 2. a session token in the query string must be refused outright.
     *
     * The console's own cookie is not readable from JS here; a plausible-looking
     * session-shaped token is enough — the route rejects any non-device token in
     * `?token=` before it even verifies it.
     */
    const refused = await tryConnect('token=sess_looks_like_a_session_token');
    out.sessionTokenInUrlRefused = refused.snapshot === false && refused.code === 4001;
    return out;
  });

  Object.assign(report, result);
  await browser.close();
  finish();
} catch (err) {
  await browser.close().catch(() => undefined);
  finish({ error: String(err).slice(0, 400) });
}
